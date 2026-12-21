# Contributing

[简体中文](CONTRIBUTING.zh-CN.md) · [Development guide](docs/en/development.md)

Contributions should improve the reusable template and keep the documented behavior reproducible. For vulnerabilities, use [SECURITY.md](SECURITY.md) rather than a public issue containing exploit details or credentials.

## Setup

Use Node.js 26.13.0 and pnpm 10.32.1. Install pnpm explicitly if Corepack is unavailable, then install locked dependencies:

```sh
npm install --global pnpm@10.32.1
pnpm install --frozen-lockfile
```

`pnpm local:prepare` and optional `pnpm local:seed` require only Node/pnpm and the project-installed Wrangler. The full `pnpm run doctor` and real client fixtures additionally require Java 21, Maven 3.10.0, and Gradle 9.8.2. The [development guide](docs/en/development.md) lists browser requirements and all preparation and validation commands. Keep cloud and package-repository credentials, `.dev.vars`, `.state`, signing keys, and rendered client settings out of commits and pull-request output.

## Propose a change

Open an issue for a substantial interface or behavior change before implementation. Include the concrete problem, expected behavior, and a minimal reproduction where possible. Small documentation corrections and focused fixes can be submitted directly as a pull request.

Keep the change focused. Update English and Simplified Chinese documentation together when behavior or setup changes. Preserve public URLs and API compatibility where possible; describe any migration or operational step explicitly. Database changes require a new migration and corresponding validation, rather than rewriting an already applied migration.

Security-sensitive changes must preserve private R2 access, primary D1 authentication and pointer reads, independent capabilities, session Origin/CSRF checks, final publication expiry/revocation guards, original metadata bytes, release immutability, and resource limits. Coordinate dependency versions, lockfiles, wrappers, and generated bindings when their source changes.

## Validate

For code changes, run the standard local checks:

```sh
pnpm check
```

Run affected security, real-client, browser, recovery, and load checks as listed in [Development](docs/en/development.md). Use the full configured validation when changing publication, storage, authentication, or resource handling. For documentation-only changes, check links, examples, and agreement with the current source; do not claim unexecuted tests passed.

## Pull requests

Explain the concrete problem and resulting behavior, the checks actually run, any checks not run and why, and relevant migration or operator actions. Include screenshots only for useful UI changes and remove private data. Keep generated state, credentials, local caches, and cloud identifiers out of the diff. CI is enabled explicitly in generated repositories; absence of an automated run is not evidence that validation passed.
