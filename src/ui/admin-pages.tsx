import type { AuditRecord } from "../application/audit";
import type { RepositoryRecord } from "../application/repositories";
import type { ManagedToken } from "../application/token-management";
import { repositoryAccessLabels } from "../domain/repository-access";
import type { Capability } from "../domain/types";
import type { SiteSettings } from "../env";
import { Page } from "./layout";
import { UploadForm } from "./upload-form";

const REPOSITORY_VISIBILITIES = ["private", "public"] as const;
const VERSION_POLICIES = ["release", "snapshot", "mixed"] as const;
const REPOSITORY_STATUSES = ["active", "disabled", "archived"] as const;
const TOKEN_ROLES = ["service", "admin"] as const;
const TOKEN_EXPIRY_UNITS = ["hour", "day", "week", "month", "year"] as const;

function AdminCardHeading({
  id,
  title,
  description,
}: {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
}) {
  return (
    <header class="card-heading">
      <h2 id={id}>{title}</h2>
      {description === undefined ? null : <p>{description}</p>}
    </header>
  );
}

export interface AdminRepositoriesPageProps {
  readonly repositories: readonly RepositoryRecord[];
  readonly navigationRepositories: readonly RepositoryRecord[];
  readonly nextCursor: string | null;
  readonly nextNavigationCursor: string | null;
  readonly site: SiteSettings;
}

export function AdminRepositoriesPage({
  repositories,
  navigationRepositories,
  nextCursor,
  nextNavigationCursor,
  site,
}: AdminRepositoriesPageProps) {
  return (
    <Page
      title="Repository administration"
      site={site}
      currentSection="admin-repositories"
      repositories={navigationRepositories}
      nextRepositoryCursor={nextNavigationCursor}
      repositoryPagePath="/"
    >
      <section class="page-intro">
        <h1>Repositories</h1>
        <div class="page-intro-actions">
          <p class="lede">Create repositories and edit their settings with revision checks.</p>
          <button
            class="button button-primary"
            type="button"
            data-management-dialog-open="repository-create-dialog"
          >
            Create repository
          </button>
        </div>
      </section>

      <dialog
        class="form-dialog"
        id="repository-create-dialog"
        data-management-dialog
        aria-labelledby="repository-create-heading"
      >
        <div class="form-dialog-content">
          <header class="dialog-heading">
            <div>
              <h1 id="repository-create-heading">Create a repository</h1>
              <p>Set the permanent identity and access policy for a new repository.</p>
            </div>
            <form method="dialog" class="dialog-close-form">
              <button
                class="icon-button dialog-close"
                type="submit"
                value="close"
                aria-label="Close repository form"
              >
                <span aria-hidden="true">×</span>
              </button>
            </form>
          </header>
          <form
            action="/api/v1/repositories"
            method="post"
            data-repository-form
            aria-describedby="repository-create-help"
          >
            <label for="repository-slug">
              Permanent slug
              <input
                id="repository-slug"
                name="slug"
                autofocus
                pattern="[a-z0-9][a-z0-9-]{0,62}"
                maxlength={63}
                autocomplete="off"
                required
              />
            </label>
            <label for="repository-display-name">
              Display name
              <input
                id="repository-display-name"
                name="displayName"
                maxlength={200}
                autocomplete="off"
                required
              />
            </label>
            <label for="repository-visibility">
              Visibility
              <select id="repository-visibility" name="visibility" required>
                <option value="private" selected>
                  Private
                </option>
                <option value="public">Public read access</option>
              </select>
            </label>
            <label for="repository-version-policy">
              Version policy
              <select id="repository-version-policy" name="versionPolicy" required>
                <option value="release">Releases only</option>
                <option value="snapshot">Snapshots only</option>
                <option value="mixed" selected>
                  Releases and snapshots
                </option>
              </select>
            </label>
            <label class="form-check-row">
              <span>Allow replacing different file contents at the same path</span>
              <input type="checkbox" name="allowRedeploy" value="true" />
            </label>
            <p id="repository-create-help" class="muted">
              New repositories are private by default. A slug cannot be changed after creation.
            </p>
            <button class="button button-primary" type="submit">
              Create repository
            </button>
            <p
              data-repository-create-status
              role="status"
              aria-live="polite"
              aria-atomic="true"
            ></p>
          </form>
        </div>
      </dialog>

      <section class="panel" aria-labelledby="repository-list-heading">
        <AdminCardHeading
          id="repository-list-heading"
          title="Repository settings"
          description="Review status and access controls. Changes require the current revision."
        />
        {repositories.length === 0 ? (
          <div class="empty-state compact" role="status">
            <p>No repositories are available to manage.</p>
          </div>
        ) : (
          <section
            class="table-scroll manage-table"
            aria-label="Repository settings table"
            tabindex={0}
          >
            <table>
              <caption>Changes require the repository revision shown in each row.</caption>
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col">Status</th>
                  <th scope="col">Version policy</th>
                  <th scope="col">Visibility</th>
                  <th scope="col">Redeploy</th>
                  <th scope="col">Save</th>
                </tr>
              </thead>
              <tbody>
                {repositories.map((repository) => {
                  const formId = `repository-edit-${repository.id}`;
                  return (
                    <tr
                      data-repository-edit
                      data-repository-id={repository.id}
                      data-revision={repository.revision}
                      data-status={repository.status}
                      data-policy={repository.versionPolicy}
                      data-visibility={repository.visibility}
                      data-redeploy={String(repository.allowRedeploy)}
                    >
                      <th scope="row">
                        <div class="manage-row-identity">
                          <strong>{repository.displayName}</strong>
                          <code>{repository.slug}</code>
                        </div>
                      </th>
                      <td>
                        <label class="visually-hidden" for={`${formId}-status`}>
                          Status for {repository.displayName}
                        </label>
                        <select
                          form={formId}
                          id={`${formId}-status`}
                          name="status"
                          data-repository-status
                        >
                          {REPOSITORY_STATUSES.map((status) => (
                            <option value={status} selected={repository.status === status}>
                              {status}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <label class="visually-hidden" for={`${formId}-policy`}>
                          Version policy for {repository.displayName}
                        </label>
                        <select
                          form={formId}
                          id={`${formId}-policy`}
                          name="versionPolicy"
                          data-repository-policy
                        >
                          {VERSION_POLICIES.map((policy) => (
                            <option value={policy} selected={repository.versionPolicy === policy}>
                              {policy}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <label class="visually-hidden" for={`${formId}-visibility`}>
                          Visibility for {repository.displayName}
                        </label>
                        <select
                          form={formId}
                          id={`${formId}-visibility`}
                          name="visibility"
                          data-repository-visibility
                        >
                          {REPOSITORY_VISIBILITIES.map((visibility) => (
                            <option
                              value={visibility}
                              selected={repository.visibility === visibility}
                            >
                              {visibility}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <label for={`${formId}-redeploy`}>
                          <span class="visually-hidden">
                            Allow redeploy for {repository.displayName}
                          </span>
                          <input
                            form={formId}
                            id={`${formId}-redeploy`}
                            type="checkbox"
                            name="allowRedeploy"
                            value="true"
                            checked={repository.allowRedeploy}
                            data-repository-redeploy
                          />
                        </label>
                      </td>
                      <td>
                        <form
                          id={formId}
                          hidden
                          action={`/api/v1/repositories/${encodeURIComponent(repository.id)}`}
                          method="post"
                          data-api-method="PATCH"
                          data-repository-save-form
                        >
                          <input type="hidden" name="revision" value={repository.revision} />
                        </form>
                        <button class="button button-secondary" type="submit" form={formId}>
                          Save changes
                        </button>
                        <span
                          data-repository-save-status
                          role="status"
                          aria-live="polite"
                          aria-atomic="true"
                        ></span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        )}
        <p class="note" role="note">
          Archiving or disabling a repository stops Maven reads and writes. Archiving does not
          delete its files.
        </p>
        {nextCursor === null ? null : (
          <nav class="pagination" aria-label="Repository management pages">
            <a
              class="button button-secondary"
              href={`/admin/repositories?cursor=${encodeURIComponent(nextCursor)}`}
              data-repository-cursor
              data-next-cursor={nextCursor}
            >
              Next repositories
            </a>
          </nav>
        )}
      </section>
    </Page>
  );
}

export interface AdminTokensPageProps {
  readonly tokens: readonly ManagedToken[];
  readonly repositories: readonly RepositoryRecord[];
  readonly navigationRepositories: readonly RepositoryRecord[];
  readonly nextNavigationCursor: string | null;
  readonly site: SiteSettings;
}

function repositoryLabel(repositoryId: string, repositories: readonly RepositoryRecord[]): string {
  const repository = repositories.find((entry) => entry.id === repositoryId);
  return repository === undefined ? repositoryId : `${repository.displayName} (${repository.slug})`;
}

function TokenRepositoryGrants({
  grants,
  repositories,
}: {
  readonly grants: ManagedToken["grants"];
  readonly repositories: readonly RepositoryRecord[];
}) {
  const access = new Map<
    string,
    { repositoryId: string; prefix: string; capabilities: Capability[] }
  >();
  for (const grant of grants) {
    const key = `${grant.repositoryId}\0${grant.prefix}`;
    const row = access.get(key) ?? { ...grant, capabilities: [] };
    row.capabilities.push(grant.capability);
    access.set(key, row);
  }
  return (
    <ul>
      {[...access.values()].map((grant) => (
        <li>
          {repositoryLabel(grant.repositoryId, repositories)}
          <code> /{grant.prefix}</code>
          <span> · {repositoryAccessLabels(grant.capabilities).join(" + ")}</span>
        </li>
      ))}
    </ul>
  );
}

export function AdminTokensPage({
  tokens,
  repositories,
  navigationRepositories,
  nextNavigationCursor,
  site,
}: AdminTokensPageProps) {
  return (
    <Page
      title="Token administration"
      site={site}
      currentSection="tokens"
      repositories={navigationRepositories}
      nextRepositoryCursor={nextNavigationCursor}
      repositoryPagePath="/"
    >
      <section class="page-intro">
        <h1>Access tokens</h1>
        <div class="page-intro-actions">
          <p class="lede">Issue scoped tokens and revoke access that is no longer needed.</p>
          <button
            class="button button-primary"
            type="button"
            data-management-dialog-open="token-issue-dialog"
          >
            Issue token
          </button>
        </div>
      </section>

      <dialog
        class="form-dialog token-dialog"
        id="token-issue-dialog"
        data-management-dialog
        aria-labelledby="token-issue-heading"
      >
        <div class="form-dialog-content">
          <header class="dialog-heading">
            <div>
              <h1 id="token-issue-heading">Issue a token</h1>
            </div>
            <form method="dialog" class="dialog-close-form">
              <button
                class="icon-button dialog-close"
                type="submit"
                value="close"
                aria-label="Close token form"
              >
                <span aria-hidden="true">×</span>
              </button>
            </form>
          </header>
          <form
            action="/api/v1/tokens"
            method="post"
            data-token-form
            aria-labelledby="token-issue-heading"
          >
            <label for="token-id-custom" class="token-id-field">
              Token ID
              <input
                id="token-id-custom"
                name="tokenId"
                pattern="t_[A-Za-z0-9_-]{0,30}"
                maxlength={32}
                autocomplete="off"
                autocapitalize="off"
                autocorrect="off"
                spellcheck={false}
                aria-describedby="token-id-help"
                aria-errormessage="token-issue-form-status"
                aria-invalid="false"
                autofocus
              />
              <span id="token-id-help" class="muted">
                Leave blank to generate an ID. Custom IDs must start with t_ and contain at most 32
                characters total using letters, numbers, underscores, or hyphens.
              </span>
            </label>
            <label for="token-tag">
              Tag
              <input
                id="token-tag"
                name="tag"
                maxlength={200}
                autocomplete="off"
                aria-errormessage="token-issue-form-status"
                aria-invalid="false"
                required
              />
            </label>
            <label for="token-role">
              Role
              <select
                id="token-role"
                name="role"
                data-token-role
                aria-errormessage="token-issue-form-status"
                aria-invalid="false"
                required
              >
                {TOKEN_ROLES.map((role) => (
                  <option value={role} selected={role === "service"}>
                    {role === "service" ? "Service token" : "Administrator token"}
                  </option>
                ))}
              </select>
            </label>
            <label for="token-expiry">
              Expires in
              <input
                id="token-expiry"
                name="expiresIn"
                type="number"
                min={0}
                max={90}
                step={1}
                value={90}
                aria-describedby="token-expiry-help"
                aria-errormessage="token-issue-form-status"
                aria-invalid="false"
              />
            </label>
            <label for="token-expiry-unit">
              Unit
              <select
                id="token-expiry-unit"
                name="expiresUnit"
                data-token-expiry-unit
                aria-errormessage="token-issue-form-status"
                aria-invalid="false"
                required
              >
                {TOKEN_EXPIRY_UNITS.map((unit) => (
                  <option value={unit} selected={unit === "day"}>
                    {unit}
                  </option>
                ))}
              </select>
            </label>
            <p id="token-expiry-help" class="muted token-form-help">
              Token roles and grants cannot be edited later. A month is 30 days and a year is 365
              days; the maximum expiry is 365 days. Leave Expires in empty or enter 0 for no expiry.
            </p>

            <fieldset data-token-grants>
              <legend>Repository grants</legend>
              <p class="muted">
                Choose Read, Write, or both for each repository. Write allows publishing and
                deletion. An empty prefix covers the whole repository. Administrator tokens do not
                use repository grants.
              </p>
              <div data-token-grant-list></div>
              <button class="button button-secondary" type="button" data-token-grant-add>
                Add repository grant
              </button>
            </fieldset>

            <template data-token-grant-template>
              <fieldset data-token-grant-row>
                <legend class="visually-hidden">Repository grant</legend>
                <label>
                  Repository
                  <select
                    name="repositoryId"
                    data-token-grant-repository
                    aria-errormessage="token-issue-form-status"
                    aria-invalid="false"
                  >
                    <option value="" selected>
                      Choose a repository
                    </option>
                    {repositories.map((repository) => (
                      <option value={repository.id}>
                        {repository.displayName} ({repository.slug}; {repository.status})
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Path prefix
                  <input
                    name="prefix"
                    type="text"
                    maxlength={1_024}
                    autocomplete="off"
                    autocorrect="off"
                    autocapitalize="off"
                    spellcheck={false}
                    aria-errormessage="token-issue-form-status"
                    aria-invalid="false"
                    data-token-grant-prefix
                  />
                </label>
                <fieldset class="token-grant-access">
                  <legend>Access</legend>
                  <div class="token-grant-access-options">
                    <label class="token-access-option">
                      <input
                        type="checkbox"
                        name="accessRead"
                        value="read"
                        checked
                        aria-invalid="false"
                        data-token-grant-read
                      />
                      <span>Read</span>
                    </label>
                    <label class="token-access-option">
                      <input
                        type="checkbox"
                        name="accessWrite"
                        value="write"
                        aria-invalid="false"
                        data-token-grant-write
                      />
                      <span>Write</span>
                    </label>
                  </div>
                </fieldset>
                <button class="button button-secondary" type="button" data-token-grant-remove>
                  Remove grant
                </button>
              </fieldset>
            </template>

            <button class="button button-primary" type="submit">
              Issue token
            </button>
            <p
              id="token-issue-form-status"
              data-token-form-status
              role="status"
              aria-live="polite"
              aria-atomic="true"
            ></p>
            <section data-token-issue-result hidden aria-labelledby="issued-token-heading">
              <h3 id="issued-token-heading">Copy this secret now</h3>
              <p>The secret is shown once and cannot be recovered after leaving this page.</p>
              <output id="issued-token-secret" data-token-secret></output>
              <button
                class="button button-secondary"
                type="button"
                data-copy
                data-copy-target="issued-token-secret"
              >
                Copy secret
              </button>
              <p data-copy-status role="status" aria-live="polite" aria-atomic="true"></p>
            </section>
          </form>
        </div>
      </dialog>

      <section class="panel" aria-labelledby="token-list-heading">
        <AdminCardHeading id="token-list-heading" title="Issued tokens" />
        {tokens.length === 0 ? (
          <div class="empty-state compact" role="status">
            <p>No tokens have been issued.</p>
          </div>
        ) : (
          <section
            class="table-scroll manage-table"
            aria-label="Issued token settings table"
            tabindex={0}
          >
            <table>
              <thead>
                <tr>
                  <th scope="col">Token ID</th>
                  <th scope="col">Tag</th>
                  <th scope="col">Role</th>
                  <th scope="col">Expires</th>
                  <th scope="col">Status</th>
                  <th scope="col">Grants</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {tokens.map((token) => (
                  <tr>
                    <th scope="row">
                      <code>{token.tokenId}</code>
                    </th>
                    <td>{token.tag}</td>
                    <td>{token.role}</td>
                    <td>
                      <LocalTimestamp value={token.expiresAt} />
                    </td>
                    <td>{token.status}</td>
                    <td>
                      {token.grants.length === 0 ? (
                        <span class="muted">No repository grants</span>
                      ) : (
                        <TokenRepositoryGrants grants={token.grants} repositories={repositories} />
                      )}
                    </td>
                    <td>
                      <form
                        action={`/api/v1/tokens/${encodeURIComponent(token.tokenId)}/revoke`}
                        method="post"
                        data-token-revoke
                        data-token-id={token.tokenId}
                      >
                        <button
                          class="button button-secondary"
                          type="submit"
                          data-confirm-token-revoke
                          disabled={token.status !== "active"}
                          aria-label={`Revoke token ${token.tokenId}`}
                        >
                          Revoke
                        </button>
                        <p data-token-revoke-status role="status" aria-live="polite"></p>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </section>
    </Page>
  );
}

export interface AdminAuditPageProps {
  readonly events: readonly AuditRecord[];
  readonly nextCursor: string | null;
  readonly repositories: readonly RepositoryRecord[];
  readonly nextRepositoryCursor: string | null;
  readonly site: SiteSettings;
}

function LocalTimestamp({ value }: { readonly value: number | null }) {
  if (value === null) {
    return <span>Never</span>;
  }
  if (!Number.isSafeInteger(value)) {
    return <span>Unknown time</span>;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return <span>Unknown time</span>;
  }
  const iso = date.toISOString();
  return (
    <time datetime={iso} data-local-time={value}>
      {iso}
    </time>
  );
}

function Timestamp({ value }: { readonly value: number | null }) {
  if (value === null) {
    return <span>Never</span>;
  }
  if (!Number.isSafeInteger(value)) {
    return <span>Unknown time</span>;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return <span>Unknown time</span>;
  }
  const iso = date.toISOString();
  return <time datetime={iso}>{iso}</time>;
}

export function AdminAuditPage({
  events,
  nextCursor,
  repositories,
  nextRepositoryCursor,
  site,
}: AdminAuditPageProps) {
  return (
    <Page
      title="Audit events"
      site={site}
      currentSection="audit"
      repositories={repositories}
      nextRepositoryCursor={nextRepositoryCursor}
      repositoryPagePath="/"
    >
      <section class="page-intro">
        <h1>Audit events</h1>
        <p class="lede">Review sanitized write, management, and recovery events.</p>
      </section>
      <section class="panel" aria-labelledby="audit-events-heading">
        <AdminCardHeading
          id="audit-events-heading"
          title="Recent events"
          description="Review sanitized management and publication activity."
        />
        {events.length === 0 ? (
          <div class="empty-state compact" role="status">
            <p>No audit events are available.</p>
          </div>
        ) : (
          <section class="table-scroll" aria-labelledby="audit-events-caption" tabindex={0}>
            <table>
              <caption id="audit-events-caption">
                Audit records are sanitized and do not represent exact download counts.
              </caption>
              <thead>
                <tr>
                  <th scope="col">Time (UTC)</th>
                  <th scope="col">Action</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Actor</th>
                  <th scope="col">Repository</th>
                  <th scope="col">Path</th>
                  <th scope="col">Request ID</th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr data-audit-event data-audit-id={event.id}>
                    <td>
                      <Timestamp value={event.createdAt} />
                    </td>
                    <td>{event.action}</td>
                    <td>{event.outcome}</td>
                    <td>{event.actorId ?? "—"}</td>
                    <td>{event.repositoryId ?? "—"}</td>
                    <td>{event.path === null ? "—" : <code>{event.path}</code>}</td>
                    <td>
                      <code>{event.requestId}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </section>
      {nextCursor === null ? null : (
        <nav class="pagination" aria-label="Audit event pages">
          <a
            class="button button-secondary"
            href={`/admin/audit?cursor=${encodeURIComponent(nextCursor)}`}
            data-audit-cursor
            data-next-cursor={nextCursor}
          >
            Older events
          </a>
        </nav>
      )}
    </Page>
  );
}

export interface UploadPageProps {
  readonly repositories: readonly RepositoryRecord[];
  readonly site: SiteSettings;
}

export function UploadPage({ repositories, site }: UploadPageProps) {
  const activeRepositories = repositories.filter((repository) => repository.status === "active");
  return (
    <Page title="Upload Maven files" site={site} repositories={activeRepositories}>
      <section class="page-intro">
        <h1>Upload files</h1>
        <p class="lede">
          Each queued file is sent as a raw Maven PUT. Uploading a JAR does not create a POM or
          metadata for you.
        </p>
      </section>
      <section class="form-card" aria-labelledby="upload-heading">
        <h2 id="upload-heading">Choose repository and files</h2>
        {activeRepositories.length === 0 ? (
          <p class="empty-state" role="status">
            No active repositories are available to this identity for upload.
          </p>
        ) : null}
        <UploadForm repositories={activeRepositories} />
      </section>
    </Page>
  );
}
