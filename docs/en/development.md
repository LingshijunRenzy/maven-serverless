# Development and validation

[简体中文](../zh-CN/development.md) · [Contributing](../../CONTRIBUTING.md) · [Configuration](configuration.md)

Running the local service needs only the pinned Node.js and pnpm toolchain plus the project-installed Wrangler; Java, Maven, and Gradle are required for client validation, not service startup. Development runs the Worker locally with Wrangler, local D1, and local R2. The template does not create or deploy cloud resources. Local validation does not establish cloud availability, security, performance, or disaster-recovery guarantees.

## Toolchain

| Tool | Repository requirement | Used by |
|---|---|---|
| Node.js | `26.13.0`, matching `.node-version` and package engines | CLI, builds, tests; recovery uses `node:sqlite` |
| pnpm | **`10.32.1`**, matching packageManager and engines | All package commands |
| Wrangler | `4.170.0`, installed through the lockfile | Runtime preparation and local Worker |
| Java | JDK 21; full doctor expects the `21.0.13.0.3` version string | Full doctor and client fixtures |
| Maven | `3.10.0` | Doctor and real Maven client tests |
| Gradle | `9.8.2` | Doctor's global executable; client tests use pinned wrappers |
| Chromium | Installed through the pinned Playwright dependency | Browser and complete security validation |

Node 26 may not bundle Corepack. Do not assume `corepack` is present. Install pnpm directly if needed:

```sh
npm install --global pnpm@10.32.1
node --version
pnpm --version
pnpm install --frozen-lockfile
```

If you use Corepack, install/enable it explicitly through your toolchain manager and ensure it selects the packageManager version. Corepack is optional; do not replace the pinned pnpm version with latest.

`local:prepare` and `local:seed` run the runtime doctor scope: it checks Node against `.node-version` and engines, pnpm against 10.32.1 and packageManager/engines, and `pnpm exec wrangler --version` against the exact dependency pin. Both reject mismatched declarations or installed versions before preparing or seeding local data. `pnpm run doctor` retains the full Node/pnpm/Java/Maven/global Gradle check; use the explicit `run` form because bare `pnpm doctor` invokes pnpm's built-in command instead of this package script. A JDK with a different vendor/build string can fail the doctor's strict comparison even if it can compile the fixtures. Gradle wrappers do not satisfy the doctor's global Gradle check. Dependency, browser, Gradle distribution, and Maven plugin downloads require network access; Worker state itself remains local.

## Template configuration

```sh
pnpm template:configure --help
pnpm template:check
```

Generated repositories can check and apply source updates with `pnpm template:update --check` and `pnpm template:update --apply`. See [template updates](template-updates.md) for the PR workflow, preservation of instance configuration, and bootstrap instructions for older repositories.

`template:configure --help` shows its arguments. Actual configuration requires a name, two hostnames, and two real D1 UUIDs; the deployment guide supplies the full command. `template:check` checks bilingual public files, links, and template workflow guards. Neither provisions D1/R2 resources nor deploys a Worker. For account resources, environments, secrets, and promotion, use [Deployment](deployment.md). Keep cloud credentials and bootstrap secrets out of source control.

## Local environment

With Node.js 26.13.0, pnpm 10.32.1, and locked dependencies installed:

```sh
pnpm local:prepare
pnpm dev
```

`local:prepare` validates local configuration and runtime tool versions, creates or validates private `.dev.vars` bootstrap credentials, and applies D1 migrations. Open `/setup` to initialize this unseeded instance and save its administrator credentials.

For optional sample repositories and token credentials, run after `local:prepare` and before starting the server; the same Node/pnpm/Wrangler toolchain is sufficient:

```sh
pnpm local:seed
```

`local:seed` runs the runtime doctor; it creates or reuses private fixture credentials in `.state/local-fixtures/credentials.json` and seeds public, private, and disabled repositories plus separate admin/read/deploy/delete fixture tokens. Existing conflicting credentials are rejected rather than silently replaced. Run `local:prepare` before seeding a new database.

`pnpm dev` builds web assets and starts local Wrangler on `http://127.0.0.1:8787`, with persistence in `.state/dev` and scheduled-test support. It does not prepare or seed the database automatically. Keep `.dev.vars` and fixture credential files private and untracked. The repository index is at `/`; browse a repository at `/browse/<repository-slug>/`. Click **Sign in** in the header on any page to open the credential dialog; `/healthz` reports basic handler status. See [API](api.md) for bootstrap and credentials.

Local persistence is disposable development data. To start over, stop the server and move your local state to a private backup before recreating it. Do not delete `.state` indiscriminately: it may contain fixture secrets, caches, or recovery sets you still need.

## Commands

| Command | Purpose / requirement |
|---|---|
| `pnpm build:web` | Build client assets with Vite |
| `pnpm build` | Build client and Worker; Worker bundle is a Wrangler local-config dry run |
| `pnpm types:generate` | Generate Worker bindings from local config |
| `pnpm typecheck` | Build assets, generate bindings, and check Worker/scripts/web TypeScript |
| `pnpm lint` | Biome lint with warnings treated as errors |
| `pnpm format:check` | Biome formatting check |
| `pnpm test:unit` | Pure unit tests through Vitest |
| `pnpm test:workers` | Build assets and run local Workers/D1/R2 integration tests |
| `pnpm test:security:workers` | Selected transport, auth, session, publication, budget, and maintenance regressions |
| `pnpm test:security:browser` | Browser security regressions; requires Chromium |
| `pnpm test:security` | Workers/browser security validation plus dependency audit |
| `pnpm test:clients:maven` | Real Maven publication/resolution plus cross-client scenarios; requires JDK/Maven and Gradle wrapper downloads |
| `pnpm test:clients:gradle` | Real Gradle publication/resolution; uses pinned wrappers and JDK, including Maven interoperability |
| `pnpm test:clients` | Both client harnesses |
| `pnpm test:browser` | Isolated local Worker and Chromium browser validation |
| `pnpm test:recovery` | Isolated local D1+R2 backup/restore validation |
| `pnpm check:budgets` | Build and validate client gzip budgets, asset references, and exposed secret patterns |
| `pnpm validate:deploy` | Build assets and validate staging/production configuration with dry-run output; untouched templates use temporary example values, configured repositories use their configuration |
| `pnpm template:update --check` | Fetch template changes and report them without editing project files |
| `pnpm template:update --apply` | Apply a conflict-free update to a clean generated checkout; preserves instance configuration |
| `pnpm check` | Build, typecheck, lint, formatting, unit, and Workers tests |
| `pnpm test:all` | Build/static/unit/Workers/security/clients/recovery/browser/budget validation; does not include load tests |
| `pnpm test:load` | Local load/resource validation; longer and resource-intensive |
| `pnpm release:check:local` | Deployment-config validation, full test aggregation, and load validation; no cloud deployment |
| `pnpm manifest:update` | Update regression-manifest digests after changing tracked regression source files; inspect the resulting diff |
| `pnpm db:migrate:local` | Apply local D1 migrations using `.state/dev` |

`pnpm manifest:update` explicitly refreshes hashes after intentional changes to files tracked by the regression manifest. Inspect its diff and rerun the relevant checks; tests do not refresh hashes automatically or convert a failing check into a passing result.

CI wrappers such as `test:unit:gate`, `test:workers:gate`, and `test:security:gate` additionally validate structured results and exit status. Use the underlying test commands for focused iteration, and the required CI commands before merging.

## Browser tests

```sh
pnpm exec playwright install chromium
pnpm test:browser
pnpm test:security:browser
```

On Linux CI or a clean Linux machine, use `pnpm exec playwright install --with-deps chromium` where installing OS packages is authorized. The browser script creates a fresh local Worker, ephemeral loopback port, private bootstrap credentials, and report directory under `.state/browser-runs`. It supplies the required Playwright environment; invoke the package scripts rather than pointing the suite at an arbitrary deployment. The suites use one Chromium worker and no retries.

## Maven and Gradle fixtures

```sh
pnpm test:clients:maven
pnpm test:clients:gradle
```

Real client validation requires Java 21, Maven 3.10.0, and Gradle 9.8.2; these requirements are separate from the Node-only local preparation and seeding flow. Fixture projects are under `tests/fixtures/maven` and `tests/fixtures/gradle`; the harness supplies coordinates, repository URLs, credentials, build paths, and signing material. Running fixture wrappers directly without that environment is not the documented entry point. Harnesses use isolated state/caches under `.state/client-runs` or `.state/gradle-clients-*`, fresh credentials, and private reports. Gradle Wrapper distribution versions and checksums are pinned; preserve their integrity when updating fixtures. Do not commit generated signing material or credentials.

## Recovery and load

The recovery harness uses local resources under `.state/recovery-runs` and validates manifests, references, and missing/corrupt objects. It is not a remote restore utility. The load harness uses local isolated state under `.state/load-runs`, measures read latency and 8/32/64 MiB uploads with concurrency 1 and 4, and collects resource profiles. Its thresholds characterize that local run; they are not a production capacity promise. Complete these heavier checks when changes affect streaming, publication, resource admission, or recovery.

## GitHub Actions

Automatic `ci.yml` execution requires a generated repository (`is_template=false`) and repository variable `ENABLE_CI=true`; manual dispatch is also available. `validation.yml` runs integration validation by manual dispatch. `deploy.yml` requires a non-template repository, `ENABLE_DEPLOY=true`, the default branch, and the target environment's deployment secrets. Enabling a check does not itself provision cloud resources. Configure deployment controls through [Deployment](deployment.md), and do not place cloud credentials in validation jobs.

## Repository map

| Directory | Responsibility |
|---|---|
| `src/domain` | Logical paths, Maven layout, permissions, metadata, publication types |
| `src/application` | Authentication, sessions, upload/download/delete, repository/token management, budgets, GC |
| `src/adapters/d1`, `src/adapters/r2` | Database/catalog operations and object storage |
| `src/http`, `src/ui`, `web` | HTTP routes/middleware, server-rendered UI, browser assets |
| `migrations` | D1 schema evolution |
| `scripts` | Local setup, validation, and client/browser/recovery/load harnesses |
| `tests/unit`, `tests/workers`, `tests/browser`, `tests/fixtures` | Unit, Workers, browser, and real-client tests |

When changing behavior, update both language documents and add tests at the appropriate boundary. Preserve primary authentication/pointer reads, private R2, final publication guards, original metadata bytes, independent capabilities, and bounded resource work.
