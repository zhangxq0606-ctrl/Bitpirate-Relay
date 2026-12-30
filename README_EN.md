[简体中文](README.md)

# Bitpirate-Relay

A loopback-only OpenAI-compatible local relay CLI for personal Tencent WorkBuddy shared credits, featuring OpenCode integration, prompt-prefix caching observability, native OS credential storage, and zero runtime dependencies.

```text
$ bpr auth login cn
$ bpr serve install
$ bpr usage
Ledger: .../BitpirateRelay/usage.jsonl
Total:  42 req | in 182,400 | cached 164,160 (90.0%) | out 9,210 | credit 1.42
```

## Quick Start

Requirements: Windows or macOS, Node.js `24+`, and OpenCode `2.x` (OpenCode is optional if you call the local HTTP API directly).

### 1. Install the CLI

```bash
git clone https://github.com/zhangxq0606-ctrl/Bitpirate-Relay.git
cd Bitpirate-Relay
npm ci
npm run build:runtime
npm link
```

Once linked, `bpr` (and `bitpirate-relay`) are available from any directory. Defaults use OpenCode provider ID `bitpirate-relay` and daemon port `17878` to stay isolated from existing local setups.

### 2. Authorize and Run

```bash
# Authorize your own account via browser OAuth (`cn` default, or `intl`)
bpr auth login cn

# Mode A: Launch OpenCode with an ephemeral loopback relay (exits cleanly, no global edits)
bpr run -m bitpirate-relay/workbuddy-cn/kimi-k3.2-flash "Summarize this repository"

# Mode B: Install the persistent daemon and merge provider settings into global OpenCode config
bpr serve install
bpr serve autostart   # Optional: login autostart (Windows task / macOS LaunchAgent)
bpr serve doctor      # Read-only health check for daemon, config alignment, autostart, and slots
```

Other OpenAI-compatible clients (including Pi) can connect to `http://127.0.0.1:17878/v1`. Run `bpr serve print-config pi` or `bpr serve print-config openai` for secret-free configuration snippets; the local Bearer key lives in `runtime/service-key.json` inside the app data directory.

| Command | Description |
|---|---|
| `bpr [opencode args...]` | Launch OpenCode with an ephemeral relay |
| `bpr auth login\|refresh\|status\|logout [cn\|intl] [--account <name>]` | Manage default or named account slots |
| `bpr serve install\|start\|stop\|restart\|status\|autostart\|off\|doctor\|print-config` | Manage daemon, login autostart, and client snippets |
| `bpr usage` | Summarize lifetime tokens, prefix cache hits, and credits |
| `bpr models [--raw]` / `bpr config [--dir <path>]` | Inspect routes (`--raw` omits provider prefix) and config |

## Key Features

- **Zero runtime dependencies & strict boundaries**: Pure Node.js listening on `127.0.0.1` only. Credentials stay encrypted in Windows DPAPI or macOS Keychain with cross-process refresh locking; logs are allowlist-redacted locally and never uploaded.
- **Prefix caching normalization & lifetime ledger**: Tools are deterministically sorted and empty assistant content blocks normalized before hashing and sending, avoiding accidental cache misses. A non-rotating `usage.jsonl` ledger tracks hit ratios and credits.
- **Streaming resilience & strict SSE checks**: Handles streaming and non-streaming chat, non-empty tool-call first-frame alignment, reasoning-effort validation, and bounded PNG/JPEG/WebP image input. Cancels upstream on client disconnect, retries transient pre-content failures with short backoff, and surfaces `429 Retry-After`.
- **Unified Windows & macOS UX**: Single `bpr` entry point injects domestic `NO_PROXY` rules automatically, supports login autostart (windowless Windows task / macOS LaunchAgent), and runs background OAuth pre-refresh.
- **Declarative multi-account & custom models**: Ships with `cn` and `intl` default slots plus `--account <name>` for additional accounts (enforces distinct UIDs and manual switching only — never auto-rotation). Override models and budgets via local `config.json`.

## Compliance & Disclaimer

This project is intended solely for local interoperability research with accounts you lawfully own and authorize. It never scans other applications, extracts existing cookies, spoofs device/client fingerprints, rotates account pools automatically, or bypasses rate limits or billing.

WorkBuddy's model-level chat endpoints are not public stable APIs and may change or be restricted at any time. No long-term compatibility is guaranteed; do not use this software in violation of upstream terms of service.

## Development & Documentation

```bash
npm run check   # Typecheck + build + full test suite (same command used in CI)
```

- [Architecture](ARCHITECTURE.md)
- [Operations & Troubleshooting](docs/OPERATIONS.md)
- [Security Policy](SECURITY.md)
- [MIT License](LICENSE)
