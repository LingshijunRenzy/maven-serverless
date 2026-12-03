# Security model

[简体中文](../zh-CN/security.md) · [Reporting policy](../../SECURITY.md) · [Configuration](configuration.md) · [Operations](operations.md)

The Worker is the access boundary. Hono routes authenticate and authorize requests against D1; R2 provides private object storage. D1 controls which object is published at each logical path. Never expose the R2 bucket through a public development URL, public custom domain, or another unauthenticated gateway, including for repositories marked public. Public reads are an application policy enforced by the Worker.

## Authentication and permissions

Tokens consist of an ID and a cryptographically random secret. Basic uses `tokenId:secret`; Bearer uses `tokenId.secret`. D1 stores a SHA-256 digest bound to the token ID rather than the recoverable token secret. The API returns a new secret once; there is no secret retrieval endpoint. Avoid browser storage, committed files, URLs, tracing, and logs for credentials.

Service grants combine repository ID, a canonical case-sensitive prefix, and exactly one of `read`, `deploy`, or `delete`. Prefixes match complete segments: `com/acme` covers `com/acme/demo`, not `com/acmecorp`. Capabilities are independent. Consumers need read, standard publishers need read and deploy, and deletion should be separately delegated. Admin is a privileged role for repository/token management and repository operations; do not use administrator credentials for routine CI publishing.

The implementation uses the ordinary D1 binding for authentication and publication-pointer reads, without opting into replica read sessions; these reads go to the primary. Preserve this consistency boundary if changing the adapters. Treat unavailable authentication, corrupt authorization state, and invalid runtime configuration as failures; do not add cached positive grants or public fallbacks that extend revoked access.

## Browser sessions, Origin, and CSRF

Deployed sessions use a Secure, HttpOnly, host-only `__Host-maven_session` cookie with Path=/ and SameSite=Lax. Local HTTP uses `maven_session_dev`. Sessions last no more than eight hours or the owning token's remaining lifetime, whichever is shorter; verification checks current expiry and revocation.

Session writes require an exact configured Origin and a valid `X-CSRF-Token`; login requires matching Origin before issuing the session. Header-authenticated writes can omit Origin for CLI compatibility, but a provided Origin must match. Cross-site fetch writes are rejected. Header credentials take precedence over cookies; do not assume that a cookie relaxes an invalid header or an absent grant.

Failed authentication is limited by trusted source, with session-creation and active-session limits separately enforced. Production source identification relies on Cloudflare's trusted client-IP header; placing another gateway in front requires preserving the trust boundary. Limits reduce specific resource pressure and do not replace account-level traffic controls.

## Publication and parsing

Uploads are stored under unique R2 keys before D1 commits a logical path pointer. Final publication transaction guards recheck repository revision/status, deploy authorization, current token revocation and expiry, upload operation expiry, source-lease handoff, and write conditions. Expiry is checked at D1 statement execution time. A token that expires or is revoked while an upload is running must not publish a new pointer merely because initial authentication passed. Existing in-flight downloads are not forcibly recalled by revocation.

With redeployment disabled, identical artifact bytes are idempotent and different bytes conflict. Exact metadata and its signature attachment are replaceable; XML bytes are preserved without a merge. Serialize publishers per repository/groupId/artifactId to prevent metadata updates from overwriting each other. This is per-file publication, not an atomic multi-file release transaction, a signed release guarantee, or protection against an authorized delete grant.

Metadata parsing accepts bounded UTF-8 XML, rejects DOCTYPE/ENTITY declarations, disables entity processing, and limits nesting. Payloads are capped at 64 MiB per artifact and 1 MiB per metadata XML, or lower configured values; admission, upload budgets, source leases, and bounded maintenance work further constrain resource use. Signing attachments are stored without cryptographic verification. MD5/SHA-1 checksum compatibility is not a publisher authenticity guarantee; verify trusted signatures or stronger digests in your own supply-chain policy.

## Transport and responses

Staging and production require HTTPS. If Cloudflare TLS version metadata is present, the Worker accepts TLS 1.2 or 1.3. It does not treat spoofable forwarded-protocol headers as proof of secure transport. Deployed responses set HSTS with `max-age=31536000; includeSubDomains`; operators must ensure affected subdomains support HTTPS before use.

Application responses are no-store and use same-origin resource policy. Artifact responses use safe content headers, and browsing/administration is handled separately from raw artifact serving. Do not weaken Worker-first assets routing or add a proxy cache that bypasses authentication on private paths. Client-side Maven/Gradle caching remains the client's responsibility.

## Instance operator responsibilities

The template does not provision resources or guarantee a deployed instance's security. The operator owns domain/TLS configuration, private R2 access, D1/R2 permissions, environment separation, cloud and CI secrets, backups, restore validation, monitoring, token rotation, retention/deletion decisions, and dependency updates. Review applicable Cloudflare limits and costs; application quotas are not a hard billing cap.

A D1 rollback can restore previously revoked credentials or old sessions. Maintain a revocation record outside the rollback set, replay it before reopening traffic, and delete all restored sessions. Follow [Operations](operations.md) for an isolated consistent D1+R2 restore. Report upstream implementation vulnerabilities using [SECURITY.md](../../SECURITY.md); report instance-specific exposure to that instance's operator.
