# Deployment

[English](deployment.md) | [简体中文](../zh-CN/deployment.md) | [Documentation](README.md)

Deploy from your own repository created with **[Use this template](https://github.com/LingshijunRenzy/maven-serverless/generate)**. This guide uses `acme-maven` as the project name; replace it and the example hosts with your own values.

## Before you begin

- Complete [local setup](getting-started.md) and install the locked dependencies.
- Choose a Cloudflare account with Workers, R2, and D1 available; check its limits and billing.
- Prepare two distinct hostnames in a DNS zone active on Cloudflare, such as `maven-staging.example.com` and `maven.example.com`. Resolve conflicting DNS records before attaching Custom Domains.
- Prepare separate staging and production storage, databases, and secrets.
- Authenticate with `pnpm exec wrangler login`, or an account-scoped API token and `CLOUDFLARE_ACCOUNT_ID`. Grant permissions for Worker deployment, D1 migrations, resource creation, and Custom Domain management in the intended account and zone.

The resource, migration, secret, and publish commands below perform real cloud operations. `template:configure` and `validate:deploy` are local operations.

## 1. Create cloud resources

Create the buckets and databases in the selected account. `--update-config=false` leaves configuration to the template configuration command in the next step.

```bash
pnpm exec wrangler r2 bucket create acme-maven-staging-artifacts --update-config=false
pnpm exec wrangler r2 bucket create acme-maven-production-artifacts --update-config=false
pnpm exec wrangler d1 create acme-maven-staging-db --update-config=false
pnpm exec wrangler d1 create acme-maven-production-db --update-config=false
```

Record each database's returned `database_id` UUID. Keep R2 buckets private and serve artifacts through the Worker so repository permissions apply. If reusing existing resources, use their actual database IDs and ensure their names match the configuration.

## 2. Configure your template

Replace the two quoted UUID placeholders with the IDs returned by D1 creation:

Use a project name of 1–40 lowercase letters, digits, or hyphens, starting with a letter and ending with a letter or digit. Host arguments are bare DNS names, without `https://`, ports, or paths.

```bash
pnpm template:configure \
  --name acme-maven \
  --staging-host maven-staging.example.com \
  --staging-database-id '<staging-database-uuid>' \
  --production-host maven.example.com \
  --production-database-id '<production-database-uuid>' \
  --site-title 'Acme Maven' \
  --site-subtitle 'Artifacts for Acme platform teams' \
  --site-link 'https://www.acme.example/engineering' \
  --site-icon '/icon.svg' \
  --site-brand-color '#2563eb'
```

The optional `--site-*` options set `SITE_TITLE`, `SITE_SUBTITLE`, `SITE_LINK`, `SITE_ICON`, `SITE_BRAND_COLOR`, and `SITE_FOOTER` in both environments. If omitted, the command uses the project name as the title, `Public Maven repository hosted with Maven Serverless` as the subtitle, `https://<production-host>` as the link, no icon, `#2563eb` as the brand color, and `Private by default. Maven compatible by design.` as the footer. `--site-brand-color` requires one opaque `#RRGGBB` value. The footer is limited to 500 UTF-8 bytes and an empty value hides it. `--site-title` must be non-empty and at most 100 UTF-8 bytes; `--site-subtitle` is limited to 500 bytes. `--site-link` is limited to 2048 bytes and must be empty or an absolute HTTP(S) URL without embedded credentials. `--site-icon` is limited to 2048 bytes and must be empty, a safe relative or root-relative path, or an absolute HTTP(S) URL without embedded credentials. Empty strings for subtitle, link, or icon hide that element; no icon keeps the built-in monogram. For a same-origin icon, place it at `web/public/icon.svg` and pass either `icon.svg` or `/icon.svg`. See [configuration](configuration.md#site-identity) for the exact rendering, URL, and palette rules.

Optionally append `--account-id '<32-hex-character-account-id>'` to select an account in the configuration. Otherwise select it through Wrangler authentication or `CLOUDFLARE_ACCOUNT_ID`.

The command only updates local `wrangler.jsonc` and `package.json`'s `name`. It generates these names:

| Resource | Staging | Production |
| --- | --- | --- |
| Worker | `acme-maven-staging` | `acme-maven-production` |
| R2 bucket | `acme-maven-staging-artifacts` | `acme-maven-production-artifacts` |
| D1 database | `acme-maven-staging-db` | `acme-maven-production-db` |
| HTTPS origin | `https://maven-staging.example.com` | `https://maven.example.com` |

An already configured deployment is refused by default. Use `--force` only to intentionally replace existing local values; it does not rename or move cloud resources. Inspect `git diff -- package.json wrangler.jsonc` before committing. Account and database IDs are configuration identifiers; secrets belong outside Git.

Each environment must bind R2 as `R2_ARTIFACTS` and D1 as `DB`. Its Custom Domain must match `APP_ORIGIN`; `workers_dev` and preview URLs are disabled. Keep staging and production resource names and database IDs distinct.

## 3. Validate locally

```bash
pnpm validate:deploy
```

This checks both environments, runtime budgets, and bindings, builds web assets, and runs Wrangler `deploy --dry-run` locally. A configured run checks your repository's values. An untouched template run substitutes temporary example values without modifying the deployment configuration.

Passing either mode confirms local configuration and bundling checks only. It does not establish that database IDs exist in your account, credentials have sufficient permissions, DNS is ready, or the remote application works. Confirm those prerequisites before the following cloud operations.

Defaults include a 64 MiB artifact limit, 1 MiB metadata limit, an eight-hour session lifetime, and hourly upload budgets of 1 GiB per repository and 512 MiB per token. Scheduled cleanup runs every five minutes. See [configuration](configuration.md) before changing budgets; `src/env.ts` also validates their relationships.

## 4. Apply remote migrations

Use the database **name** and explicitly select the environment and remote database:

```bash
pnpm exec wrangler d1 migrations apply acme-maven-staging-db --env staging --remote
```

For the first production deployment, apply its migrations before publishing production:

```bash
pnpm exec wrangler d1 migrations apply acme-maven-production-db --env production --remote
```

Wrangler applies pending files from `migrations/`. For an existing instance, follow [operations](operations.md) for backups and migration compatibility before changing remote data.

## 5. Set bootstrap secrets

Generate a different high-entropy bootstrap secret for each environment and retain it in your password manager. The application accepts 32–512 UTF-8 bytes, rejects control characters, and requires at least 16 distinct byte values; use a random secret rather than a memorable phrase.

You can generate a secret locally with the following command, then save its output in your password manager; run it separately for each environment:

```bash
node --input-type=module -e 'import { randomBytes } from "node:crypto"; console.log(randomBytes(32).toString("base64url"))'
```

Set each secret interactively:

```bash
pnpm exec wrangler secret put BOOTSTRAP_SECRET --env staging
pnpm exec wrangler secret put BOOTSTRAP_SECRET --env production
```

Paste the corresponding secret at Wrangler's prompt. If the Worker does not yet exist, Wrangler may offer to create it; check the account and environment's Worker name before accepting. `wrangler secret put` immediately creates and deploys a Worker version, so the Worker may first appear at this step. The `wrangler deploy` command in step 6 then publishes the project's full code and configuration.

The configuration marks this secret as required. Set it before the first deployment. Do not put it in `wrangler.jsonc`, commit `.dev.vars`, reuse local fixture credentials, or pass it as a workflow input. The deployment workflow does not set it for you.

## 6. Publish and initialize staging

```bash
pnpm exec wrangler deploy --env staging
```

Once the Custom Domain and HTTPS are available, open `https://maven-staging.example.com/setup` and enter the staging bootstrap secret. The application issues a new administrator token and initializes the `releases`, `snapshots`, and `private` repositories. Save the token ID and the secret shown once, return to the repository site, and click **Sign in** in the header.

At `/admin/tokens`, issue service tokens for Maven or Gradle clients. Select the repository and path prefix, then select Read for consumers and Read plus Write for publishers resolving private artifacts. Write grants publishing and deletion; it does not imply Read. Use the API for narrower publish-only or delete-only grants. Keep administrator tokens for administration and client secrets outside committed build files. See [Maven and Gradle](maven.md).

Verify staging through its real HTTPS host: sign in, check repository visibility, publish and resolve a test artifact with scoped service tokens, and verify a client without a grant is denied access to private artifacts. Local dry-runs do not perform these checks.

## 7. Publish production

After checking staging, confirm production's migrations and bootstrap secret are in place, then publish:

```bash
pnpm exec wrangler deploy --env production
```

Initialize `https://maven.example.com/setup` with the production bootstrap secret. Save its newly issued administrator credentials and issue production service tokens. Repeat the HTTPS and client checks against production. Initialization is one-time per database; changing `BOOTSTRAP_SECRET` does not reset an initialized instance.

For later updates, use the validated revision, apply compatible migrations, and deploy the selected environment. See [operations](operations.md) for backups and recovery; rolling back Worker code does not roll back D1 changes or R2 contents.

## GitHub Actions

Workflows run in repositories created from this template; the upstream template repository is excluded.

### Enable CI

Under **Settings → Secrets and variables → Actions → Variables**, create the repository variable `ENABLE_CI` with value `true` to enable automatic CI on push and pull requests. Alternatively, launch **CI → Run workflow** manually with `workflow_dispatch` in your generated repository. CI performs local checks and tests; it does not provision or deploy cloud resources.

### Enable deployment

1. Commit the configured `wrangler.jsonc` and package name to your repository's default branch.
2. Create the repository variable `ENABLE_DEPLOY` with value `true`.
3. Under **Settings → Environments**, create `staging` and `production`; configure branch restrictions and required reviewers as appropriate.
4. In each GitHub environment, add secrets named `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, targeting the account that owns its resources.
5. Create R2 and D1 resources yourself and set each Worker's `BOOTSTRAP_SECRET` through Wrangler, as above.
6. Open **Actions**, select the deployment workflow from `deploy.yml`, choose **Run workflow**, select the default branch, and choose `staging` or `production` as the `environment` input.

Deployment is manual (`workflow_dispatch`) and requires `ENABLE_DEPLOY=true`, a generated repository, and the default branch. It uses the selected GitHub environment's secrets and protection rules. The workflow validates locally, applies remote D1 migrations, then deploys the Worker. It does not create buckets or databases, or accept bootstrap secrets as parameters.

After a first workflow deployment, complete `/setup` and the cloud checks for that environment. See [security](security.md) for credential handling and [operations](operations.md) for ongoing maintenance.

For later source updates, use the [template update workflow](template-updates.md). It opens a PR with merged code and preserved instance configuration; deployment remains a separate manual action after review.

## Official references

- [GitHub: creating a repository from a template](https://docs.github.com/en/repositories/creating-and-managing-repositories/creating-a-repository-from-a-template)
- [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/)
- [R2 bucket creation](https://developers.cloudflare.com/r2/buckets/create-buckets/)
- [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)
- [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
- [GitHub deployment environments](https://docs.github.com/en/actions/deployment/targeting-different-environments/managing-environments-for-deployment)
