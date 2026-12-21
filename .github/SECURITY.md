# Security

CronCoil is designed for a single owner per Worker installation. The owner can schedule HTTP requests to approved destinations and see stored execution history. Treat the owner token as administrative access.

## Report a vulnerability

Use GitHub's private vulnerability report. Include the affected version, a short description, and steps to reproduce the issue using synthetic data or an installation you control. Send evidence through the private report, with secrets and personal data removed. [Report a vulnerability](https://github.com/0xarchit/CronCoil/security/advisories/new)

## Protect an installation

- Generate a fresh owner token and a separate encryption key for each installation. Keep both in Worker secrets and store a secure backup of the encryption key. A new encryption key cannot decrypt existing requests or destinations.
- Rotate the owner token if it is exposed, and revoke active sessions from Settings. Rotate any destination credentials that may have been exposed separately.
- Approve only HTTPS hosts and DNS operators you trust. The destination policy applies exact hostname matching, DNS checks, and same-origin redirect checks. For a direct request, Cloudflare resolves the hostname again when it connects, so the connection is not pinned to the address the DNS check approved. A hostile or compromised approved hostname can answer differently at check time and connect time (DNS rebinding); the check is an additional guard, not a guarantee about the peer address. If a job needs connection-level pinning, route it through the optional HTTP proxy relay you control: the relay resolves the hostname once, validates the address, and connects to that same address. Direct egress remains the default and the relay is optional.
- Use response previews only for endpoints whose responses are suitable for your execution history. Preview redaction is best effort.

See [deployment and recovery](../README.md#security-and-operations) for more on secret handling, upgrades, and recovery.
