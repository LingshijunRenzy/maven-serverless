# Getting started

[English](getting-started.md) | [简体中文](../zh-CN/getting-started.md) | [Documentation](README.md)

This guide creates a local Maven repository with sample data. No Cloudflare account or cloud resources are needed for the local instance.

## Prerequisites

Install Git to clone the repository. Local running requires Node.js **26.13.0** and pnpm **10.32.1**, pinned in `package.json`. Preparation checks Node.js, pnpm, and the project's installed Wrangler.

Wrangler **4.170.0** is installed from the lockfile; invoke it through `pnpm exec wrangler`. The Workers compatibility date is **2026-12-01**.

The full `pnpm run doctor` check and client integration tests also require a JDK, Maven, and Gradle. See [development](development.md) for their required versions and the full test setup.

## Create your repository

1. Open **[Use this template](https://github.com/LingshijunRenzy/maven-serverless/generate)** and choose the owner, repository name, and visibility.
2. Clone the generated repository, replacing the account and repository names below.

```bash
git clone https://github.com/YOUR_ACCOUNT/YOUR_REPOSITORY.git
cd YOUR_REPOSITORY
pnpm install --frozen-lockfile
```

Keep `pnpm-lock.yaml` to install the project's pinned dependencies. Automatic CI is opt-in; creating the repository does not deploy anything.

## Prepare and start

Run from the repository root:

```bash
pnpm local:prepare
pnpm local:seed
pnpm dev
# In another terminal after the Worker is ready:
pnpm local:artifacts
```

`local:prepare` checks Node.js, pnpm, and Wrangler, generates or preserves `.dev.vars`, and applies local D1 migrations. `local:seed` checks the same runtime tools and creates sample repositories and token credentials, preserving existing valid credentials. After starting the Worker, `pnpm local:artifacts` adds idempotent public and private Maven artifacts for frontend testing. `dev` builds the web assets and starts the local Worker at <http://127.0.0.1:8787>.

| Local file | Purpose |
| --- | --- |
| `wrangler.local.jsonc` | Loopback origin and local R2/D1 bindings |
| `.dev.vars` | Local `BOOTSTRAP_SECRET` |
| `.state/dev` | Persisted local D1 and R2 data |
| `.state/local-fixtures/credentials.json` | Sample token IDs, secrets, and repository details |

The credential and state files are ignored by Git. Do not copy them into staging or production.

## Try the interface

Click **Sign in** in the header and use `tokens.admin.tokenId` as the token ID and `tokens.admin.secret` as the secret from `.state/local-fixtures/credentials.json`. Open `/admin/repositories` to manage repositories and `/admin/tokens` to issue or revoke tokens.

The sample repositories are `local-public`, `local-private`, and `local-disabled`. Sample service tokens are `readOnly`, `deployOnly`, and `deleteOnly`; each grants its named capability on the `com/acme` prefix of `local-private`. Capabilities are independent: a deploy grant does not grant read access.

The local Maven endpoints are:

```text
http://127.0.0.1:8787/maven/local-public/
http://127.0.0.1:8787/maven/local-private/
```

For Maven or Gradle HTTP Basic authentication, the username is the token ID and the password is the token secret. Follow [Maven and Gradle](maven.md) for client configuration. Use scoped service tokens for clients.

## Check the deployment template

```bash
pnpm validate:deploy
```

With the original `REPLACE_WITH_*` configuration, this runs checks against a temporary configuration with example hosts and database IDs. With a configured repository, it checks your configured values. Both modes run Wrangler dry-runs locally; neither contacts your account to verify resources or deploys the application.

To publish an instance, continue with [deployment](deployment.md). Cloud deployment needs your own R2 buckets, D1 databases, HTTPS hosts, bootstrap secrets, and newly issued tokens.

## Troubleshooting

- If preparation stops at the toolchain check, verify `node --version`, `pnpm --version`, and `pnpm exec wrangler --version` against the prerequisites above; install the pinned Node.js and pnpm versions and run `pnpm install --frozen-lockfile` for Wrangler.
- If `.dev.vars` has an invalid bootstrap secret, replace that local value with a newly generated random secret; preparation will not overwrite an invalid existing value.
- If port 8787 is busy, stop the process using it before restarting; the local origin and port are checked by preparation.
- If credentials conflict with existing data, keep the credential file and `.state/dev` together; consult [development](development.md) before resetting local data.
