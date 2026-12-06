# kuayue-maven: Cloudflare Deployment Command Guide

This guide uses `kuayue-maven` as the Worker and project name and deploys staging and production with GitHub Actions. Replace the example domains, GitHub owner, and D1 IDs with your own values. Enter hostnames without `https://`, ports, or paths.

## Values to prepare

| Item | Example | Description |
| --- | --- | --- |
| GitHub owner | `YOUR_GITHUB_OWNER` | Account or organization that owns the generated repository |
| Staging hostname | `maven-staging.example.com` | Hostname in a Cloudflare DNS zone |
| Production hostname | `maven.example.com` | A different hostname from staging |
| Cloudflare account | Your target account | Both resource sets must belong to the intended account |

The commands below create these resource names:

| Type | Staging | Production |
| --- | --- | --- |
| Worker | `kuayue-maven-staging` | `kuayue-maven-production` |
| R2 bucket | `kuayue-maven-staging-artifacts` | `kuayue-maven-production-artifacts` |
| D1 database | `kuayue-maven-staging-db` | `kuayue-maven-production-db` |

## 1. Generate a repository from the template and install dependencies

On GitHub, select **Use this template** and create an independent repository named `kuayue-maven`. Then clone it locally:

```bash
git clone https://github.com/YOUR_GITHUB_OWNER/kuayue-maven.git
cd kuayue-maven
node --version
pnpm --version
pnpm install --frozen-lockfile
```

The project requires Node.js `26.13.0` and pnpm `10.32.1`. The Wrangler commands below use the version pinned by the project lockfile.

## 2. Log in to Cloudflare and create resources

```bash
pnpm exec wrangler login
pnpm exec wrangler whoami
```

Confirm that Wrangler is logged in to the intended Cloudflare account, then create separate buckets and databases for the two environments:

```bash
pnpm exec wrangler r2 bucket create kuayue-maven-staging-artifacts --update-config=false
pnpm exec wrangler r2 bucket create kuayue-maven-production-artifacts --update-config=false
pnpm exec wrangler d1 create kuayue-maven-staging-db --update-config=false
pnpm exec wrangler d1 create kuayue-maven-production-db --update-config=false
```

Record the `database_id` returned for each D1 database. Staging and production must each use their own ID, bucket, and database. Both hostnames must belong to you, and their DNS zone must be active in the target Cloudflare account. You do not need to create A or CNAME records manually: with `custom_domain: true`, Cloudflare creates the required DNS records and issues certificates when the Worker is deployed. Remove any existing CNAME record for a target hostname before deployment.

Keep both R2 buckets private so artifact access goes through the Worker and repository permissions are enforced.

## 3. Generate the Wrangler deployment configuration

Replace the example hostnames and UUIDs below with your actual values:

The `--site-*` options require the generated repository to include the site branding feature. If an older template does not show these options in `pnpm template:configure --help`, first sync the branding implementation into that repository; adding Wrangler variables alone will not enable branding in an older Worker.

```bash
pnpm template:configure \
  --name kuayue-maven \
  --staging-host maven-staging.example.com \
  --staging-database-id '<STAGING_D1_DATABASE_UUID>' \
  --production-host maven.example.com \
  --production-database-id '<PRODUCTION_D1_DATABASE_UUID>' \
  --site-title 'Kuayue Maven' \
  --site-subtitle 'Kuayue artifact repository' \
  --site-link 'https://www.example.com' \
  --site-icon '/icon.svg' \
  --site-brand-color '#2563eb' \
  --site-footer 'Kuayue Maven artifact repository'
```

The `--site-*` options are optional; replace the example website with your organization’s website. For `/icon.svg`, place the image at `web/public/icon.svg` in the repository. The branding values, including the custom footer, are written to both `env.staging.vars` and `env.production.vars` in `wrangler.jsonc`, using `SITE_TITLE`, `SITE_SUBTITLE`, `SITE_LINK`, `SITE_ICON`, `SITE_BRAND_COLOR`, and `SITE_FOOTER`. To change them later, edit both `vars` blocks, commit and push the change, then manually run **Deploy instance** for each environment. The brand color must be an opaque six-digit `#RRGGBB` value; an empty footer hides it. See [site identity configuration](configuration.md#site-identity) for all constraints.

The command edits `wrangler.jsonc` and the project name in `package.json` locally; it does not create or change Cloudflare resources. Review the generated files and run the local dry run:

```bash
git diff -- package.json wrangler.jsonc
pnpm template:check
pnpm validate:deploy
```

Confirm that the Worker names, bucket names, database names and IDs, and hostnames match the resources you created. A successful `validate:deploy` only means the local configuration and Wrangler dry run passed.

## 4. Set separate bootstrap secrets

Generate a different high-entropy secret for each environment. Run this command twice and save each output in a password manager. Do not commit the secrets or paste them into workflow inputs:

```bash
node --input-type=module -e 'import { randomBytes } from "node:crypto"; console.log(randomBytes(32).toString("base64url"))'
```

Upload each secret to its corresponding Cloudflare Worker:

```bash
pnpm exec wrangler secret put BOOTSTRAP_SECRET --env staging
pnpm exec wrangler secret put BOOTSTRAP_SECRET --env production
```

Paste the matching secret when each command prompts for it. Cloudflare stores it as a Worker Secret; Wrangler does not write it to `wrangler.jsonc`. If the Worker does not exist yet, verify the account and environment-specific Worker name before accepting Wrangler's creation prompt. `wrangler secret put` immediately creates and deploys a Worker version, so the Worker may first appear at this step. The `wrangler deploy` command in step 6 then publishes the full application code and configuration.

## 5. Commit the configuration to GitHub

The deployment workflow checks out the repository from GitHub, so commit and push the configuration to the default branch:

```bash
git status --short
git add package.json wrangler.jsonc
git commit -m "Configure kuayue-maven deployment"
git push origin HEAD
```

Review the diff first and ensure it contains no secrets, `.dev.vars`, or local credential files. Hostnames, resource names, and D1 IDs belong in the committed deployment configuration; Cloudflare API credentials belong in GitHub Environment Secrets.

## 6. Configure GitHub Actions

In the generated GitHub repository:

1. Open **Settings → Secrets and variables → Actions → Variables** and add the repository variable `ENABLE_DEPLOY` with the value `true`.
2. Open **Settings → Environments** and create environments named `staging` and `production`. Configure branch rules and required reviewers as needed.
3. In each GitHub Environment's **Secrets**, add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Scope the token to the target account and zone, and grant the permissions needed for Worker deployment, remote D1 migrations, and Custom Domain management. You may use different credentials for the two environments.
4. Open **Actions**, select the **Deploy instance** workflow, click **Run workflow**, select the default branch, and set `environment` to `staging`.

The workflow checks the template and deployment configuration, runs `pnpm validate:deploy`, applies remote D1 migrations for the selected environment, and deploys the Worker. It does not create R2 or D1 resources and does not set `BOOTSTRAP_SECRET`. It can only be triggered manually from the default branch when `ENABLE_DEPLOY=true`.

## 7. Initialize and verify staging

After deployment succeeds and HTTPS is available, open:

```text
https://maven-staging.example.com/setup
```

Enter the staging `BOOTSTRAP_SECRET`. Save the administrator token ID and its secret, which is displayed only once, return to the repository site, then click **Sign in** in the header. Check the repositories in the admin interface and create a restricted service token at `/admin/tokens`: select Read for consumers and Read plus Write for publishers that read private artifacts. Write allows publishing and deletion; narrower independent grants remain available through the API.

Each D1 database can be initialized through `/setup` only once. Changing `BOOTSTRAP_SECRET` afterward does not reset the instance.

Using the staging hostname and service token, verify sign-in, public/private repository boundaries, artifact downloads, and a test publish. See the [Maven and Gradle client guide](maven.md) for client configuration and credential injection.

## 8. Deploy production

After staging verification passes, manually run **Deploy instance** again from the default branch and select `production`. The workflow applies migrations to the production D1 database and deploys the production Worker. Then open:

```text
https://maven.example.com/setup
```

Enter the production `BOOTSTRAP_SECRET`, save the newly issued administrator token, and create separate production service tokens. Finally, verify access and publishing through the production HTTPS hostname.

## Optional: enable continuous integration

To run CI automatically on pushes and pull requests, add the repository variable `ENABLE_CI=true`. CI is separate from deployment: it runs builds, type checks, lint, and tests but does not create or deploy Cloudflare resources. You can also run CI manually from the Actions page.

## Client repository URLs

Client repository URLs follow this pattern:

```text
https://maven.example.com/maven/releases
https://maven.example.com/maven/snapshots
https://maven.example.com/maven/private
```

For Basic authentication, use the service token ID as the username and its secret as the password. Store credentials in Maven `settings.xml`, private Gradle configuration, or CI Secrets; do not put them in public source, command-line arguments, or build logs.

See the [deployment guide](deployment.md), [configuration guide](configuration.md), [security guide](security.md), and [operations guide](operations.md) for resource limits, secret requirements, and ongoing maintenance.

Use [template updates](template-updates.md) to merge later source changes while preserving Kuayue's deployment configuration and logo.
