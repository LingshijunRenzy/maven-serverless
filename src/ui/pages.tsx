import { ClipboardCopy, CornerUpLeft, FileText, Folder, LibraryBig } from "lucide";
import type { VisibleFileInfo } from "../application/browse";
import type { RepositoryRecord } from "../application/repositories";
import { classifyMavenPath } from "../domain/maven-path";
import { canonicalPathToUrlPath, parentCanonicalPath } from "../domain/path";
import type { EntryPage } from "../domain/publication";
import type { CanonicalPath } from "../domain/types";
import type { SiteSettings } from "../env";
import { LucideIcon } from "./icons";
import { Page, SiteIdentity, WorkspaceNavigation } from "./layout";
import { UploadDialog } from "./upload-form";

export interface RepositoryDirectorySelection {
  readonly repository: RepositoryRecord;
  readonly prefix: CanonicalPath;
  readonly entries: EntryPage;
  readonly uploadRepositories: readonly RepositoryRecord[];
}

export interface RepositoryPageOptions {
  readonly repositories: readonly RepositoryRecord[];
  readonly nextCursor: string | null;
  readonly site: SiteSettings;
  readonly appOrigin: string;
  readonly selectedDirectory?: RepositoryDirectorySelection | null;
}

export function HomePage({
  repositories,
  nextCursor,
  site,
  appOrigin,
  selectedDirectory = null,
}: RepositoryPageOptions) {
  const primaryRepository = selectedDirectory?.repository ?? null;
  const dependency = selectedDirectory === null ? null : directoryDependency(selectedDirectory);
  return (
    <Page
      title={
        selectedDirectory === null
          ? "Repositories"
          : `${selectedDirectory.repository.displayName} · Browse`
      }
      site={site}
      showNavigation={false}
    >
      <SiteIdentity site={site} />
      <section class="tab-shell repository-tab-shell">
        <WorkspaceNavigation />
        <div class="tab-content" data-workspace-content tabindex={-1}>
          <div
            class={
              selectedDirectory === null ? "home-workspace repository-list-only" : "home-workspace"
            }
          >
            <section aria-labelledby="repository-heading" class="repository-browser">
              <h2 id="repository-heading" class="visually-hidden">
                Repositories
              </h2>
              {selectedDirectory === null ? (
                repositories.length === 0 ? (
                  <div class="empty-state compact" role="status">
                    <h3>No repositories are visible</h3>
                    <p>Ask an administrator for access, or create a repository after signing in.</p>
                  </div>
                ) : (
                  <ul class="repository-list">
                    {repositories.map((repository) => (
                      <li>
                        <a
                          class="repository-link"
                          href={`/browse/${repository.slug}/`}
                          data-content-navigation
                        >
                          <span class="repository-icon">
                            <LucideIcon icon={LibraryBig} />
                          </span>
                          <span class="repository-copy">
                            <strong>{repository.displayName}</strong>
                            <span class="muted">{repository.slug}</span>
                          </span>
                          <span class="badge">{repository.visibility}</span>
                          <span class="chevron" aria-hidden="true">
                            ›
                          </span>
                        </a>
                      </li>
                    ))}
                  </ul>
                )
              ) : (
                <RepositoryDirectory selection={selectedDirectory} />
              )}
            </section>
            {primaryRepository === null ? null : (
              <ImportCard
                repository={primaryRepository}
                appOrigin={appOrigin}
                dependency={dependency}
              />
            )}
          </div>
          {selectedDirectory === null && nextCursor !== null ? (
            <nav aria-label="Repository pages" class="pagination">
              <a
                class="button button-secondary"
                href={`/?cursor=${encodeURIComponent(nextCursor)}`}
                data-content-navigation
              >
                Next repositories
              </a>
            </nav>
          ) : null}
        </div>
      </section>
    </Page>
  );
}

function ImportCard({
  repository,
  appOrigin,
  dependency,
}: {
  readonly repository: RepositoryRecord | null;
  readonly appOrigin: string;
  readonly dependency: ImportCoordinate | null;
}) {
  return (
    <aside class="panel quickstart-panel" aria-labelledby="quickstart-heading">
      <h2 id="quickstart-heading">Import dependencies</h2>
      <p class="muted">
        {repository === null
          ? "Choose a repository, then replace the example coordinates with an artifact from the browser."
          : dependency === null
            ? `Use ${repository.displayName} from Maven or Gradle. Open a standard artifact to fill in its exact coordinate.`
            : `Use the selected ${dependency.groupId}:${dependency.artifactId}:${dependency.version} artifact from Maven or Gradle.`}
      </p>
      <div class="code-tabs" data-code-tabs>
        <div class="code-tab-list" role="tablist" aria-label="Build tool">
          <button
            class="code-tab"
            type="button"
            role="tab"
            id="maven-import-tab"
            aria-controls="maven-import-panel"
            aria-selected="true"
            data-code-tab="maven"
          >
            Maven
          </button>
          <button
            class="code-tab"
            type="button"
            role="tab"
            id="groovy-import-tab"
            aria-controls="groovy-import-panel"
            aria-selected="false"
            tabindex={-1}
            data-code-tab="groovy"
          >
            Gradle Groovy
          </button>
          <button
            class="code-tab"
            type="button"
            role="tab"
            id="kotlin-import-tab"
            aria-controls="kotlin-import-panel"
            aria-selected="false"
            tabindex={-1}
            data-code-tab="kotlin"
          >
            Gradle Kotlin
          </button>
        </div>
        <section
          id="maven-import-panel"
          role="tabpanel"
          aria-labelledby="maven-import-tab"
          data-code-panel="maven"
        >
          <CopyBlock
            id="maven-import-code"
            label="pom.xml"
            value={mavenImportSnippet(repository, appOrigin, dependency)}
          />
          {repository?.visibility === "private" ? (
            <CopyBlock
              id="maven-settings-code"
              label="settings.xml"
              value={mavenSettingsSnippet(repository)}
            />
          ) : null}
        </section>
        <section
          id="groovy-import-panel"
          role="tabpanel"
          aria-labelledby="groovy-import-tab"
          data-code-panel="groovy"
          hidden
        >
          <CopyBlock
            id="groovy-import-code"
            label="build.gradle"
            value={gradleGroovyImportSnippet(repository, appOrigin, dependency)}
          />
        </section>
        <section
          id="kotlin-import-panel"
          role="tabpanel"
          aria-labelledby="kotlin-import-tab"
          data-code-panel="kotlin"
          hidden
        >
          <CopyBlock
            id="kotlin-import-code"
            label="build.gradle.kts"
            value={gradleKotlinImportSnippet(repository, appOrigin, dependency)}
          />
        </section>
      </div>
      <p class="quickstart-note">
        {repository?.visibility === "private"
          ? "Credentials are included because this repository is private."
          : "No credentials are required because this repository is public."}
      </p>
    </aside>
  );
}

function RepositoryDirectory({ selection }: { readonly selection: RepositoryDirectorySelection }) {
  const { repository, prefix, entries, uploadRepositories } = selection;
  const parent = parentCanonicalPath(prefix);
  const currentHref = currentBrowsePath(repository.slug, prefix);
  const parentHref = prefix === "" ? "/" : currentBrowsePath(repository.slug, parent);
  const nextHref =
    entries.nextCursor === null
      ? null
      : `${currentBrowsePath(repository.slug, prefix)}?cursor=${encodeURIComponent(entries.nextCursor)}`;
  return (
    <section class="repository-directory" aria-labelledby="contents-heading">
      <div class="repository-directory-heading">
        <Breadcrumbs slug={repository.slug} path={prefix} />
      </div>
      <div class="directory-title">
        <h2 id="contents-heading">
          {prefix === "" ? repository.displayName : prefix.split("/").at(-1)}
        </h2>
        <span class="badge">{repository.visibility}</span>
      </div>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Type</th>
              <th scope="col">Last Changed</th>
              <th scope="col">Size</th>
            </tr>
          </thead>
          <tbody>
            <tr class="directory-navigation-row">
              <td>
                <a class="entry-link" href={currentHref} data-content-navigation>
                  <LucideIcon icon={Folder} className="entry-icon" />.
                </a>
              </td>
              <td class="muted">Directory</td>
              <td class="muted">—</td>
              <td class="numeric">—</td>
            </tr>
            <tr class="directory-navigation-row">
              <td>
                <a class="entry-link" href={parentHref} data-content-navigation>
                  <LucideIcon icon={CornerUpLeft} className="entry-icon" />
                  ..
                </a>
              </td>
              <td class="muted">Directory</td>
              <td class="muted">—</td>
              <td class="numeric">—</td>
            </tr>
            {entries.items.length === 0 ? (
              <tr>
                <td colspan={4} class="muted">
                  No visible entries
                </td>
              </tr>
            ) : (
              entries.items.map((entry) => (
                <tr>
                  <td>
                    <a
                      class="entry-link"
                      href={`/browse/${repository.slug}/${canonicalPathToUrlPath(entry.path)}${entry.kind === "directory" ? "/" : ""}`}
                      data-content-navigation={entry.kind === "directory" ? true : undefined}
                    >
                      <LucideIcon
                        icon={entry.kind === "directory" ? Folder : FileText}
                        className="entry-icon"
                      />
                      {entry.name}
                    </a>
                  </td>
                  <td>
                    <span class="muted">{entry.kind === "directory" ? "Directory" : "File"}</span>
                  </td>
                  <td>
                    <LocalTimestamp value={entry.updatedAt} />
                  </td>
                  <td class="numeric">{entry.kind === "file" ? formatSize(entry.size) : "—"}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {nextHref === null ? null : (
        <nav class="pagination" aria-label="Directory pages">
          <a class="button button-secondary" href={nextHref} data-content-navigation>
            Next entries
          </a>
        </nav>
      )}
      {uploadRepositories.length === 0 ? null : (
        <div class="repository-directory-footer">
          <button
            class="button button-info"
            type="button"
            data-upload-open
            data-upload-repository={repository.slug}
            aria-controls="upload-dialog"
          >
            Upload here
          </button>
        </div>
      )}
      {uploadRepositories.length === 0 ? null : (
        <UploadDialog
          repositories={uploadRepositories}
          fixedRepository={repository}
          pathPrefix={prefix}
        />
      )}
    </section>
  );
}

export interface Breadcrumb {
  readonly label: string;
  readonly href: string;
}

function breadcrumbs(slug: string, path: CanonicalPath): readonly Breadcrumb[] {
  const parts = path === "" ? [] : path.split("/");
  return [
    { label: "Repositories", href: "/" },
    { label: slug, href: `/browse/${slug}/` },
    ...parts.map((part, index) => {
      const prefix = parts.slice(0, index + 1).join("/") as CanonicalPath;
      return {
        label: part,
        href: `/browse/${slug}/${canonicalPathToUrlPath(prefix)}/`,
      };
    }),
  ];
}

function Breadcrumbs({
  slug,
  path,
  currentLabel,
}: {
  readonly slug: string;
  readonly path: CanonicalPath;
  readonly currentLabel?: string;
}) {
  const items = breadcrumbs(slug, path);
  return (
    <nav aria-label="Breadcrumb" class="breadcrumbs">
      <ol>
        {items.map((item, index) => (
          <li>
            {currentLabel === undefined && index === items.length - 1 ? (
              <span aria-current="page">{item.label}</span>
            ) : (
              <a href={item.href} data-content-navigation>
                {item.label}
              </a>
            )}
          </li>
        ))}
        {currentLabel === undefined ? null : (
          <li>
            <span aria-current="page">{currentLabel}</span>
          </li>
        )}
      </ol>
    </nav>
  );
}

function currentBrowsePath(slug: string, prefix: CanonicalPath): string {
  return prefix === "" ? `/browse/${slug}/` : `/browse/${slug}/${canonicalPathToUrlPath(prefix)}/`;
}

function formatSize(size: number): string {
  if (size < 1_024) {
    return `${size} B`;
  }
  const units = ["KiB", "MiB", "GiB"] as const;
  let value = size;
  let unitIndex = -1;
  do {
    value /= 1_024;
    unitIndex += 1;
  } while (value >= 1_024 && unitIndex < units.length - 1);
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unitIndex]}`;
}

function LocalTimestamp({ value }: { readonly value: number }) {
  if (!Number.isSafeInteger(value) || value < 0) {
    return <span>—</span>;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return <span>—</span>;
  }
  const iso = date.toISOString();
  return (
    <time datetime={iso} data-local-time={value}>
      {iso}
    </time>
  );
}

export interface FilePageOptions {
  readonly repository: RepositoryRecord;
  readonly file: VisibleFileInfo;
  readonly appOrigin: string;
  readonly canDelete: boolean;
  readonly site: SiteSettings;
}

function repositoryId(repository: RepositoryRecord): string {
  return `maven-serverless-${repository.slug}`;
}

function mavenRepositorySnippet(repository: RepositoryRecord, appOrigin: string): string {
  const id = repositoryId(repository);
  const url = `${appOrigin}/maven/${repository.slug}`;
  return [
    `<repositories>`,
    `  <repository>`,
    `    <id>${id}</id>`,
    `    <url>${url}</url>`,
    `  </repository>`,
    `</repositories>`,
  ].join("\n");
}

function mavenImportSnippet(
  repository: RepositoryRecord | null,
  appOrigin: string,
  dependency: ImportCoordinate | null,
): string {
  const repositoryConfiguration =
    repository === null
      ? [
          `<repositories>`,
          `  <repository>`,
          `    <id>maven-serverless</id>`,
          `    <url>${appOrigin}/maven/REPOSITORY</url>`,
          `  </repository>`,
          `</repositories>`,
        ].join("\n")
      : mavenRepositorySnippet(repository, appOrigin);
  if (dependency === null) {
    return repositoryConfiguration;
  }
  return [
    repositoryConfiguration,
    ``,
    `<dependencies>`,
    `  <dependency>`,
    `    <groupId>${xmlText(dependency.groupId)}</groupId>`,
    `    <artifactId>${xmlText(dependency.artifactId)}</artifactId>`,
    `    <version>${xmlText(dependency.version)}</version>`,
    `  </dependency>`,
    `</dependencies>`,
  ].join("\n");
}

function mavenCredentialsSnippet(repository: RepositoryRecord): string {
  return [
    `<server>`,
    `  <id>${repositoryId(repository)}</id>`,
    `  <username>\${env.MAVEN_REPO_TOKEN_ID}</username>`,
    `  <password>\${env.MAVEN_REPO_SECRET}</password>`,
    `</server>`,
  ].join("\n");
}

function mavenSettingsSnippet(repository: RepositoryRecord): string {
  return [
    `<settings>`,
    `  <servers>`,
    ...mavenCredentialsSnippet(repository)
      .split("\n")
      .map((line) => `    ${line}`),
    `  </servers>`,
    `</settings>`,
  ].join("\n");
}

function gradleRepositorySnippet(repository: RepositoryRecord, appOrigin: string): string {
  const url = `${appOrigin}/maven/${repository.slug}`;
  const lines: string[] = [];
  if (repository.visibility === "private") {
    lines.push(`import org.gradle.authentication.http.BasicAuthentication`, ``);
  }
  lines.push(
    `repositories {`,
    `  maven {`,
    `    name = "mavenServerless"`,
    `    url = uri("${url}")`,
    ...(repository.visibility === "private"
      ? [
          `    credentials {`,
          `      username = providers.environmentVariable("MAVEN_REPO_TOKEN_ID").get()`,
          `      password = providers.environmentVariable("MAVEN_REPO_SECRET").get()`,
          `    }`,
          `    authentication { create<BasicAuthentication>("basic") }`,
        ]
      : []),
    `  }`,
    `}`,
  );
  return lines.join("\n");
}

function gradleGroovyRepositorySnippet(
  repository: RepositoryRecord | null,
  appOrigin: string,
): string {
  const url =
    repository === null ? `${appOrigin}/maven/REPOSITORY` : `${appOrigin}/maven/${repository.slug}`;
  const lines: string[] = [];
  if (repository?.visibility === "private") {
    lines.push(`import org.gradle.authentication.http.BasicAuthentication`, ``);
  }
  lines.push(
    `repositories {`,
    `  maven {`,
    `    name = 'mavenServerless'`,
    `    url = uri('${url}')`,
    ...(repository?.visibility === "private"
      ? [
          `    credentials {`,
          `      username = providers.environmentVariable('MAVEN_REPO_TOKEN_ID').get()`,
          `      password = providers.environmentVariable('MAVEN_REPO_SECRET').get()`,
          `    }`,
          `    authentication { basic(BasicAuthentication) }`,
        ]
      : []),
    `  }`,
    `}`,
  );
  return lines.join("\n");
}

function gradleGroovyImportSnippet(
  repository: RepositoryRecord | null,
  appOrigin: string,
  dependency: ImportCoordinate | null,
): string {
  const repositoryConfiguration = gradleGroovyRepositorySnippet(repository, appOrigin);
  if (dependency === null) {
    return repositoryConfiguration;
  }
  return [
    repositoryConfiguration,
    ``,
    `dependencies {`,
    `  implementation '${dependency.groupId}:${dependency.artifactId}:${dependency.version}'`,
    `}`,
  ].join("\n");
}

function gradleKotlinImportSnippet(
  repository: RepositoryRecord | null,
  appOrigin: string,
  dependency: ImportCoordinate | null,
): string {
  const repositoryConfiguration =
    repository === null
      ? [
          `repositories {`,
          `  maven {`,
          `    url = uri("${appOrigin}/maven/REPOSITORY")`,
          `  }`,
          `}`,
        ].join("\n")
      : gradleRepositorySnippet(repository, appOrigin);
  if (dependency === null) {
    return repositoryConfiguration;
  }
  return [
    repositoryConfiguration,
    ``,
    `dependencies {`,
    `  implementation("${dependency.groupId}:${dependency.artifactId}:${dependency.version}")`,
    `}`,
  ].join("\n");
}

interface ImportCoordinate {
  readonly groupId: string;
  readonly artifactId: string;
  readonly version: string;
}

function directoryDependency(selection: RepositoryDirectorySelection): ImportCoordinate | null {
  for (const entry of selection.entries.items) {
    if (entry.kind !== "file") {
      continue;
    }
    const classification = classifyMavenPath(entry.path);
    if (
      classification.kind !== "artifact" ||
      classification.coordinates === null ||
      classification.signature
    ) {
      continue;
    }
    const { artifactId, baseVersion, groupId } = classification.coordinates;
    if (entry.name === `${artifactId}-${baseVersion}.jar`) {
      return { groupId, artifactId, version: baseVersion };
    }
  }
  return null;
}

function xmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function fileImportCoordinate(file: VisibleFileInfo): ImportCoordinate | null {
  const classification = classifyMavenPath(file.path);
  if (
    classification.kind !== "artifact" ||
    classification.coordinates === null ||
    classification.signature
  ) {
    return null;
  }
  const { artifactId, baseVersion, groupId } = classification.coordinates;
  const expectedPrefix = `${artifactId}-${baseVersion}.`;
  if (!file.name.startsWith(expectedPrefix)) {
    return null;
  }
  const type = file.name.slice(expectedPrefix.length);
  if (type.length === 0 || type.includes("/")) {
    return null;
  }
  if (type === "module") {
    return null;
  }
  return { groupId, artifactId, version: baseVersion };
}

function CopyBlock({
  id,
  label,
  value,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}) {
  return (
    <section class="snippet-block" aria-labelledby={`${id}-label`}>
      <h3 id={`${id}-label`} class="snippet-label">
        {label}
      </h3>
      <div class="code-frame">
        <button
          class="icon-button copy-button"
          type="button"
          data-copy
          data-copy-target={id}
          aria-label={`Copy ${label}`}
          title={`Copy ${label}`}
        >
          <LucideIcon icon={ClipboardCopy} />
        </button>
        <pre>
          <code id={id}>{value}</code>
        </pre>
      </div>
      <p class="copy-status" data-copy-status aria-live="polite"></p>
    </section>
  );
}

export function FilePage({ repository, file, appOrigin, canDelete, site }: FilePageOptions) {
  const parent = parentCanonicalPath(file.path);
  const downloadUrl = `/maven/${repository.slug}/${canonicalPathToUrlPath(file.path)}`;
  const dependency = fileImportCoordinate(file);
  return (
    <Page title={`${file.name} · ${repository.displayName}`} site={site} showNavigation={false}>
      <SiteIdentity site={site} />
      <section class="tab-shell repository-tab-shell">
        <WorkspaceNavigation />
        <div class="tab-content" data-workspace-content tabindex={-1}>
          <div class="home-workspace file-workspace">
            <section class="repository-directory details-panel" aria-labelledby="details-heading">
              <Breadcrumbs slug={repository.slug} path={parent} currentLabel={file.name} />
              <div class="detail-card-heading">
                <h1 id="details-heading" class="file-title">
                  {file.name}
                </h1>
              </div>
              <dl class="detail-list">
                <div>
                  <dt>Repository</dt>
                  <dd>{repository.slug}</dd>
                </div>
                <div>
                  <dt>Size</dt>
                  <dd>{formatSize(file.size)}</dd>
                </div>
                <div>
                  <dt>SHA-256</dt>
                  <dd class="digest">{file.digests.sha256}</dd>
                </div>
                <div>
                  <dt>SHA-1</dt>
                  <dd class="digest">{file.digests.sha1}</dd>
                </div>
              </dl>
              <div class="file-actions">
                <a class="button button-info download-button" href={downloadUrl}>
                  Download file
                </a>
                {canDelete ? (
                  <>
                    <button
                      class="button button-error"
                      type="button"
                      data-delete-file
                      aria-haspopup="dialog"
                      aria-controls="file-delete-dialog"
                    >
                      Delete file
                    </button>
                    <dialog
                      id="file-delete-dialog"
                      class="panel delete-dialog"
                      data-delete-dialog
                      data-delete-repository-id={repository.id}
                      aria-labelledby="file-delete-heading"
                      aria-describedby="file-delete-description"
                    >
                      <div class="panel-heading">
                        <h2 id="file-delete-heading">Delete this file?</h2>
                      </div>
                      <p id="file-delete-description">
                        This removes only the exact file shown below. It does not delete its version
                        directory, metadata, POM, sources, signatures, or other attachments.
                        Checksum sidecars for this file disappear with it, and any metadata that
                        references the file is left unchanged.
                      </p>
                      <dl class="detail-list">
                        <div>
                          <dt>Repository path</dt>
                          <dd>
                            <code data-delete-path>{file.path}</code>
                          </dd>
                        </div>
                        <div>
                          <dt>Current ETag</dt>
                          <dd>
                            <code data-delete-etag>{file.etag}</code>
                          </dd>
                        </div>
                      </dl>
                      <div class="dialog-actions">
                        <button
                          class="button button-secondary"
                          type="button"
                          data-cancel-file-delete
                          autofocus
                        >
                          Cancel
                        </button>
                        <button class="button button-error" type="button" data-confirm-file-delete>
                          Confirm delete
                        </button>
                      </div>
                      <p data-delete-status role="status" aria-live="polite" aria-atomic="true"></p>
                    </dialog>
                  </>
                ) : null}
              </div>
              {dependency === null ? (
                <p class="note" role="note">
                  The dependency coordinate could not be inferred safely for this file. Use the
                  exact path shown in the breadcrumb.
                </p>
              ) : null}
            </section>
            <ImportCard repository={repository} appOrigin={appOrigin} dependency={dependency} />
          </div>
        </div>
      </section>
    </Page>
  );
}

export function LoginPage({ site }: { readonly site: SiteSettings }) {
  return (
    <Page title="Sign in" site={site}>
      <section class="form-card">
        <p class="eyebrow">Browser access</p>
        <h1>Sign in</h1>
        <p class="lede">Use a repository token issued by an administrator.</p>
        <form method="post" action="/api/v1/session" data-login-form>
          <label for="token-id">Token ID</label>
          <input id="token-id" name="tokenId" autocomplete="username" required />
          <label for="token-secret">Token secret</label>
          <input id="token-secret" name="secret" type="password" autocomplete="off" required />
          <button class="button button-primary" type="submit">
            Sign in
          </button>
          <p data-form-status aria-live="polite"></p>
        </form>
      </section>
    </Page>
  );
}

export function SetupPage({ site }: { readonly site: SiteSettings }) {
  return (
    <Page title="Initial setup" site={site}>
      <section class="form-card">
        <p class="eyebrow">One-time initialization</p>
        <h1>Set up this service</h1>
        <p class="lede">
          Enter the bootstrap secret configured by the operator. It is never embedded in this page.
        </p>
        <form method="post" action="/api/v1/bootstrap" data-setup-form>
          <label for="bootstrap-secret">Bootstrap secret</label>
          <input id="bootstrap-secret" name="secret" type="password" autocomplete="off" required />
          <button class="button button-primary" type="submit">
            Initialize service
          </button>
          <p data-form-status aria-live="polite"></p>
        </form>
      </section>
    </Page>
  );
}

export function ErrorPage({
  title,
  message,
  status,
  site,
}: {
  readonly title: string;
  readonly message: string;
  readonly status: number;
  readonly site: SiteSettings;
}) {
  return (
    <Page title={`${status} · ${title}`} site={site}>
      <section class="error-state" role="alert">
        <p class="eyebrow">Request could not be completed</p>
        <h1>{title}</h1>
        <p>{message}</p>
        <a class="button button-secondary" href="/">
          Back to repositories
        </a>
      </section>
    </Page>
  );
}
