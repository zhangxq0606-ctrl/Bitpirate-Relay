# Operations & Troubleshooting

## Prerequisites

- **OS**: Windows 10/11 (built-in Windows PowerShell 5.1 works out of the box; PowerShell 7 `pwsh.exe` is used automatically when present) or macOS 13+.
- **Runtime**: Node.js `24+`.
- **Client**: OpenCode `2.x` (optional if you use another OpenAI-compatible HTTP client).

If npm requires a proxy in your shell, set it for the current session only:

```bash
export HTTP_PROXY=<proxy-url>
export HTTPS_PROXY=<proxy-url>
npm ci
```

`bpr` (including the detached persistent daemon started via `bpr serve` or Windows login autostart) automatically merges `localhost`, `127.0.0.1`, `::1`, `copilot.tencent.com`, and `www.codebuddy.cn` into `NO_PROXY` for network commands so loopback and China endpoints bypass ambient proxies while international traffic keeps your shell proxy settings.

## Authentication & Multi-Account Slots

```bash
# Default slots
bpr auth login cn
bpr auth login intl

# Add a second named account (saved in <dataDir>/config.json; UID deduplicated per site)
bpr auth login cn --account work
bpr auth login intl --account personal

# Refresh, inspect, or remove
bpr auth refresh cn
bpr auth refresh cn --account work
bpr auth status
bpr auth logout cn --account work
```

`bpr auth status` is read-only and offline. It exits `0` when at least one slot is `authorized` or `expiring` and no slot returns `error`.

## Persistent Daemon & Autostart

```bash
bpr init              # One-step setup: login, daemon, client config, optional autostart, doctor
bpr serve install     # Start/restart daemon on 127.0.0.1:17878 and update OpenCode config (--client opencode|pi|all|none)
bpr serve start       # Start daemon if stopped
bpr serve restart     # Stop and restart daemon (run after updating code)
bpr serve stop        # Stop daemon (unloads LaunchAgent first on macOS)
bpr serve status      # Show daemon and autostart status
bpr serve autostart   # Register login autostart
bpr serve off         # Stop daemon and remove autostart (keeps client configs)
bpr serve uninstall   # Stop daemon, remove autostart, and remove provider entry from client configs
bpr serve doctor      # Read-only health check
```

### Platform Notes

> **Dotfiles notice**: `bpr serve install` writes the local loopback API key into `~/.config/opencode/opencode.jsonc` (or `.json`) and/or `~/.pi/agent/models.json` (plus a one-time `.bpr-serve.bak` backup, `0600` on POSIX) so desktop/CLI clients work without shell environment variables. Exclude those directories from public dotfiles repositories or cloud sync tools.

- **Windows**: `bpr serve autostart` creates `%LOCALAPPDATA%\BitpirateRelay\runtime\start-relay.vbs` and registers the `BitpirateRelay` Task Scheduler entry running via `wscript.exe //B //Nologo` so closing terminal windows never kills the daemon. If you restart the daemon from an IDE/host shell that terminates child process groups on restart, prefer `bpr serve stop` followed by `schtasks.exe /Run /TN BitpirateRelay`.
- **macOS**: `bpr serve autostart` installs `~/Library/LaunchAgents/dev.bitpirate.relay.plist` (`RunAtLoad` + `KeepAlive`, login-only so the login Keychain is unlocked) and snapshots the current `node` path and proxy variables. Re-run `bpr serve autostart` after upgrading Node or changing proxy URLs.

## Pi & Generic OpenAI-Compatible Clients

OpenCode is the primary end-to-end verified client. Pi and other OpenAI-compatible tools connect directly to the persistent daemon over standard OpenAI Chat Completions (`/v1/chat/completions`), using raw HTTP model IDs without the OpenCode provider prefix.

### Pi (`~/.pi/agent/models.json`)

For one-click persistent setup (writes the local loopback key into `~/.pi/agent/models.json` with a one-time `.bpr-serve.bak` backup):

```bash
bpr serve install --client pi
```

Or generate a secret-free snippet referencing `$BPR_API_KEY` if you prefer environment variables:

```bash
bpr serve start
bpr serve print-config pi
```

Load the local daemon key into your shell session without hardcoding it in tracked files:

```bash
# macOS / Linux (requires jq)
export BPR_API_KEY="$(jq -r '.apiKey' "$HOME/Library/Application Support/BitpirateRelay/runtime/service-key.json")"
pi --offline --list-models
```

```powershell
# Windows (PowerShell)
$env:BPR_API_KEY = (Get-Content "$env:LOCALAPPDATA\BitpirateRelay\runtime\service-key.json" -Raw | ConvertFrom-Json).apiKey
pi --offline --list-models
```

Generated model entries set `api: "openai-completions"`, `authHeader: true`, and compatibility flags (`supportsStore: false`, `supportsDeveloperRole: true`, `maxTokensField: "max_tokens"`, plus per-model `reasoning` / `supportsReasoningEffort` and `input` image capability derived from your active catalog).

### Generic OpenAI-Compatible CLI / SDK

Print the base URL, key file path, and raw model list:

```bash
bpr serve print-config openai
bpr models --raw
```

Configure standard client variables (`OPENAI_BASE_URL=http://127.0.0.1:17878/v1`, `OPENAI_API_KEY=<apiKey from runtime/service-key.json>`) and pick any ID printed by `bpr models --raw`.

## Custom Configuration (`config.json`)

Optional user configuration lives at:

- Windows: `%LOCALAPPDATA%\BitpirateRelay\config.json`
- macOS: `~/Library/Application Support/BitpirateRelay/config.json`
- Override path root with `BPR_HOME`.

```json
{
  "providerId": "bitpirate-relay",
  "defaultModel": "workbuddy-cn/kimi-k3.2-flash",
  "contextBudget": 262144,
  "outputBudget": 65536,
  "models": {
    "my-new-model": {
      "sites": ["cn"],
      "images": true,
      "reasoningEfforts": ["low", "high"],
      "defaultReasoningEffort": "low"
    }
  }
}
```

Environment variable overrides are documented in [`.env.example`](../.env.example).

## Logs & Usage Ledger

- **Request log** (`logs/relay.log`, rotates at 5 MiB to `relay.log.1`): allowlisted JSONL metadata (timing, token counts, cache hits, credit, prefix fingerprints, `reasoningEffort`, `finishReason`, error code & `httpStatus` on errors, `coldPrefix` flag; client cancellations log `status: "aborted"` without an upstream `errorCode`). Never logs message contents, images, or credentials.
- **Service log** (`logs/service.log`, rotates at 1 MiB to `service.log.1`): daemon lifecycle, background OAuth pre-refresh, and update discovery events.
- **Usage ledger** (`usage.jsonl`, append-only, never rotated): summarize anytime with `bpr usage`.

## Upgrading & Update Notifications

Upgrade a global npm installation and restart the persistent daemon:

```bash
npm install -g bitpirate-relay@latest && bpr serve restart
```

`bpr` performs a lightweight, non-blocking version check at most once every 24 hours (cached in `<dataDir>/runtime/update-check.json`, 2-second timeout, `registry.npmjs.org` with `registry.npmmirror.com` fallback). When a newer release exists:

- `bpr serve doctor` prints the available version and upgrade command inline.
- Interactive commands (`bpr`, `bpr serve status/start/restart/install`, `bpr auth ...`) print a one-line notice to `stderr` from the local cache without making blocking network calls.
- Machine-readable/offline commands (`--version`, `models`, `config`, `usage`, `serve print-config`) stay strictly offline and never emit update notices.
- Set `BPR_NO_UPDATE_CHECK=1` to disable update checks completely (also automatically disabled when `CI=true`).

## Troubleshooting

| Symptom | Cause & Action |
|---|---|
| `ECONNREFUSED` on `127.0.0.1:17878` | Daemon is not running; run `bpr serve status` then `bpr serve start` (or rerun `bpr serve install`). |
| `warning: ... pins the transport for provider` | A project `opencode.json(c)` hardcodes `baseURL`/`apiKey` and shadows the global config written by `bpr serve install`. Remove that provider's `options` block from the project file. |
| `UPSTREAM_AUTH_FAILED` (401/403) | Token missing/expired or rejected by upstream. Run `bpr auth status`, then `refresh` or `login`. A persistent 403 right after refresh indicates an account-side restriction rather than a local credential error. |
| `RATE_LIMITED` (429) | Upstream throttling. Check `retryAfterMs` / `Retry-After` if present. Relay does not automatically retry 429 or switch accounts. |
| `PROTOCOL_INCOMPATIBLE` | Upstream SSE format changed; check `logs/relay.log` error code and update adapter tests. |
| `bpr` fails to locate `opencode` | Ensure OpenCode 2.x is installed and `opencode --version` works in your shell. |
| macOS Keychain prompt or timeout | Run `bpr auth login` in an unlocked graphical login session; check `/usr/bin/security` availability. |
