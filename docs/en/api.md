# HTTP API

[简体中文](../zh-CN/api.md) · [Clients](maven.md) · [Security](security.md)

Management endpoints are under `/api/v1`. Repository management uses the repository **ID**; artifact URLs use the repository **slug**. All application responses are `Cache-Control: no-store`; correlate failures with `X-Request-ID`.

## API documentation and OpenAPI

Each instance serves unauthenticated API documentation on its own origin:

- Browsable API documentation: `https://<host>/api-docs` renders the OpenAPI document in the browser using self-hosted scripts and styles only (no external CDN), compatible with the site Content-Security-Policy.
- Machine-readable OpenAPI 3.1 specification: `https://<host>/openapi.json` (`Content-Type: application/json; charset=utf-8`). Its authoritative static source is [docs/openapi.json](../openapi.json), organized into System, Management API, and Maven tags with `basicAuth`, `bearerAuth`, and `sessionCookie` security schemes, management JSON error bodies, Maven plain-text errors, cursor pagination, and virtual checksum behavior.

Update the static specification together with any route, parameter, response, status, or error-code change; the worker tests verify that `/openapi.json` and `/api-docs` are served without authentication and that key paths are present.

## Authentication

Send `Authorization: Basic <base64(tokenId:secret)>` or `Authorization: Bearer tokenId.secret`. Invalid credentials fail even when a public repository would otherwise allow anonymous reads. `admin` is a token role with repository and token management authority; `service` tokens receive explicit repository/prefix/capability grants. `read`, `deploy`, and `delete` are independent.

The token-issue form lets administrators choose a custom token ID, set a tag, choose an expiry unit, and select independent **Read** and **Write** checkboxes for each repository and prefix. Read creates a `read` grant; Write creates `deploy` and `delete` grants. Select both for private publishing with read access. Existing tokens keep their original grants, and the API still accepts the three independent capabilities for narrower access. The 32-grant limit counts expanded capabilities: Read and Write together use three grants.

Browser login creates an HttpOnly session cookie. Deployed cookies are `__Host-maven_session; Secure; Path=/; SameSite=Lax`; local development uses `maven_session_dev`. Session lifetime is bounded by the configured TTL and token expiry. Each verification checks the current token's expiry and revocation.

Unsafe requests using a session require an exact `Origin: <APP_ORIGIN>` and `X-CSRF-Token` from login or `GET /session`; login requires Origin but has no prior CSRF token. Unsafe requests using an Authorization header may omit Origin, but a supplied Origin must match. Both mechanisms reject `Sec-Fetch-Site: cross-site`. Authorization headers take precedence over cookies. `DELETE /session` requires a session, so omit an Authorization header when logging out.

## Endpoints

All rows below are relative to `/api/v1`. JSON bodies use `Content-Type: application/json` with optional `charset=utf-8`; non-identity content encoding is rejected. Input objects and query parameters are strict unless specified otherwise.

| Method and path | Access | Request / result |
|---|---|---|
| `POST /bootstrap` | Bootstrap secret, uninitialized installation | `{ "secret": "…" }`; `201` with installation and first admin token |
| `POST /session` | Token credentials and matching Origin | `{ "tokenId": "…", "secret": "…" }`; `200`, cookie, identity, csrfToken, expiresAt |
| `GET /session` | Authenticated token or session | `200` with identity; CSRF and expiry are null for header authentication |
| `DELETE /session` | Session, Origin, CSRF | Delete current session and expire cookie; `204` |
| `GET /repositories` | Anonymous/public, service/visible, admin/all | `cursor`, `limit`, `includeInactive`; `{ items, nextCursor }`; inactive inclusion is admin-only |
| `POST /repositories` | Admin | Repository creation JSON; `201`, Location, ETag, repository document |
| `GET /repositories/:id` | Repository visibility/read access; admin | `200` repository document with `etag`, plus ETag header |
| `PATCH /repositories/:id` | Admin, required If-Match | Editable repository fields; `200` updated document and ETag |
| `GET /repositories/:id/entries` | Public anonymous read or authorized read | `prefix`, `cursor`, `limit`; immediate child `{ items, nextCursor }`; directory items include an `etag` |
| `GET /repositories/:id/files` | Public anonymous read or authorized path read | Required `path`; `200` file information including size, digests, etag |
| `DELETE /repositories/:id/files` | Admin or both read and delete grants | Required exact `path` and If-Match; `204`; missing file `404` |
| `DELETE /repositories/:id/directories` | Admin or both read and delete grants covering the directory | Required non-root canonical directory `path` and If-Match directory ETag; `204`; missing directory `404`; more than 100 files `409 DIRECTORY_TOO_LARGE` |
| `GET /tokens` | Admin | `{ items }`, including status and grants; no secrets |
| `POST /tokens` | Admin | Token creation JSON; `201` with `{ token, secret }` |
| `POST /tokens/:id/revoke` | Admin | No body required; `204`; last current valid admin cannot be revoked |
| `GET /audit` | Admin | `cursor`, `limit`; paginated events |

Repository creation fields are `slug`, `displayName`, `versionPolicy` (`release`, `snapshot`, `mixed`), `allowRedeploy` (boolean), and optional `visibility` (`public`, `private`, default `private`). Slugs match `[a-z0-9][a-z0-9-]{0,62}` and cannot be changed. PATCH accepts a nonempty selection of `displayName`, `visibility`, `versionPolicy`, `allowRedeploy`, `status` (`active`, `disabled`, `archived`). Inactive repositories reject Maven traffic; archival does not physically delete artifacts.

Token creation fields are `tag`, `role` (`admin` or `service`), optional `tokenId`, optional `expiresIn` with `expiresUnit` (`hour`, `day`, `week`, `month`, or `year`), and optional `grants` (at most 32). A custom `tokenId` must start with `t_`, may use letters, numbers, `_`, or `-`, and may not exceed 32 characters total; there is no additional minimum length. Months are 30 days and years are 365 days; the maximum finite expiry is 365 days. Leave `expiresIn` empty in the UI or set it to `0` with a unit to issue a permanent token. `tag` is required; provide both expiry fields or neither to use the role's default. Each grant is `{ repositoryId, prefix, capability }`, using canonical case-sensitive path segments; `""` covers the repository. Admin tokens must not have grants. Service tokens may have no grants, in which case they receive no private repository capabilities. Default expiry is 365 days for admin, 90 for service. Issue a replacement and revoke the old token to change credentials or grants; there is no token-edit endpoint. Timestamps are Unix milliseconds; permanent tokens return `expiresAt: null`.

Repository, browse, and audit lists default to 50 items, maximum 100. Follow `nextCursor` until null, retaining the same query scope. Cursors are opaque and bound to their intended query/access context. Browse prefix defaults to root (`""`); paths are logical repository paths, without a leading slash. URL-encode query values.

Directory entries returned by `GET /repositories/:id/entries` include an opaque quoted `etag` that changes whenever any descendant file is published, replaced, or deleted. `DELETE /repositories/:id/directories` is the recursive directory deletion endpoint. It requires `path` as its only query parameter—a non-root canonical directory path—and `If-Match` with the current directory ETag. An administrator, or a service token with both `read` and `delete` grants covering the directory path (such a grant prefix covers every descendant file), may call it; the server also verifies every descendant file inside the transaction. The delete is atomic: it removes all descendant files, their virtual checksum views and directory rows, retires each file's upload operation for background GC without deleting R2 objects inline, and records one `delete` audit event per file plus a `delete.directory` event. Sibling directories with similar-looking prefixes, metadata outside the directory, and repository rows are untouched. An existing empty directory succeeds with its matching ETag; a missing directory returns `404`, including a retry after a successful delete. Missing `If-Match` returns `428`, a stale snapshot after a concurrent change returns `412`, and a directory containing more than 100 files is rejected with `409 DIRECTORY_TOO_LARGE` before any change. The repository root, `.`/`..`, absolute or trailing-slash paths, `*`, non-canonical paths, and checksum-suffixed virtual paths are rejected with `400`; an exact file path is not a directory (`404`). Repositories are still archived rather than deleted in bulk. The `/browse` UI exposes folder deletion only to identities allowed to delete the directory and shows a confirmation dialog with the directory path and current directory ETag.

## Bootstrap and management flow

Bootstrap is one-time and returns the first administrator secret only once. It also creates private `releases` (release, no redeploy), `snapshots` (snapshot, redeploy allowed), and `private` (mixed, no redeploy) repositories. An initialized installation returns `409 ALREADY_INITIALIZED`; changing the bootstrap secret does not reset it. Capture secret-bearing responses directly into private storage; do not run these commands with shell tracing or publish their output in logs.

```sh
# APP_URL and BOOTSTRAP_SECRET must already be set in the private environment.
node --input-type=module -e \
  'process.stdout.write(JSON.stringify({secret:process.env.BOOTSTRAP_SECRET}))' |
  curl --fail-with-body --silent --show-error \
    --header 'Content-Type: application/json' --data-binary @- \
    "$APP_URL/api/v1/bootstrap"
```
After bootstrap, set the returned administrator ID and secret in your private environment. The example creates `team-releases` to avoid the bootstrap repository's slug. This helper passes the Authorization header through curl's standard input rather than the process arguments. Set `APP_URL` to the instance's HTTPS origin.

```sh
# Set APP_URL, ADMIN_TOKEN_ID and ADMIN_TOKEN_SECRET through your private environment.
api() {
  printf 'header = "Authorization: Bearer %s.%s"\n' \
    "$ADMIN_TOKEN_ID" "$ADMIN_TOKEN_SECRET" |
    curl --fail-with-body --silent --show-error --config - "$@"
}

api "$APP_URL/api/v1/repositories" \
  --header 'Content-Type: application/json' \
  --data '{"slug":"team-releases","displayName":"Private releases","visibility":"private","versionPolicy":"release","allowRedeploy":false}'

# Set REPOSITORY_ID to the returned id, not the slug.
api "$APP_URL/api/v1/tokens" \
  --header 'Content-Type: application/json' \
  --data "{\"tokenId\":\"t_KuayueMavenCi001\",\"tag\":\"CI publisher\",\"role\":\"service\",\"expiresIn\":30,\"expiresUnit\":\"day\",\"grants\":[{\"repositoryId\":\"$REPOSITORY_ID\",\"prefix\":\"com/acme\",\"capability\":\"read\"},{\"repositoryId\":\"$REPOSITORY_ID\",\"prefix\":\"com/acme\",\"capability\":\"deploy\"}]}"

api "$APP_URL/api/v1/repositories/$REPOSITORY_ID"

# Set REPOSITORY_ETAG to the exact quoted ETag from the preceding response.
api "$APP_URL/api/v1/repositories/$REPOSITORY_ID" \
  --request PATCH --header 'Content-Type: application/json' \
  --header "If-Match: $REPOSITORY_ETAG" --data '{"status":"disabled"}'

# Set TOKEN_ID_TO_REVOKE to the service token id to retire.
api "$APP_URL/api/v1/tokens/$TOKEN_ID_TO_REVOKE/revoke" --request POST
```
Use curl `--include` on repository GET if you need its response headers, or copy the document's `etag`. Store the newly issued service secret immediately; later list calls cannot retrieve it. Issue consumer tokens with only `read`, and delegate deletion with a separate grant. Maintain another valid administrator before retiring an administrator token.

## Maven HTTP endpoints

| Method | Path / behavior | Access |
|---|---|---|
| `GET`, `HEAD` | `/maven/:slug/<logical-path>`; artifact bytes or virtual checksum; `200`, conditional `304`, single-range `206` | read, or anonymous public read |
| `PUT` | Same stored-file path; `201` created, `204` idempotent identical artifact or replaced metadata, `409` conflicting immutable artifact | deploy |
| `PUT` | Checksum suffix `.md5`, `.sha1`, `.sha256`, `.sha512`; verify current parent; `204` | deploy on parent path |
| `DELETE` | Exact stored-file path; `204`; missing file is also `204` without If-Match | delete; If-Match optional |
| `GET` | `/healthz`; `{ "status": "ok" }` | No authentication; configuration/transport checks still apply |

`/maven` directory requests do not list entries; use the `/browse` UI or management entries API. The `/browse` directory listing shows per-file and per-directory delete actions only for identities with both `read` and `delete` access (or administrators), and the file details page keeps the same explicit ETag confirmation. Maven DELETE always targets one exact file. Recursive folder deletion is available only through the management `/repositories/:id/directories` endpoint and the `/browse` folder action; repositories themselves are not deleted in bulk, and repository archival does not remove artifacts. A checksum cannot be deleted independently (`405`). Deleting its parent removes its virtual checksums. Maven DELETE needs only `delete`, unlike management API deletion, which needs `read` plus `delete` and a precondition. Maven PUT accepts `If-Match` or create-only `If-None-Match: *`; do not combine them. Reads support standard ETag/date preconditions; invalid or unsatisfiable ranges can return `416`. See [Clients](maven.md) for immutability and metadata concurrency rules.

## Errors

Management errors use:

```json
{"error":{"code":"FORBIDDEN","message":"…","requestId":"req_…"}}
```

Maven errors are plain text with a stable code and request ID; HEAD responses have no body. Maven `401` responses advertise Basic authentication through `WWW-Authenticate`. Not all errors share the same code: handle status plus code, not human-readable message text.

| Status | Typical codes / meaning | Response |
|---|---|---|
| `400` | INVALID_INPUT, INVALID_TOKEN_INPUT, INVALID_REQUEST, INVALID_JSON, INVALID_HEADER, HTTPS_REQUIRED | Correct input or transport |
| `401` | AUTHENTICATION_REQUIRED, INVALID_AUTHENTICATION, TOKEN_INVALID, INVALID_BOOTSTRAP_SECRET | Supply current credentials |
| `403` | FORBIDDEN, ADMIN_REQUIRED, SESSION_REQUIRED | Check grants, role, Origin, CSRF, or session mechanism |
| `404` | NOT_FOUND, TOKEN_NOT_FOUND | Check identity, active repository, and path; visibility can hide resources |
| `405` | METHOD_NOT_ALLOWED | Follow Allow; virtual checksum deletion is unsupported |
| `408` | BODY_READ_TIMEOUT, BODY_TIMEOUT | Bounded request body exceeded its deadline |
| `409` | ALREADY_INITIALIZED, SLUG_CONFLICT, LAST_ADMIN, WRITE_CONFLICT, CHECKSUM_MISMATCH, OPERATION_EXPIRED, DIRECTORY_TOO_LARGE | Resolve initialization, identity, lifecycle, publication, checksum, or directory-size conflict |
| `412` | PRECONDITION_FAILED, REPOSITORY_REVISION_MISMATCH | Fetch current state before deciding whether to retry |
| `413` | BODY_TOO_LARGE, METADATA_TOO_LARGE | Reduce payload to configured limit |
| `416` | Unsatisfiable/unsupported range | Request a supported byte range or whole file |
| `422` | INVALID_METADATA, INVALID_MAVEN_LAYOUT, VERSION_POLICY_VIOLATION | Correct content, coordinates, or version policy |
| `428` | PRECONDITION_REQUIRED | Supply the current quoted ETag in If-Match |
| `429` | AUTHENTICATION_RATE_LIMITED, ACTIVE_SESSION_LIMIT, SESSION_CREATE_RATE_LIMITED, BODY_ADMISSION_EXCEEDED, METADATA_ADMISSION_EXCEEDED, UPLOAD_REPOSITORY_BYTES_EXCEEDED, UPLOAD_TOKEN_BYTES_EXCEEDED, UPLOAD_REPOSITORY_WRITES_EXCEEDED, UPLOAD_TOKEN_WRITES_EXCEEDED, GC_BACKLOG_LIMIT_EXCEEDED | Respect Retry-After when supplied; reduce load |
| `500` | INTERNAL_ERROR, authentication/session integrity errors | Investigate server-side integrity using request ID |
| `503` | CONFIGURATION_UNAVAILABLE, authentication/catalog/storage unavailable | Inspect configuration and dependencies; retry with backoff after recovery |
