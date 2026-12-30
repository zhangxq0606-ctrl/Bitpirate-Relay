# Security Policy

## Security Boundaries

Bitpirate-Relay is designed to run locally on a single developer workstation:

- Binds strictly to loopback `127.0.0.1`.
- Uses a random local Bearer key separate from upstream OAuth credentials.
- Stores OAuth credentials only via native OS mechanisms (Windows current-user DPAPI or macOS Keychain).
- Redacts logs via strict field allowlists; message prompts, images, tool payloads, cookies, and tokens are never logged.
- Never reads other applications' session files, cookies, or credentials.

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities. Please report vulnerabilities privately using GitHub Security Advisories (`Security` -> `Report a vulnerability`) on this repository.

Include a concise description of the issue, affected OS/Node version, and minimal reproduction steps with all secrets redacted.
