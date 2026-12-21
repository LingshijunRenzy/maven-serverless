# maven-serverless

[English](README.md) | [简体中文](README.zh-CN.md)

An MIT-licensed GitHub template for hosting your own Maven repository on Cloudflare Workers, R2, and D1.

Each instance publishes browsable API documentation at `/api-docs` and a machine-readable OpenAPI 3.1 specification at `/openapi.json`; the authoritative specification source is [docs/openapi.json](docs/openapi.json).

**[Use this template](https://github.com/LingshijunRenzy/maven-serverless/generate)** to create a repository under your account, then follow [getting started](docs/en/getting-started.md) or the [deployment guide](docs/en/deployment.md).

## Features

- Maven and Gradle artifact publishing and resolution, including metadata, signatures, and checksum sidecars.
- Public and private repositories with release, snapshot, and mixed version policies.
- A browser interface for browsing artifacts and managing repositories and tokens.
- Reposilite-inspired site branding with a configurable title, subtitle, organization link, and logo.
- Optional `CORS_ALLOWED_ORIGINS` allowlist for browser cross-origin reads of public Maven artifacts and read-only repository APIs; disabled by default.
- Service tokens scoped by repository, path prefix, and `read`, `deploy`, or `delete` capability.
- Workers for HTTP handling, R2 for artifact bytes, and D1 for repository metadata and access control.
- Separate local, staging, and production configurations, with opt-in GitHub Actions.

The default maximum artifact size is **64 MiB**; Maven metadata is limited to **1 MiB**. Upload and session budgets are also enforced. See [configuration](docs/en/configuration.md) for defaults and constraints; Cloudflare account limits and billing also apply.

## Run locally

Local running requires Node.js **26.13.0** and pnpm **10.32.1**; Wrangler is installed with the project dependencies. Java, Maven, and Gradle are needed for the full development toolchain and client integration tests; see [development](docs/en/development.md).

```bash
git clone https://github.com/YOUR_ACCOUNT/YOUR_REPOSITORY.git
cd YOUR_REPOSITORY
pnpm install --frozen-lockfile
pnpm local:prepare
pnpm local:seed
pnpm dev
# In another terminal after the Worker is ready:
pnpm local:artifacts
```

Open <http://127.0.0.1:8787> and click **Sign in** in the header. Use `tokens.admin.tokenId` and `tokens.admin.secret` from `.state/local-fixtures/credentials.json`. The fixtures include public, private, and disabled repositories and scoped service tokens. Run `local:artifacts` while the local Worker is running to add idempotent public and private Maven artifacts for frontend testing.

Local preparation uses `wrangler.local.jsonc`, stores data in `.state/dev`, and creates a local bootstrap secret in `.dev.vars`. Keep these files private; create new credentials for cloud deployments.

## Deploy your repository

The [deployment guide](docs/en/deployment.md) covers creating separate R2 buckets and D1 databases, configuring hosts and database IDs, applying migrations, setting `BOOTSTRAP_SECRET`, and initializing an administrator through `/setup`.

`pnpm template:configure` also accepts `--site-title`, `--site-subtitle`, `--site-link`, `--site-icon`, `--site-brand-color`, and `--site-footer`; see [configuration](docs/en/configuration.md#site-identity) for their limits and theme generation rules.

```bash
pnpm validate:deploy
```

This performs local configuration checks and Wrangler dry-runs. On the untouched template it substitutes temporary example values; success does **not** verify a Cloudflare account, provision resources, apply remote migrations, or publish a Worker.

CI is disabled by default. In your generated repository, set `ENABLE_CI=true` to enable automatic CI, or run CI manually. Deployment requires a manual workflow run, `ENABLE_DEPLOY=true`, the default branch, and credentials for the selected GitHub environment. See [GitHub Actions setup](docs/en/deployment.md#github-actions).

## Documentation

| Guide | Purpose |
| --- | --- |
| [Getting started](docs/en/getting-started.md) | Create your repository and try it locally |
| [Deployment](docs/en/deployment.md) | Provision, configure, and publish staging and production |
| [Template updates](docs/en/template-updates.md) | Receive reviewed code updates while preserving instance configuration |
| [Maven and Gradle](docs/en/maven.md) | Configure clients and publish artifacts |
| [Configuration](docs/en/configuration.md) | Runtime settings, limits, and environment bindings |
| [API](docs/en/api.md) | Authentication and HTTP endpoints |
| [Operations](docs/en/operations.md) | Maintenance, backups, recovery, and updates |
| [Development](docs/en/development.md) | Build and test the project |
| [Security](docs/en/security.md) | Credentials, access control, and deployment considerations |

See the [English documentation index](docs/en/README.md) or [中文文档](docs/zh-CN/README.md).

## Contributing and license

Read [CONTRIBUTING.md](CONTRIBUTING.md) to contribute and [SECURITY.md](SECURITY.md) to report vulnerabilities.

This project is licensed under the [MIT License](LICENSE). Dependency and reference acknowledgments are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
