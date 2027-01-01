[简体中文](README.md)

# Bitpirate-Relay

A loopback-only OpenAI-compatible local relay CLI for personal Tencent WorkBuddy shared credits, bringing them into OpenCode, Pi, and other OpenAI-compatible clients with prompt-prefix caching observability and native OS credential storage.

```text
$ bpr init
Environment: darwin / Node 24.x
Detected clients: OpenCode=yes, Pi=no
...
Setup complete.
Next: run `opencode` (or `bpr run "Summarize this repository"`).
```

## Quick Start

Requirements: Windows 10/11 (built-in Windows PowerShell 5.1 works out of the box; PowerShell 7 is used when present) or macOS 13+, Node.js `24+`, and OpenCode `2.x` or Pi (optional if calling the HTTP API directly).

### 1. Install the CLI

```bash
npm install -g bitpirate-relay
```

Once installed, `bpr` (and `bitpirate-relay`) are available from any directory. Defaults use provider ID `bitpirate-relay` and daemon port `17878` to stay isolated from existing local setups. `bpr` checks for new npm releases in the background at most once every 24 hours and prints a one-line upgrade hint in interactive commands or `bpr serve doctor` (opt out with `BPR_NO_UPDATE_CHECK=1`); upgrade with `npm install -g bitpirate-relay@latest && bpr serve restart`.

> Alternative install methods: download a prebuilt `.tgz` from [GitHub Releases](https://github.com/zhangxq0606-ctrl/Bitpirate-Relay/releases) and run `npm install -g ./bitpirate-relay-<version>.tgz`, or build from source (`git clone https://github.com/zhangxq0606-ctrl/Bitpirate-Relay.git && cd Bitpirate-Relay && npm ci && npm run build:runtime && npm link`).

### 2. Run One-Step Setup

```bash
bpr init
```

The wizard detects installed clients, runs browser OAuth for your own account (skipped if already authorized), starts the persistent daemon, writes OpenCode / Pi configuration (with a one-time backup), optionally registers login autostart, and runs `bpr serve doctor`. For non-interactive scripts, pass `--site cn --client all --autostart --yes`.

Then open OpenCode (or `/model` in Pi) and pick a `bitpirate-relay/*` model.

## Commands

| Command | Description |
|---|---|
| `bpr init [options]` | One-step setup: OAuth login, daemon, client config, and doctor |
| `bpr [opencode args...]` | Launch OpenCode with an ephemeral relay (fails fast if unauthenticated) |
| `bpr auth login\|refresh\|status\|logout [cn\|intl] [--account <name>]` | Manage default or named account slots |
| `bpr serve install [--client opencode\|pi\|all\|none]` | Start/restart daemon and merge OpenCode or Pi config (default: `opencode`) |
| `bpr serve autostart` / `bpr serve off` | Register or remove login autostart (Windows task / macOS LaunchAgent) |
| `bpr serve uninstall [--client opencode\|pi\|all]` | Stop daemon, remove autostart, and drop `bitpirate-relay` from client configs |
| `bpr serve doctor` / `bpr serve print-config <pi\|openai>` | Read-only diagnostics / secret-free client config snippets |
| `bpr usage` | Summarize lifetime tokens, prefix cache hits, and credits |
| `bpr models [--raw]` / `bpr config [--dir <path>]` | Inspect routes (`--raw` omits provider prefix) and config |

## Key Features

- **Zero runtime dependencies & strict boundaries**: Pure Node.js listening on `127.0.0.1` only. Credentials stay encrypted in Windows DPAPI (PowerShell 5.1/7 compatible) or macOS Keychain with cross-process refresh locking; logs are allowlist-redacted locally and never uploaded.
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
