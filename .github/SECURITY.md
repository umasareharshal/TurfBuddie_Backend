# Security policy

## Reporting a vulnerability

Do **not** open a public issue, PR or chat message with the details.

Use GitHub's private reporting: **Security > Report a vulnerability** on this repository, or
contact the repository owner (@umasareharshal) directly. Include the affected endpoint or file, the
steps to reproduce, and the impact you expect.

You will get an acknowledgement within 2 working days. Response targets by severity are in
[docs/VULNERABILITY_MANAGEMENT.md](../docs/VULNERABILITY_MANAGEMENT.md).

## Leaked secret?

Revoke and rotate it first (Firebase, Razorpay, HelloTick, SMTP), then tell the owner. Removing it
from git does not make it safe. See [docs/SECURITY_POLICY.md](../docs/SECURITY_POLICY.md).

## Supported versions

Only the latest release on `main` receives fixes.
