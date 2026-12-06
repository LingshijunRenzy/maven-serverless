# Operations and recovery

[简体中文](../zh-CN/operations.md) · [Deployment](deployment.md) · [Configuration](configuration.md) · [Security](security.md)

An instance consists of a Worker, a private R2 bucket, and a D1 database. D1 is authoritative for credentials, repository policy, published paths, upload lifecycle, and audit. R2 stores bytes under unique internal object keys; an R2 object alone is not a published file. Keep all downloads behind the Worker.

## Routine operation

Use [template updates](template-updates.md) to merge upstream code while preserving instance configuration. Review the update PR and validate staging before deploying production; the updater does not apply remote migrations or publish cloud resources.

Use separate staging and production resources. Track the deployed commit, migration version, runtime configuration, domains, cron schedule, secret rotation dates, and backup identifier. `GET /healthz` confirms that the request handler and runtime configuration respond; it does not verify D1, R2, or recovery readiness. Verify an authorized download and a controlled publication in staging before promotion.

Monitor HTTP failures, D1/R2 errors, scheduled run failures, due GC backlog, exhausted GC jobs, upload quota rejection, session admission rejection, and storage growth. Diagnostics contain stable event/error codes and request IDs; the administrator-only `/api/v1/audit` exposes recorded management/publication events. Restrict logs and avoid credential-bearing request bodies and headers.

Publishers for the same repository and groupId:artifactId must run serially. Metadata is replaced with the client's original XML bytes; the server does not merge concurrent metadata. Disabling a repository prevents ordinary access while retaining its data. It is not a global maintenance lock: administrators can still change configuration and scheduled GC still runs.

## Garbage collection and maintenance

The default cron runs every five minutes. Each scheduled run cleans expired session/rate/budget records and processes bounded GC work. Current limits and the GC write-capacity formula are in [Configuration](configuration.md).

Failed or expired uploads and retired objects are tracked by D1. Retired objects have a default 24-hour grace period; active upload source leases prevent premature collection. GC claims use a 15-minute lease, storage cleanup is followed by a 5-minute quarantine, and retry backoff is capped at one hour. Eight failed attempts exhaust a job and require operator investigation. These are lifecycle safeguards, not a backup or a version-retention service.

`429 GC_BACKLOG_LIMIT_EXCEEDED` closes upload admission when outstanding work exceeds the configured threshold. Check that cron actually fires at the configured cadence, investigate `gc.scheduled.failure` / `gc.backlog` and exhausted rows, and resolve D1 or R2 failures before increasing admission limits. Do not delete R2 keys by name or reset lifecycle columns to clear an alert: a current published file may still reference an object.

## Consistent backup

**D1 and R2 are a single recovery set.** An earlier D1 snapshot plus a later bucket copy can point to objects that GC has already removed; a bucket copy without D1 cannot reconstruct credentials, policy, or publication state. Cloudflare D1 recovery facilities do not automatically restore R2 to the same point.

For a controlled backup:

1. Block all instance ingress and administration at a boundary outside the application. Suspend publishing jobs and scheduled GC, and wait for in-flight uploads and GC claims to finish. Changing repository status alone does not freeze all mutation.
2. Export the complete D1 database and preserve its schema, migrations, repository IDs, tokens/grants, upload operations, file pointers, directories, audit, and cursor signing state. Use Cloudflare's current supported D1 export or recovery tooling; retain the code/configuration version too.
3. Copy R2 objects referenced by the exported `files` table under their exact original keys. For a complete operational snapshot, also preserve non-collected operation objects and journals, or finish their cleanup before capture. Record incomplete multipart uploads; a live multipart journal cannot be treated as a completed object backup.
4. Produce a private manifest of snapshot identity, D1 export digest, table/schema inventory, operation states, file upload IDs/object keys, object sizes, and SHA-256 digests. Verify every referenced object byte-for-byte; verify metadata without reserialization.
5. Encrypt and store the export, objects, manifest, and configuration in a separate access-controlled location. Keep an independent durable record of revocations and security changes after the snapshot. That record must survive losing or rolling back the source D1 database.
6. Validate the set in an isolated destination before releasing the maintenance boundary. Resume GC and publishing only after the capture is verified.

If writes must continue during backup, design and validate an external coordinated snapshot/journal mechanism first. An arbitrary sequence of live D1 export and R2 listing is not a consistent backup procedure.

## Restore into isolated resources

The repository provides **local recovery tests, not an automated remote restore script**. Cloud resource export, copying, import, access blocking, and cutover require an operator procedure appropriate to the account and current provider tooling.

Restore into a new private R2 bucket and D1 database, with a separate Worker origin and ingress/cron disabled. Keep source resources untouched until validation and cutover complete.

1. Validate the manifest and D1 export digest before importing anything. Restore the schema and data from the same recovery set; do not apply an older database to incompatible code or silently rebuild only the `files` table.
2. Restore referenced R2 objects under their original keys; validate byte size and SHA-256, including original metadata bytes. A copy may change R2 ETags, so compare content digests rather than assuming provider ETags remain identical.
3. Validate database integrity and the complete `files → upload_operations → R2 object` chain. A current file must reference its matching published operation, key, size, and digests. Reject missing/corrupt objects and inconsistent lifecycle states. Reconcile unfinished uploads and GC claims before enabling cron; never resume a stale multipart ID blindly.
4. **Replay all post-snapshot token revocations before accepting traffic.** Restoring an old database can resurrect a token revoked later. Reapply security-relevant grants, visibility changes, and required deletions too; if the post-snapshot record is incomplete, keep the instance isolated and replace affected credentials.
5. **Delete all restored rows from `sessions` before accepting traffic**, so old browser cookies cannot become valid again. Rotate compromised credentials and use a new bootstrap secret for the target environment. Restoring an initialized installation does not make bootstrap available again.
6. Bind the validated database and bucket to the target Worker, check APP_ORIGIN, HTTPS, secrets, migrations, and cron cadence, and test public/private read boundaries, revoked/expired token denial, admin access, metadata/checksums, and a controlled publication.
7. Cut over the domain only after validation; retain the previous resources and recovery set according to your rollback/retention policy. Resume scheduled maintenance and observe backlog before reopening publishing at full rate.

The required session reset, executed **only against the isolated restored database**, is:

```sql
DELETE FROM sessions;
```

Administrative APIs protect the last currently valid administrator from revocation, but an offline restore can still lose all valid administrators through expiry or invalid state. Keep recovery administrator credentials under controlled custody and plan that case before an incident; there is no documented automatic admin-reset endpoint.

## Local recovery validation

```sh
pnpm test:recovery
```

The harness uses isolated local Worker/D1/R2 state under `.state/recovery-runs`, a terminal-only operation policy, and a manifest of database/object/reference digests. It exercises successful reconstruction and missing/corrupt object rejection without importing into cloud resources. Its local success does not establish a remote backup's consistency or a deployed instance's recovery time. See [Development](development.md) for tool requirements.
