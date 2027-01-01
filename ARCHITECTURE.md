# Architecture

Bitpirate-Relay is a zero-runtime-dependency Node.js 24+ TypeScript project that exposes a loopback-only OpenAI Chat Completions API backed by a direct WorkBuddy adapter and native OS credential stores.

## Layered Data Flow

```text
OpenCode / OpenAI-compatible client
  └── http://127.0.0.1:<port>/v1/chat/completions  (local Bearer key)
        ├── src/api/server.ts          (routing, validation, prefix logging, usage ledger)
        ├── src/api/chat-lifecycle.ts  (timeouts, pre-content retry, backpressure, shutdown)
        ├── src/protocol/              (OpenAI Chat parse / stream encoder / response aggregator)
        ├── src/core/                  (canonical types, errors, ModelRoute, prefix normalizer)
        └── src/adapters/workbuddy/    (OAuth flow, direct HTTP client, SSE parser, model catalog)
              └── src/platform/        (paths, browser, DPAPI/Keychain, cross-process locks, autostart)
```

The Relay core (`src/core/`, `src/api/`, `src/protocol/`) has zero dependency on OpenCode internals or any specific OS. Route capabilities (`supportsImages`, `reasoningEfforts`, `defaultReasoningEffort`) travel on `ModelRoute` objects instead of coupling the HTTP server to a static catalog.

## Key Design Decisions

### Canonical Prefix Normalization & Caching Observability

Upstream prompt caches key on serialized message and tool prefixes. `src/core/prefix.ts` defines a single canonical representation:

- Tool definitions are sorted deterministically by `name`.
- Assistant messages containing only tool calls normalize `content: ""` and `content: null` to `null`.

Both the outgoing WorkBuddy request builder and the `prefixFingerprint` hash consume the exact same output. Logging a parallel `rawPrefixFingerprint` (preserving client tool order) and `rawToolFingerprint` separates harmless client tool reordering from real conversation changes. Large prompts (≥60k input tokens) with low cache hit ratios (<20%) are flagged with `coldPrefix: true`.

### Streaming Resilience & Strict Validation

- **Tool first-frame alignment**: `OpenAIStreamEncoder` buffers `tool_call_start` until the first non-empty function name arrives so downstream harnesses never receive empty tool names.
- **Strict SSE integrity**: `parseWorkBuddySse` validates UTF-8 decoding (fatal), frame size (≤8 MiB), JSON object structure, finish reasons, tool indices, and rejects content emitted after finish.
- **Bounded retries**: `withStreamRetry` retries only `PROTOCOL_INCOMPATIBLE` and retryable `UPSTREAM_UNAVAILABLE` errors (non-retryable 4xx responses fail immediately) with `[400, 1200] ms` backoff **before** any text or tool call delta has been forwarded. `RATE_LIMITED` is never retried automatically; valid `Retry-After` headers are surfaced verbatim.
- **Reactive OAuth 401 refresh**: If upstream rejects a locally-unexpired OAuth access token with HTTP 401 (never HTTP 403), `WorkBuddyClient` triggers at most one single-flight refresh and replays the request once only when the access token rotates.
- **Timeouts & cancellation**: `withChatBudget` enforces first-event (`30s`), idle (`120s`), and total (`30m`) budgets. Client disconnects immediately abort the upstream fetch so cancelled generations stop consuming credits and are logged as `aborted` without an upstream `errorCode`.

### Cross-Platform Layer (`src/platform/`)

All OS-specific logic is isolated under `src/platform/`:

- **Paths (`paths.ts`)**: Windows `%LOCALAPPDATA%\BitpirateRelay`, macOS `~/Library/Application Support/BitpirateRelay`, XDG fallback elsewhere. Override with `BPR_HOME`. POSIX directories are `0700` and sensitive files are `0600`.
- **Credentials**:
  - Windows (`windows-dpapi.ts`): Current-user DPAPI encrypted `<slotId>.bin` files written atomically via temp file + replace using hidden PowerShell (`pwsh.exe` if present, falling back to built-in Windows PowerShell 5.1).
  - macOS (`macos-keychain.ts`): Generic password items under service `dev.bitpirate.relay.<slotId>`, stored as base64 JSON over stdin to `/usr/bin/security -i` so secrets never appear in `argv` / `ps`. A non-secret UUID stamp file enables warm cache checks without proving absence externally (`versionTracksMissing = false`).
- **Cross-process locks (`lock.ts`)**:
  - Windows: OS-managed PowerShell Named Mutex (`Local\BitpirateRelay.<namespace>.<hash>`) automatically released if the helper exits.
  - POSIX: Pure Node.js atomic `wx` lockfile with periodic heartbeats and stale dead-PID recovery.
- **Autostart (`autostart.ts`)**:
  - Windows: Hidden `start-relay.vbs` launched by Task Scheduler (`BitpirateRelay`), falling back to HKCU Run key if `schtasks` fails. Detached daemon startup merges loopback and domestic WorkBuddy endpoints into `NO_PROXY` before Node initializes `--use-env-proxy`.
  - macOS: `~/Library/LaunchAgents/dev.bitpirate.relay.plist` (`RunAtLoad`, `KeepAlive`, `ProcessType: Background`) snapshotting Node's absolute path and proxy variables (including domestic `NO_PROXY`). `stop`/`off` always run `launchctl bootout` before sending `SIGTERM`.
- **Runtime bootstrap (`bin/bpr.js` + `src/cli/ensure-build.ts`)**: Unified cross-platform Node entry. In a source checkout, a self-contained incremental builder (SHA-256 input/output cache + cross-process lock) compiles `src/` on demand before executing. Offline commands skip proxy re-exec; network commands re-exec once with `--use-env-proxy` after merging domestic `NO_PROXY` hosts.
- **Non-blocking update notifier (`src/cli/update-check.ts`)**: Checks npm (`registry.npmjs.org` with `registry.npmmirror.com` fallback, 2s timeout, 24h TTL cached in `runtime/update-check.json`) asynchronously from the persistent daemon, background `bpr` launches, and `bpr serve doctor`. Interactive CLI commands read only the local cache to print a one-line `stderr` upgrade hint, keeping machine-readable commands (`--version`, `models`, `config`, `usage`, `print-config`) strictly offline and clean. Disable anytime with `BPR_NO_UPDATE_CHECK=1` (also auto-disabled under `CI=true`).

### Declarative Multi-Account & Model Catalog

Default slots `workbuddy-cn` and `workbuddy-intl` work out of the box. Additional slots (`bpr auth login <site> --account <name>`) are persisted to `<dataDir>/config.json` without any secret material. Before saving an OAuth credential, all other slots of the same site are checked to reject duplicate or unverifiable UIDs. Failures never retry across accounts.

## Public HTTP Contract

- `GET /health` (no auth): `{"status":"ok"}`.
- `GET /v1/status` (Bearer auth): daemon PID, start time, loaded route IDs, and read-only slot readiness (no tokens or UIDs).
- `GET /v1/models` (Bearer auth): static/configured route list.
- `POST /v1/chat/completions` (Bearer auth): streaming and non-streaming OpenAI Chat Completions with 64 MiB body limit, PNG/JPEG/WebP data URLs (≤4 MiB each, ≤8 per message), magic-byte validation, and per-route `reasoning_effort` validation.
