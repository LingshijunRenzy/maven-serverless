# Configuration and resource limits

[简体中文](../zh-CN/configuration.md) · [Deployment](deployment.md) · [Operations](operations.md)

`src/env.ts` defines runtime validation. Missing variables use documented runtime defaults; the template values below are explicit starting values in the Wrangler files. Missing or invalid required configuration returns `503 CONFIGURATION_UNAVAILABLE` and causes scheduled runs to fail.

## Bindings and secrets

| Name | Type | Requirement |
|---|---|---|
| `DB` | D1 binding | Authentication, repository policy, published file pointers, operations, and audit |
| `R2_ARTIFACTS` | R2 binding | Private bucket containing original artifact bytes |
| `ASSETS` | Workers assets binding | `dist/client`; `run_worker_first=true`, `not_found_handling=none` |
| `BOOTSTRAP_SECRET` | Worker secret | Bootstrap secret: 32–512 UTF-8 bytes, no control characters, at least 16 distinct byte values |

Use separate D1 databases, R2 buckets, domains, and secrets for staging and production. Disable the R2 public development URL and public custom domains; downloads must pass through the Worker. Local `.dev.vars` is a private secrets file. `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` belong to deployment tooling, not application runtime configuration; do not put them in Wrangler vars.

## Site identity

The optional `SITE_*` variables provide the equivalent of Reposilite's `title`, `description`, `organizationWebsite`, and `organizationLogo` settings. They control the header and hero on every page; they do not change repository names, artifact URLs, or authentication.

- `SITE_TITLE` maps to Reposilite `title`. It appears in the header and browser title and must be non-empty, at most 100 UTF-8 bytes.
- `SITE_SUBTITLE` maps to `description`. It appears as the hero text and page description and may be empty to hide the hero replacement text; its maximum is 500 UTF-8 bytes.
- `SITE_LINK` maps to `organizationWebsite`. It supplies the organization link shown below the hero. An empty value hides the link; otherwise use an absolute URL with HTTPS in staging and production (HTTP is additionally accepted locally).
- `SITE_ICON` maps to `organizationLogo`. An empty value keeps the built-in monogram mark, while a safe relative path such as `icon.svg`, a root-relative path such as `/icon.svg`, or an absolute HTTP(S) URL displays an image. Staging and production require HTTPS for absolute URLs.
- `SITE_BRAND_COLOR` is the light-theme source color. Use one opaque six-digit HEX value such as `#2563eb`; three-digit, named, and alpha colors are rejected.
- `SITE_FOOTER` is the customizable footer string. It may be empty to hide the footer and is limited to 500 UTF-8 bytes.

`SITE_LINK` and `SITE_ICON` are limited to 2048 UTF-8 bytes and reject URLs containing embedded credentials. `SITE_ICON` also accepts relative and root-relative paths; such paths must not contain `..` segments. When these variables are absent, the application uses `maven-serverless`, the default Maven/Worker description, the Cloudflare Workers website, the built-in monogram mark, and “Private by default. Maven compatible by design.” Each deployment environment stores its own runtime vars, but `validate:deploy` requires staging and production site identity values to match; redeploy after changing them.

The Worker serves the normalized brand color and its derived palette at same-origin `/_site/theme.css`. It mixes colors in the perceptually uniform OKLab space, keeps success/info/warning/error hues semantic, and adjusts text, control borders, focus indicators, and status foregrounds to WCAG contrast thresholds. The source color remains available as `--brand-color`; derived light and dark roles include page, surface, text, border, accent, hover, soft, contrast, and focus colors. The stylesheet remains compatible with `style-src 'self'`. See [Material 3 color roles](https://m3.material.io/styles/color/roles), [WCAG contrast minimum](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html), [WCAG non-text contrast](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html), and [CSS Color 4](https://www.w3.org/TR/css-color-4/).

## Cross-origin reads (CORS)

`CORS_ALLOWED_ORIGINS` is an optional comma-separated allowlist of exact browser origins for public read-only endpoints. Leave it unset or empty (the template default) to keep CORS disabled and emit no CORS headers. Each entry must be an exact HTTP(S) origin without credentials, path, query, or fragment; plain `http://` is accepted only for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`), while every other origin requires HTTPS. Whitespace around entries is ignored, trailing slashes are normalized, duplicate entries are deduplicated, and empty entries, non-HTTP(S) schemes, credentials, or invalid origins are rejected with `INVALID_RUNTIME_CONFIG` naming `CORS_ALLOWED_ORIGINS` and the failing entry position without echoing the value. The value is limited to 32 entries and 4096 UTF-8 bytes.

CORS applies only to these read-only routes and methods:

- `GET` and `HEAD` on `/maven/:slug/<path>` (metadata, artifacts, checksums, and other Maven GETs)
- `GET` on `/api/v1/repositories`, `/api/v1/repositories/:id`, `/api/v1/repositories/:id/entries`, and `/api/v1/repositories/:id/files`
- `GET` and `HEAD` on `/healthz`

When a request `Origin` exactly matches an entry, the response echoes it as `Access-Control-Allow-Origin`, adds `Origin` to `Vary` (merged with any existing values), and exposes `Accept-Ranges`, `Content-Disposition`, `Content-Length`, `Content-Range`, `Content-Type`, `ETag`, `Last-Modified`, and `X-Request-ID` through `Access-Control-Expose-Headers`. Requests without an allowed `Origin` receive no CORS headers. `Access-Control-Allow-Credentials` is never sent, so cross-origin reads cannot use cookies or credentialed CORS mode.

`OPTIONS` preflights on those read paths do not require authentication. For an allowed `Origin` requesting `GET` or `HEAD`, the Worker returns `204` with `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Allow-Headers` covering `Authorization`, `Content-Type`, `If-Match`, `If-Modified-Since`, `If-None-Match`, `If-Range`, `If-Unmodified-Since`, `Range`, and `X-Request-ID`, and `Access-Control-Max-Age: 600`. Preflights for other methods or origins are rejected with `403` and no CORS headers.

Write and management methods (`PUT`, `POST`, `PATCH`, `DELETE`), `/api/v1/tokens`, `/api/v1/audit`, `/api/v1/session`, `/api/v1/bootstrap`, UI pages, and static assets never receive CORS headers, even when the request `Origin` is allowlisted. All existing security headers remain in force: `Cross-Origin-Resource-Policy: same-origin` continues to protect no-cors loads and does not block a browser `cors`-mode fetch when the origin is allowed; `Cache-Control: no-store`, `X-Content-Type-Options`, and deployed HSTS are unchanged.

Example for an instance whose website is served from `https://www.kycraft.cn`, its apex domain, and a local Vite development server:

```jsonc
"CORS_ALLOWED_ORIGINS": "https://www.kycraft.cn,https://kycraft.cn,http://localhost:5173"
```

## All runtime variables

Except enums, origins, and fixed values, numbers must be positive decimal integer strings, without zero, signs, fractions, whitespace, or leading zeroes. `APP_ORIGIN` cannot contain credentials, paths, queries, or fragments. Local origins require loopback HTTP; deployed origins require HTTPS. Replace deployment hostname placeholders.

| Variable | Template value | Upper bound or format | Meaning |
|---|---|---|---|
| `RUNTIME_CONFIG_VERSION` | `1` | `1` | Configuration schema version |
| `ENVIRONMENT` | `local / staging / production` | `same enum` | Runtime environment |
| `APP_ORIGIN` | `http://127.0.0.1:8787 (local)` | `origin only` | Exact browser origin; deployment requires HTTPS |
| `CORS_ALLOWED_ORIGINS` | absent/empty → disabled | `comma-separated exact origins; ≤32 entries and 4096 UTF-8 bytes` | Public read-only cross-origin reads; HTTPS required except loopback HTTP |
| `SITE_TITLE` | absent → `maven-serverless` | `1–100 UTF-8 bytes` | Header and browser title; Reposilite `title` |
| `SITE_SUBTITLE` | absent → default description | `≤ 500 UTF-8 bytes; may be empty` | Hero and page description; Reposilite `description` |
| `SITE_LINK` | absent → Cloudflare Workers URL | `≤ 2048 UTF-8 bytes; empty or HTTP(S)` | Organization website; Reposilite `organizationWebsite` |
| `SITE_ICON` | empty | `≤ 2048 UTF-8 bytes; empty, relative/root-relative path, or HTTP(S)` | Organization logo; Reposilite `organizationLogo` |
| `SITE_BRAND_COLOR` | `#2563eb` | exactly `#RRGGBB`, case-insensitive | Light-theme source color used to derive the light and dark palettes |
| `SITE_FOOTER` | `Private by default. Maven compatible by design.` | `≤ 500 UTF-8 bytes; may be empty` | Custom footer copy; empty hides the footer |
| `HSTS_MAX_AGE_SECONDS` | `31536000 (deployment)` | `exactly 31536000` | Required in staging/production; ignored locally |
| `MAX_ARTIFACT_BYTES` | `67108864` | `67108864` | 64 MiB per artifact |
| `MAX_METADATA_BYTES` | `1048576` | `1048576` | 1 MiB per exact metadata XML |
| `SESSION_TTL_SECONDS` | `28800` | `28800` | 8 hours, also capped by token expiry |
| `MAX_ACTIVE_SESSIONS_PER_TOKEN` | `5` | `20` | Concurrent unexpired sessions |
| `MAX_NEW_SESSIONS_PER_TOKEN_WINDOW` | `10` | `100` | Successful session creation count |
| `SESSION_CREATE_WINDOW_SECONDS` | `600` | `86400` | Session creation window duration |
| `MAX_REQUEST_BODIES_PER_ISOLATE` | `8` | `32` | Bounded body readers in one isolate |
| `MAX_METADATA_PREPROCESSING_PER_ISOLATE` | `2` | `8` | Metadata preprocessing in one isolate |
| `REQUEST_BODY_READ_DEADLINE_MS` | `15000` | `60000` | Bounded body read deadline in milliseconds |
| `UPLOAD_BYTES_PER_REPOSITORY_WINDOW` | `1073741824` | `1099511627776` | 1 GiB admitted bytes per repository/window |
| `UPLOAD_BYTES_PER_TOKEN_WINDOW` | `536870912` | `1099511627776` | 512 MiB admitted bytes per token/window |
| `UPLOAD_WRITES_PER_REPOSITORY_WINDOW` | `200` | `1000000 + GC formula` | Admitted stored-file writes per repository |
| `UPLOAD_WRITES_PER_TOKEN_WINDOW` | `200` | `1000000 + GC formula` | Admitted stored-file writes per token |
| `UPLOAD_BUDGET_WINDOW_SECONDS` | `3600` | `86400` | Upload budget fixed window duration |
| `GC_SCHEDULE_SECONDS` | `300` | `86400` | Declared cron interval for capacity validation |
| `GC_BATCH_LIMIT` | `40` | `49` | Maximum claimed GC objects per scheduled run |
| `GC_CONCURRENCY` | `4` | `4` | Concurrent GC storage operations |
| `GC_BACKLOG_LIMIT` | `1000` | `10000` | Outstanding upload/garbage admission threshold |
| `CLEANUP_BATCH_LIMIT` | `50` | `100` | Maximum rows per cleanup category/run |

## Upload budgets and request bodies

Repository and token budgets both apply; a token's budget is shared across repositories, including administrator uploads. Upload windows align to Unix time. Stored-file writes count at admission: failed requests and identical-byte retries can still consume writes. Checksum PUTs do not create stored files and do not use this stored-file write budget.

Known-length uploads reserve their declared length; unknown-length uploads reserve the request's maximum permitted size. Successful storage settles to actual bytes; failures or uncertain settlement may charge the declared length or maximum. Scheduled cleanup releases expired reservations. These limits are neither retained-storage quotas nor hard Cloudflare billing limits.

`MAX_REQUEST_BODIES_PER_ISOLATE` bounds bootstrap, login, management JSON, checksum, and other bounded readers in one isolate; it is not a deployment-wide concurrency cap. Metadata has a separate preprocessing admission limit. `REQUEST_BODY_READ_DEADLINE_MS` bounds those readers and metadata preprocessing, not the total duration of a regular streaming artifact upload.

## GC capacity constraint

Both `UPLOAD_WRITES_*` values must be no greater than:

```text
floor(floor(UPLOAD_BUDGET_WINDOW_SECONDS / GC_SCHEDULE_SECONDS) / 2)
  * GC_BATCH_LIMIT
```

The template gives `floor(floor(3600 / 300) / 2) * 40 = 240`, allowing the configured 200 writes. The division by two reserves rounds for storage cleanup and confirmation after quarantine. This validates configured capacity; it does not guarantee throughput. Storage errors, retries, and backlog reduce real capacity. `GC_SCHEDULE_SECONDS` does not create a cron trigger: keep it consistent with Wrangler triggers, whose template schedule is `*/5 * * * *`.

`GC_BACKLOG_LIMIT` checks outstanding uploads and garbage at D1 admission; scheduled runs also diagnose excessive due backlog. Closed admission returns `429 GC_BACKLOG_LIMIT_EXCEEDED`. Reduce publishing pressure and inspect cron, D1, and R2 before increasing the limit. `CLEANUP_BATCH_LIMIT` bounds each cleanup category for sessions, rate buckets, upload budgets, and reservations; it is not a total-row cap or an artifact retention policy.

## Fixed implementation limits

| Item | Current limit |
|---|---|
| Failed authentication | 20 failures per trusted source in a 10-minute window; shared by bootstrap, login, API, and Maven authentication failures |
| Authentication failure buckets | At most 10000; deployed source identification uses trusted `CF-Connecting-IP`, failing closed if unavailable |
| Login / bootstrap JSON | 2048 bytes each |
| Repository management JSON | 16384 bytes |
| Token creation JSON | 32768 bytes |
| Checksum PUT | 4096 bytes |
| Tokens | Service defaults to 90 days, admin to 365; explicit expiry 1–365 days; at most 32 grants |
| Logical paths | 1024 UTF-8 bytes total, 255 bytes per segment, at most 32 segments |
| XML | UTF-8, at most 64 levels; DOCTYPE and ENTITY declarations rejected |
| Upload operations and budget reservations | Default expiry 1 hour; source lease 5 minutes, renewed every 2 minutes |
| GC | Retired-object grace 24 hours; lease 15 minutes, quarantine 5 minutes; retry backoff starts at 1 minute, caps at 1 hour, maximum 8 attempts |
| Pagination | Repository, browse, and audit pages default to 50, maximum 100; cursors are opaque |
| Static asset build checks | Aggregate client JS gzip 60 KiB; CSS gzip 25 KiB |

Not all of these are exposed as environment variables; changing them requires corresponding code, migration, or validation updates. HTTP `429` signals rate/admission rejection, `408` (BODY_READ_TIMEOUT / BODY_TIMEOUT) a bounded body read deadline, and `413` a byte limit. Honor `Retry-After` where present.
