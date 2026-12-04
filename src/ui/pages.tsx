import { FileText, Folder, LibraryBig } from "lucide";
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
  const primaryRepository = selectedDirectory?.repository ?? repositories.at(0) ?? null;
  const dependency = selectedDirectory === null ? null : directoryDependency(selectedDirectory);
  const mavenImport = mavenImportSnippet(primaryRepository, appOrigin, dependency);
  const gradleImport = gradleImportSnippet(primaryRepository, appOrigin, dependency);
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
          <div class="home-workspace">
            <section aria-labelledby="repository-heading" class="repository-browser">
              <h2 id="repository-heading" class="visually-hidden">
                Repositories
              </h2>
              {selectedDirectory === null ? (
                <>
                  {repositories.length === 0 ? (
                    <div class="empty-state compact" role="status">
                      <h3>No repositories are visible</h3>
                      <p>
                        Ask an administrator for access, or create a repository after signing in.
                      </p>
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
                  )}
                  <p class="repository-hint">
                    Select a repository to browse its artifact tree without leaving this page.
                  </p>
                </>
              ) : (
                <RepositoryDirectory selection={selectedDirectory} />
              )}
            </section>
            <aside class="panel quickstart-panel" aria-labelledby="quickstart-heading">
              <h2 id="quickstart-heading">Import dependencies</h2>
              <p class="muted">
                {primaryRepository === null
                  ? "Choose a repository, then replace the example coordinates with an artifact from the browser."
                  : `Use ${primaryRepository.displayName} from Maven or Gradle, then replace the example coordinate with an artifact from the browser.`}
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
                    id="gradle-import-tab"
                    aria-controls="gradle-import-panel"
                    aria-selected="false"
                    tabindex={-1}
                    data-code-tab="gradle"
                  >
                    Gradle
                  </button>
                </div>
                <section
                  id="maven-import-panel"
                  role="tabpanel"
                  aria-labelledby="maven-import-tab"
                  data-code-panel="maven"
                >
                  <CopyBlock
                    id="home-maven-import"
                    label="settings.xml + dependency"
                    value={mavenImport}
                  />
                </section>
                <section
                  id="gradle-import-panel"
                  role="tabpanel"
                  aria-labelledby="gradle-import-tab"
                  data-code-panel="gradle"
                  hidden
                >
                  <CopyBlock
                    id="home-gradle-import"
                    label="build.gradle.kts"
                    value={gradleImport}
                  />
                </section>
              </div>
              <p class="quickstart-note">
                Private repositories use your scoped token ID and secret. Open a JAR or POM to copy
                the matching <code>&lt;dependency&gt;</code> block.
              </p>
            </aside>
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

function RepositoryDirectory({ selection }: { readonly selection: RepositoryDirectorySelection }) {
  const { repository, prefix, entries, uploadRepositories } = selection;
  const parent = parentCanonicalPath(prefix);
  const parentHref = `/browse/${repository.slug}/${canonicalPathToUrlPath(parent)}`;
  const nextHref =
    entries.nextCursor === null
      ? null
      : `${currentBrowsePath(repository.slug, prefix)}?cursor=${encodeURIComponent(entries.nextCursor)}`;
  return (
    <section class="repository-directory" aria-labelledby="contents-heading">
      <div class="repository-directory-heading">
        <Breadcrumbs slug={repository.slug} path={prefix} />
        <div class="panel-actions">
          {prefix === "" ? null : (
            <a class="text-link" href={parentHref} data-content-navigation>
              Up one level
            </a>
          )}
          {uploadRepositories.length === 0 ? null : (
            <button
              class="button button-primary"
              type="button"
              data-upload-open
              data-upload-repository={repository.slug}
              aria-controls="upload-dialog"
            >
              Upload here
            </button>
          )}
        </div>
      </div>
      <div class="directory-title">
        <h2 id="contents-heading">
          {prefix === "" ? repository.displayName : prefix.split("/").at(-1)}
        </h2>
        <span class="badge">{repository.visibility}</span>
      </div>
      {entries.items.length === 0 ? (
        <div class="empty-state compact" role="status">
          <h3>No visible entries</h3>
          <p>This directory is empty or has no entries available to your identity.</p>
        </div>
      ) : (
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Type</th>
                <th scope="col">Size</th>
              </tr>
            </thead>
            <tbody>
              {entries.items.map((entry) => (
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
                  <td class="numeric">{entry.kind === "file" ? formatSize(entry.size) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {nextHref === null ? null : (
        <nav class="pagination" aria-label="Directory pages">
          <a class="button button-secondary" href={nextHref} data-content-navigation>
            Next entries
          </a>
        </nav>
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

function Breadcrumbs({ slug, path }: { readonly slug: string; readonly path: CanonicalPath }) {
  const items = breadcrumbs(slug, path);
  return (
    <nav aria-label="Breadcrumb" class="breadcrumbs">
      <ol>
        {items.map((item, index) => (
          <li>
            {index === items.length - 1 ? (
              <span aria-current="page">{item.label}</span>
            ) : (
              <a href={item.href} data-content-navigation>
                {item.label}
              </a>
            )}
          </li>
        ))}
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
  return [
    repositoryConfiguration,
    ``,
    `<dependencies>`,
    `  <dependency>`,
    `    <groupId>${xmlText(dependency?.groupId ?? "com.example")}</groupId>`,
    `    <artifactId>${xmlText(dependency?.artifactId ?? "demo")}</artifactId>`,
    `    <version>${xmlText(dependency?.version ?? "1.0.0")}</version>`,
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

function gradleImportSnippet(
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
  return [
    repositoryConfiguration,
    ``,
    `dependencies {`,
    `  implementation("${dependency?.groupId ?? "com.example"}:${dependency?.artifactId ?? "demo"}:${dependency?.version ?? "1.0.0"}")`,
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

function dependencySnippet(file: VisibleFileInfo): string | null {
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
  return [
    `<dependency>`,
    `  <groupId>${xmlText(groupId)}</groupId>`,
    `  <artifactId>${xmlText(artifactId)}</artifactId>`,
    `  <version>${xmlText(baseVersion)}</version>`,
    `  <type>${xmlText(type)}</type>`,
    `</dependency>`,
  ].join("\n");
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
      <div class="snippet-heading">
        <h3 id={`${id}-label`}>{label}</h3>
        <button class="button button-secondary" type="button" data-copy data-copy-target={id}>
          Copy
        </button>
      </div>
      <pre>
        <code id={id}>{value}</code>
      </pre>
      <p class="copy-status" data-copy-status aria-live="polite"></p>
    </section>
  );
}

export function FilePage({ repository, file, appOrigin, canDelete, site }: FilePageOptions) {
  const parent = parentCanonicalPath(file.path);
  const downloadUrl = `/maven/${repository.slug}/${canonicalPathToUrlPath(file.path)}`;
  const dependency = dependencySnippet(file);
  return (
    <Page
      title={`${file.name} · ${repository.displayName}`}
      site={site}
      currentSection="repositories"
    >
      <Breadcrumbs slug={repository.slug} path={parent} />
      <section class="page-intro">
        <p class="eyebrow">{repository.displayName} · File</p>
        <h1 class="file-title">{file.name}</h1>
        <p class="lede path-display">{file.path}</p>
      </section>
      <section class="panel details-panel" aria-labelledby="details-heading">
        <div class="panel-heading">
          <h2 id="details-heading">File details</h2>
        </div>
        <dl class="detail-grid">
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
        <a class="button button-primary download-button" href={downloadUrl}>
          Download file
        </a>
        {canDelete ? (
          <div class="file-actions">
            <button
              class="button button-danger"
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
                directory, metadata, POM, sources, signatures, or other attachments. Checksum
                sidecars for this file disappear with it, and any metadata that references the file
                is left unchanged.
              </p>
              <dl class="detail-grid">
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
                <button class="button button-danger" type="button" data-confirm-file-delete>
                  Confirm delete
                </button>
              </div>
              <p data-delete-status role="status" aria-live="polite" aria-atomic="true"></p>
            </dialog>
          </div>
        ) : null}
      </section>
      <section class="panel snippets-panel" aria-labelledby="snippets-heading">
        <div class="panel-heading">
          <h2 id="snippets-heading">Use this repository</h2>
        </div>
        <CopyBlock
          id="maven-repository"
          label="Maven POM repository block"
          value={mavenRepositorySnippet(repository, appOrigin)}
        />
        {repository.visibility === "private" ? (
          <CopyBlock
            id="maven-credentials"
            label="Maven settings.xml server entry"
            value={mavenCredentialsSnippet(repository)}
          />
        ) : null}
        <CopyBlock
          id="gradle-repository"
          label="Gradle Kotlin DSL repository block"
          value={gradleRepositorySnippet(repository, appOrigin)}
        />
        {dependency === null ? (
          <div class="note" role="note">
            <h3>Coordinate could not be inferred safely</h3>
            <p>Use the exact file path above. Classifier names are not guessed.</p>
          </div>
        ) : (
          <CopyBlock id="maven-dependency" label="Maven dependency" value={dependency} />
        )}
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
