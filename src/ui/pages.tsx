import { ClipboardCopy, CornerUpLeft, FileText, Folder, Trash2 } from "lucide";
import type { VisibleFileInfo } from "../application/browse";
import type { RepositoryRecord } from "../application/repositories";
import { classifyMavenPath } from "../domain/maven-path";
import { canonicalPathToUrlPath, parentCanonicalPath } from "../domain/path";
import type { EntryPage } from "../domain/publication";
import type { CanonicalPath } from "../domain/types";
import type { SiteSettings } from "../env";
import { LucideIcon } from "./icons";
import { Page, WorkspaceNavigation } from "./layout";
import { UploadDialog } from "./upload-form";

export interface RepositoryDirectorySelection {
  readonly repository: RepositoryRecord;
  readonly prefix: CanonicalPath;
  readonly entries: EntryPage;
  readonly uploadRepositories: readonly RepositoryRecord[];
  readonly deletablePaths?: ReadonlySet<CanonicalPath>;
  readonly appOrigin: string;
}

export interface RepositoryPageOptions {
  readonly repositories: readonly RepositoryRecord[];
  readonly nextCursor: string | null;
  readonly site: SiteSettings;
  readonly appOrigin: string;
  readonly selectedDirectory?: RepositoryDirectorySelection | null;
  readonly loginDialogOpen?: boolean;
}

export function HomePage({
  repositories,
  nextCursor,
  site,
  appOrigin,
  selectedDirectory = null,
  loginDialogOpen = false,
}: RepositoryPageOptions) {
  const primaryRepository = selectedDirectory?.repository ?? null;
  const dependency = selectedDirectory === null ? null : directoryDependency(selectedDirectory);
  return (
    <Page
      title={
        loginDialogOpen
          ? "Sign in"
          : selectedDirectory === null
            ? "Repositories"
            : `${selectedDirectory.repository.displayName} · Browse`
      }
      site={site}
      showNavigation={false}
      loginDialogOpen={loginDialogOpen}
    >
      <section class="tab-shell repository-tab-shell">
        <WorkspaceNavigation
          repositories={repositories}
          nextRepositoryCursor={nextCursor}
          {...(primaryRepository === null
            ? {}
            : { selectedRepositorySlug: primaryRepository.slug })}
        />
        <div class="tab-content" data-workspace-content tabindex={-1}>
          <div
            class={`home-workspace${primaryRepository === null ? " repository-index-workspace" : ""}`}
          >
            <section
              aria-labelledby={selectedDirectory === null ? "repository-heading" : undefined}
              class="repository-browser"
            >
              {selectedDirectory === null ? (
                repositories.length === 0 ? (
                  <section class="workspace-empty-state" aria-labelledby="repository-heading">
                    <h1 id="repository-heading">No repositories available</h1>
                    <p>Ask an administrator for access, or create a repository after signing in.</p>
                  </section>
                ) : (
                  <section class="repository-index" aria-labelledby="repository-heading">
                    <h1 id="repository-heading">Repositories</h1>
                    <ul class="repository-card-grid">
                      {repositories.map((repository) => (
                        <li>
                          <a
                            class="repository-card"
                            href={`/browse/${repository.slug}/`}
                            data-content-navigation
                          >
                            <span class="repository-card-name">{repository.displayName}</span>
                            <code>{repository.slug}</code>
                            <span class="repository-card-visibility">
                              {repository.visibility} repository
                            </span>
                            <span class="repository-card-arrow" aria-hidden="true">
                              →
                            </span>
                          </a>
                        </li>
                      ))}
                    </ul>
                  </section>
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
    <aside
      class="panel quickstart-panel"
      id="workspace-inspector"
      aria-labelledby="quickstart-heading"
      data-workspace-inspector
      data-inspector-repository={repository?.slug}
      data-inspector-origin={appOrigin}
      data-inspector-visibility={repository?.visibility ?? "public"}
    >
      <h2 id="quickstart-heading">Import dependencies</h2>
      <p class="muted" data-inspector-description>
        {repository === null
          ? "Choose a repository, then replace the example coordinates with an artifact from the browser."
          : dependency === null
            ? `Use ${repository.displayName} from Maven or Gradle. Open a standard artifact to fill in its exact coordinate.`
            : `Use the selected ${dependency.groupId}:${dependency.artifactId}:${dependency.version} artifact from Maven or Gradle.`}
      </p>
      <section class="inspector-file-information" data-inspector-file-info hidden>
        <h3>Selected file</h3>
        <p class="inspector-selected-name" data-inspector-file-name></p>
        <dl class="detail-list">
          <div>
            <dt>Path</dt>
            <dd data-inspector-file-path></dd>
          </div>
          <div>
            <dt>Kind</dt>
            <dd data-inspector-file-kind></dd>
          </div>
          <div>
            <dt>Modified</dt>
            <dd data-inspector-file-modified></dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd data-inspector-file-size></dd>
          </div>
        </dl>
        <a
          class="button button-secondary"
          data-inspector-file-open
          data-content-navigation
          href={repository === null ? "/" : `/browse/${repository.slug}/`}
        >
          Open file details
        </a>
      </section>
      <p
        class="visually-hidden"
        data-inspector-selection-status
        role="status"
        aria-live="polite"
      ></p>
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
            <details class="snippet-details">
              <summary>Maven credentials (settings.xml)</summary>
              <CopyBlock
                id="maven-settings-code"
                label="settings.xml"
                value={mavenSettingsSnippet(repository)}
              />
            </details>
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
      {repository?.visibility === "private" ? (
        <p class="quickstart-note">Credentials are included because this repository is private.</p>
      ) : null}
    </aside>
  );
}

function RepositoryDirectory({ selection }: { readonly selection: RepositoryDirectorySelection }) {
  const { repository, prefix, entries, uploadRepositories, deletablePaths } = selection;
  const deletable = deletablePaths ?? new Set<CanonicalPath>();
  const hasFileActions = entries.items.some(
    (entry) => entry.kind === "file" && deletable.has(entry.path),
  );
  const hasDirectoryActions = entries.items.some(
    (entry) => entry.kind === "directory" && deletable.has(entry.path),
  );
  const hasEntryActions = hasFileActions || hasDirectoryActions;
  const columnCount = hasEntryActions ? 5 : 4;
  const parent = parentCanonicalPath(prefix);
  const parentHref = prefix === "" ? "/" : currentBrowsePath(repository.slug, parent);
  const nextHref =
    entries.nextCursor === null
      ? null
      : `${currentBrowsePath(repository.slug, prefix)}?cursor=${encodeURIComponent(entries.nextCursor)}`;
  return (
    <section class="repository-directory" aria-labelledby="contents-heading">
      <div class="repository-directory-heading">
        <Breadcrumbs slug={repository.slug} path={prefix} />
        {uploadRepositories.length === 0 ? null : (
          <div class="repository-directory-actions">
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
      </div>
      <div class="directory-title">
        <h1 id="contents-heading">
          {prefix === "" ? repository.displayName : prefix.split("/").at(-1)}
        </h1>
        <span class="badge">{repository.visibility}</span>
      </div>
      <section class="table-scroll" aria-labelledby="directory-contents-caption" tabindex={0}>
        <table>
          <caption id="directory-contents-caption" class="visually-hidden">
            Contents of {repository.displayName} at {prefix === "" ? "repository root" : prefix}
          </caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Type</th>
              <th scope="col">Last Changed</th>
              <th scope="col">Size</th>
              {hasEntryActions ? <th scope="col">Actions</th> : null}
            </tr>
          </thead>
          <tbody>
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
              {hasEntryActions ? <td class="numeric muted">—</td> : null}
            </tr>
            {entries.items.length === 0 ? (
              <tr>
                <td colspan={columnCount} class="muted">
                  No visible entries
                </td>
              </tr>
            ) : (
              entries.items.map((entry) => (
                <tr data-directory-entry data-entry-kind={entry.kind} data-entry-path={entry.path}>
                  <td>
                    {entry.kind === "file" ? (
                      <button
                        class="entry-inspector-button"
                        type="button"
                        data-select-file
                        aria-pressed="false"
                        aria-label={`Show information for ${entry.name}`}
                        data-file-name={entry.name}
                        data-file-path={entry.path}
                        data-file-kind="File"
                        data-file-size={entry.size}
                        data-file-updated-at={entry.updatedAt}
                        data-file-href={`/browse/${repository.slug}/${canonicalPathToUrlPath(entry.path)}`}
                        data-dependency-group={entryDependency(entry.path, entry.name)?.groupId}
                        data-dependency-artifact={
                          entryDependency(entry.path, entry.name)?.artifactId
                        }
                        data-dependency-version={entryDependency(entry.path, entry.name)?.version}
                      >
                        <span aria-hidden="true">i</span>
                      </button>
                    ) : null}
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
                  {hasEntryActions ? (
                    <td class="entry-actions-cell">
                      {entry.kind === "file" && deletable.has(entry.path) ? (
                        <button
                          class="entry-action-button"
                          type="button"
                          data-delete-entry
                          data-delete-entry-path={entry.path}
                          data-delete-entry-etag={entry.etag}
                          aria-label={`Delete ${entry.name}`}
                          title={`Delete ${entry.name}`}
                          aria-haspopup="dialog"
                          aria-controls="directory-delete-dialog"
                        >
                          <LucideIcon icon={Trash2} />
                        </button>
                      ) : entry.kind === "directory" && deletable.has(entry.path) ? (
                        <button
                          class="entry-action-button"
                          type="button"
                          data-delete-directory
                          data-delete-directory-path={entry.path}
                          data-delete-directory-etag={entry.etag}
                          aria-label={`Delete folder ${entry.name}`}
                          title={`Delete folder ${entry.name}`}
                          aria-haspopup="dialog"
                          aria-controls="directory-entry-delete-dialog"
                        >
                          <LucideIcon icon={Trash2} />
                        </button>
                      ) : (
                        <span class="muted" aria-hidden="true">
                          —
                        </span>
                      )}
                    </td>
                  ) : null}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
      <p class="directory-status" data-directory-delete-status role="status" aria-live="polite"></p>
      {hasFileActions ? (
        <dialog
          id="directory-delete-dialog"
          class="panel delete-dialog"
          data-delete-dialog
          data-delete-repository-id={repository.id}
          aria-labelledby="directory-delete-heading"
          aria-describedby="directory-delete-description"
        >
          <div class="panel-heading">
            <h2 id="directory-delete-heading">Delete this file?</h2>
          </div>
          <p id="directory-delete-description">
            This removes only the exact file shown below. It does not delete its version directory,
            metadata, POM, sources, signatures, or other attachments. Checksum sidecars for this
            file disappear with it, and any metadata that references the file is left unchanged.
          </p>
          <dl class="detail-list">
            <div>
              <dt>Repository path</dt>
              <dd>
                <code data-delete-path></code>
              </dd>
            </div>
            <div>
              <dt>Current ETag</dt>
              <dd>
                <code data-delete-etag></code>
              </dd>
            </div>
          </dl>
          <div class="dialog-actions">
            <button class="button button-secondary" type="button" data-cancel-file-delete autofocus>
              Cancel
            </button>
            <button class="button button-error" type="button" data-confirm-file-delete>
              Confirm delete
            </button>
          </div>
          <p data-delete-status role="status" aria-live="polite" aria-atomic="true"></p>
        </dialog>
      ) : null}
      {hasDirectoryActions ? (
        <dialog
          id="directory-entry-delete-dialog"
          class="panel delete-dialog"
          data-directory-delete-dialog
          data-delete-repository-id={repository.id}
          aria-labelledby="directory-entry-delete-heading"
          aria-describedby="directory-entry-delete-description"
        >
          <div class="panel-heading">
            <h2 id="directory-entry-delete-heading">
              Delete this directory and all of its contents?
            </h2>
          </div>
          <p id="directory-entry-delete-description">
            This recursively deletes the directory shown below, every file and subdirectory inside
            it, its directory listing, and the checksum sidecars for those files. Deletion cannot be
            undone from the browser; metadata outside this directory is left unchanged.
          </p>
          <dl class="detail-list">
            <div>
              <dt>Repository path</dt>
              <dd>
                <code data-directory-delete-path></code>
              </dd>
            </div>
            <div>
              <dt>Directory ETag</dt>
              <dd>
                <code data-directory-delete-etag></code>
              </dd>
            </div>
          </dl>
          <div class="dialog-actions">
            <button
              class="button button-secondary"
              type="button"
              data-cancel-directory-delete
              autofocus
            >
              Cancel
            </button>
            <button class="button button-error" type="button" data-confirm-directory-delete>
              Confirm delete
            </button>
          </div>
          <p
            data-directory-delete-dialog-status
            role="status"
            aria-live="polite"
            aria-atomic="true"
          ></p>
        </dialog>
      ) : null}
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
  readonly repositories: readonly RepositoryRecord[];
  readonly nextRepositoryCursor: string | null;
  readonly file: VisibleFileInfo;
  readonly appOrigin: string;
  readonly canDelete: boolean;
  readonly site: SiteSettings;
  readonly dependency?: ImportCoordinate;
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

export interface ImportCoordinate {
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

function entryDependency(path: CanonicalPath, name: string): ImportCoordinate | null {
  const classification = classifyMavenPath(path);
  if (
    classification.kind !== "artifact" ||
    classification.coordinates === null ||
    classification.signature
  ) {
    return null;
  }
  const { artifactId, baseVersion, groupId } = classification.coordinates;
  const prefix = `${artifactId}-${baseVersion}.`;
  if (!name.startsWith(prefix)) {
    return null;
  }
  const type = name.slice(prefix.length);
  if (type.length === 0 || type.includes("/") || type === "module") {
    return null;
  }
  return { groupId, artifactId, version: baseVersion };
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
        <pre tabindex={0}>
          <code id={id}>{value}</code>
        </pre>
      </div>
      <p class="copy-status" data-copy-status aria-live="polite"></p>
    </section>
  );
}

export function FilePage({
  repository,
  repositories,
  nextRepositoryCursor,
  file,
  appOrigin,
  canDelete,
  site,
  dependency: dependencyOverride,
}: FilePageOptions) {
  const parent = parentCanonicalPath(file.path);
  const downloadUrl = `/maven/${repository.slug}/${canonicalPathToUrlPath(file.path)}`;
  const dependency = dependencyOverride ?? fileImportCoordinate(file);
  return (
    <Page
      title={`${file.name} · ${repository.displayName}`}
      site={site}
      showNavigation={false}
      repositories={repositories}
      nextRepositoryCursor={nextRepositoryCursor}
      selectedRepositorySlug={repository.slug}
    >
      <section class="tab-shell repository-tab-shell">
        <WorkspaceNavigation
          repositories={repositories}
          nextRepositoryCursor={nextRepositoryCursor}
          selectedRepositorySlug={repository.slug}
        />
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

export function SetupPage({ site }: { readonly site: SiteSettings }) {
  return (
    <Page title="Initial setup" site={site}>
      <section class="form-card">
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
        <h1>{title}</h1>
        <p>{message}</p>
        <a class="button button-secondary" href="/">
          Back to repositories
        </a>
      </section>
    </Page>
  );
}
