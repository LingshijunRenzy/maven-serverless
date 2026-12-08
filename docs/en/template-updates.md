# Updating from the template

[简体中文](../zh-CN/template-updates.md) · [Deployment](deployment.md) · [Operations](operations.md)

Generated repositories can receive source, dependency, documentation, and workflow updates from the Maven Serverless template. Updates compare the original template snapshot or the last recorded revision with the instance and the new template. The repositories do not need to share Git history.

## GitHub Actions

Open **Actions → Update from template → Run workflow** in the generated repository and select the default branch. The workflow creates an update branch and pull request, then runs CI for it. Review and merge the pull request before manually deploying staging. Verify staging before deploying production.

In **Settings → Actions → General → Workflow permissions**, allow GitHub Actions to create pull requests. Ordinary updates use the repository's `GITHUB_TOKEN` and do not need Cloudflare credentials or the bootstrap secret. Add the repository variable `ENABLE_TEMPLATE_UPDATES=true` to enable weekly checks; without it, only manual runs update the repository. The source template and repositories marked as templates are excluded.

For updates to `.github/workflows/`, set the repository secret `TEMPLATE_UPDATE_TOKEN`. Use a fine-grained personal access token limited to this repository, with **Contents**, **Pull requests**, **Actions**, and **Workflows** write permissions. A classic token needs the relevant repository and `workflow` scopes. See [GitHub's workflow-file permissions](https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents).

GitHub may suppress or require approval for CI events caused by `GITHUB_TOKEN`, so the updater dispatches CI when needed. When a custom update token and automatic CI are enabled, the pull-request event runs CI instead. The workflow does not automatically merge or deploy updates.

An open update PR for the same source revision is reused. The workflow never force-pushes over manual edits. If a closed update branch still exists, delete it before requesting that revision again or use the local process.

## Preservation and merge rules

| File or setting | Behavior |
| --- | --- |
| `package.json` name | Keeps the instance name while merging dependencies and scripts |
| Worker names and account ID | Keeps deployment identities |
| Custom Domains, `APP_ORIGIN`, development and preview URL settings | Keeps routing and exposure settings |
| R2 bucket names, D1 database names and IDs | Keeps resource identities and merges other binding configuration |
| `SITE_*` variables | Keeps the title, subtitle, organization link, logo path, brand color, and footer |
| Other runtime variables | Merges independent edits; simultaneous changes to the same setting require review |
| Files added by the instance, including logos | Keeps custom files; an exact older template copy can be advanced, while a conflicting custom file stops the update |
| Existing database migrations | Rejects upstream rewrites or deletions; new migrations can be added |

The updater does not create cloud resources, rotate secrets, apply remote migrations, or publish a Worker. Review dependency, limit, and migration changes before merging. Deployment remains separate.

After an update, `.template-sync.json` records the source repository, branch, and baseline revision. Commit it with the update. Configuration files are merged structurally: JSONC formatting and comments may change, while configured instance values are preserved.

## Local updates

Use a full Git checkout and run from the generated repository:

```sh
pnpm template:update --check
```

This fetches the source and writes `.state/template-update/report.json` and `.state/template-update/report.md` without changing project files. A dirty checkout can be checked safely.

Commit or stash existing work, then apply on a new branch:

```sh
git switch -c update/maven-template
pnpm template:update --apply
pnpm install --frozen-lockfile
pnpm template:check
pnpm check
pnpm validate:deploy
```

Review the diff, commit it with `.template-sync.json`, and open a PR. `--apply` requires a clean checkout and stops on any merge conflict. It does not commit or push.

## Older generated repositories

Repositories created before the updater was added need a one-time bootstrap. Clone the current template separately and run its updater against your generated repository:

```sh
git clone https://github.com/LingshijunRenzy/maven-serverless.git ../maven-serverless-template
node ../maven-serverless-template/scripts/update-template.mjs --root . --check
# After saving existing work and creating an update branch:
node ../maven-serverless-template/scripts/update-template.mjs --root . --apply
```

The first update matches the generated repository's initial file tree to a template commit. A fork can instead use its common Git ancestor. Later updates use `.template-sync.json`. If the initial snapshot cannot be identified, provide the full source commit used to create the repository:

```sh
node ../maven-serverless-template/scripts/update-template.mjs \
  --root . --check --baseline '<FULL_TEMPLATE_COMMIT_SHA>'
```

The baseline must belong to the selected template history. Do not guess a newer baseline: skipped source changes would be treated as local customizations.

## Conflict resolution

A conflict leaves all project files unchanged. The report lists paths and reasons, and the workflow publishes it in the run summary. Fetching source objects updates only an internal Git ref.

Inspect the template's changes to a reported file:

```sh
git diff '<BASELINE_COMMIT_SHA>' refs/template-sync/upstream -- path/to/file
git show refs/template-sync/upstream:path/to/file
```

Manually merge the needed changes into that file and commit the resolution. Rerun with `--keep-local` for each resolved file; the updater keeps those resolutions, applies the rest of the update, and records the new baseline:

```sh
pnpm template:update --check --keep-local path/to/file
pnpm template:update --apply --keep-local path/to/file
```

Use this option only for reviewed resolutions; it can also intentionally preserve an instance deletion. Any other conflict still stops the whole update. `--expected-revision '<FULL_TEMPLATE_COMMIT_SHA>'` rejects a source revision that changed after a check.

Select another source with `--repository OWNER/REPO --ref BRANCH`. Switching repositories requires an explicitly reviewed baseline. Retain `.template-sync.json` and the full Git history for subsequent updates.
