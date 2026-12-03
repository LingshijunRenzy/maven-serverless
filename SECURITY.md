# Security policy

[简体中文](SECURITY.zh-CN.md) · [Security model](docs/en/security.md)

Report implementation vulnerabilities privately. Do not publish tokens, bootstrap secrets, cookies, private package contents, exploit payloads, or instance/account details in a public issue or pull request.

## Private reporting

GitHub private vulnerability reporting is the recommended channel for the upstream template. If this repository's Security page offers **Report a vulnerability**, use it to send a private report. Availability must be checked in the actual repository; this policy does not assert that the feature is enabled. Maintainers should enable it in the repository's security settings.

If the option is unavailable, use an existing verified private contact channel for the maintainers. If no such channel is published, open a public issue requesting a private security contact **without vulnerability details**, and wait for an authenticated private route before sharing the report. No security email address is specified by this project.

Include the affected commit/version, component or endpoint, minimal reproduction, expected and actual behavior, prerequisites, and likely impact. Use synthetic credentials and private attachments; describe any real credential exposure without including the credential itself. Coordinate disclosure with maintainers; this policy makes no response-time or remediation SLA promise.

## Template and instance responsibilities

Upstream maintainers handle vulnerabilities in the reusable source, dependency choices, migrations, and documented defaults. Report against the current source when possible and include the exact affected revision; deployment versions may differ.

Each generated repository and deployed instance has its own operator. That operator owns cloud permissions, private R2 configuration, domain/TLS, CI and runtime secrets, grant assignment, patch adoption, monitoring, consistent D1+R2 backups, revocation replay, session clearing after restore, and incident response. Instance-specific configuration exposure should be reported privately to that operator. A fix in this template does not update deployed copies automatically.

If credentials may have leaked, the instance operator should revoke and replace them promptly, protect access to logs/backups, and retain a revocation record outside database rollback sets. Follow the [security model](docs/en/security.md) and [operations guide](docs/en/operations.md) for deployment boundaries and recovery requirements.
