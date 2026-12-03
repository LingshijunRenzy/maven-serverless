import type { AuditRecord } from "../application/audit";
import type { RepositoryRecord } from "../application/repositories";
import type { ManagedToken } from "../application/token-management";
import type { Capability } from "../domain/types";
import { Page } from "./layout";

const REPOSITORY_VISIBILITIES = ["private", "public"] as const;
const VERSION_POLICIES = ["release", "snapshot", "mixed"] as const;
const REPOSITORY_STATUSES = ["active", "disabled", "archived"] as const;
const TOKEN_ROLES = ["service", "admin"] as const;
const CAPABILITIES: readonly Capability[] = ["read", "deploy", "delete"];

export interface AdminRepositoriesPageProps {
  readonly repositories: readonly RepositoryRecord[];
  readonly nextCursor: string | null;
}

export function AdminRepositoriesPage({ repositories, nextCursor }: AdminRepositoriesPageProps) {
  return (
    <Page title="Repository administration">
      <section class="page-intro">
        <p class="eyebrow">Administration</p>
        <h1>Repositories</h1>
        <p class="lede">Create repositories and edit their settings with revision checks.</p>
      </section>

      <section class="form-card" aria-labelledby="repository-create-heading">
        <h2 id="repository-create-heading">Create a repository</h2>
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
          <label>
            <input type="checkbox" name="allowRedeploy" value="true" />
            Allow replacing different file contents at the same path
          </label>
          <p id="repository-create-help" class="muted">
            New repositories are private by default. A slug cannot be changed after creation.
          </p>
          <button class="button button-primary" type="submit">
            Create repository
          </button>
          <p data-repository-create-status role="status" aria-live="polite" aria-atomic="true"></p>
        </form>
      </section>

      <section class="panel" aria-labelledby="repository-list-heading">
        <div class="panel-heading">
          <h2 id="repository-list-heading">Repository settings</h2>
        </div>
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
                        <strong>{repository.displayName}</strong>
                        <br />
                        <code>{repository.slug}</code>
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
                          action={`/api/v1/repositories/${encodeURIComponent(repository.id)}`}
                          method="post"
                          data-api-method="PATCH"
                          data-repository-save-form
                        >
                          <input type="hidden" name="revision" value={repository.revision} />
                          <button class="button button-secondary" type="submit">
                            Save changes
                          </button>
                          <p
                            data-repository-save-status
                            role="status"
                            aria-live="polite"
                            aria-atomic="true"
                          ></p>
                        </form>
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
}

function repositoryLabel(repositoryId: string, repositories: readonly RepositoryRecord[]): string {
  const repository = repositories.find((entry) => entry.id === repositoryId);
  return repository === undefined ? repositoryId : `${repository.displayName} (${repository.slug})`;
}

export function AdminTokensPage({ tokens, repositories }: AdminTokensPageProps) {
  return (
    <Page title="Token administration">
      <section class="page-intro">
        <p class="eyebrow">Administration</p>
        <h1>Access tokens</h1>
        <p class="lede">Issue scoped tokens and revoke access that is no longer needed.</p>
      </section>

      <section class="form-card" aria-labelledby="token-issue-heading">
        <h2 id="token-issue-heading">Issue a token</h2>
        <form
          action="/api/v1/tokens"
          method="post"
          data-token-form
          aria-describedby="token-issue-help token-grant-help"
        >
          <label for="token-label">
            Label
            <input id="token-label" name="label" maxlength={200} autocomplete="off" required />
          </label>
          <label for="token-role">
            Role
            <select id="token-role" name="role" data-token-role required>
              {TOKEN_ROLES.map((role) => (
                <option value={role} selected={role === "service"}>
                  {role === "service" ? "Service token" : "Administrator token"}
                </option>
              ))}
            </select>
          </label>
          <label for="token-expiry">
            Expires in days
            <input
              id="token-expiry"
              name="expiresInDays"
              type="number"
              min={1}
              max={365}
              step={1}
              value={90}
              required
            />
          </label>
          <p id="token-issue-help" class="muted">
            Token roles and grants cannot be edited later. Revoke and issue a replacement to change
            access.
          </p>

          <fieldset data-token-grants aria-describedby="token-grant-help">
            <legend>Repository grants</legend>
            <p id="token-grant-help" class="muted">
              Add one or more grants for a service token. An empty prefix means the repository root.
              Administrator tokens do not use grants.
            </p>
            <div data-token-grant-list></div>
            <button class="button button-secondary" type="button" data-token-grant-add>
              Add repository grant
            </button>
          </fieldset>

          <template data-token-grant-template>
            <fieldset data-token-grant-row>
              <legend>Repository grant</legend>
              <label>
                Repository
                <select name="repositoryId" data-token-grant-repository>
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
                  data-token-grant-prefix
                />
              </label>
              <label>
                Capability
                <select name="capability" data-token-grant-capability>
                  {CAPABILITIES.map((capability) => (
                    <option value={capability} selected={capability === "read"}>
                      {capability}
                    </option>
                  ))}
                </select>
              </label>
              <button class="button button-secondary" type="button" data-token-grant-remove>
                Remove grant
              </button>
            </fieldset>
          </template>

          <button class="button button-primary" type="submit">
            Issue token
          </button>
          <p data-token-form-status role="status" aria-live="polite" aria-atomic="true"></p>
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
      </section>

      <section class="panel" aria-labelledby="token-list-heading">
        <div class="panel-heading">
          <h2 id="token-list-heading">Issued tokens</h2>
        </div>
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
              <caption>Token secrets and stored digests are never included in this list.</caption>
              <thead>
                <tr>
                  <th scope="col">Token</th>
                  <th scope="col">Role and status</th>
                  <th scope="col">Expires</th>
                  <th scope="col">Grants</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {tokens.map((token) => (
                  <tr>
                    <th scope="row">
                      <strong>{token.label}</strong>
                      <br />
                      <code>{token.tokenId}</code>
                    </th>
                    <td>
                      {token.role}
                      <br />
                      <span class="badge">{token.status}</span>
                    </td>
                    <td>
                      <Timestamp value={token.expiresAt} />
                    </td>
                    <td>
                      {token.grants.length === 0 ? (
                        <span class="muted">No repository grants</span>
                      ) : (
                        <ul>
                          {token.grants.map((grant) => (
                            <li>
                              {repositoryLabel(grant.repositoryId, repositories)}
                              <code> /{grant.prefix}</code>
                              <span> · {grant.capability}</span>
                            </li>
                          ))}
                        </ul>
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
                          aria-label={`Revoke token ${token.label}`}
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
}

function Timestamp({ value }: { readonly value: number }) {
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

export function AdminAuditPage({ events, nextCursor }: AdminAuditPageProps) {
  return (
    <Page title="Audit events">
      <section class="page-intro">
        <p class="eyebrow">Administration</p>
        <h1>Audit events</h1>
        <p class="lede">Review sanitized write, management, and recovery events.</p>
      </section>
      <section class="panel" aria-labelledby="audit-events-heading">
        <div class="panel-heading">
          <h2 id="audit-events-heading">Recent events</h2>
        </div>
        {events.length === 0 ? (
          <div class="empty-state compact" role="status">
            <p>No audit events are available.</p>
          </div>
        ) : (
          <div class="table-scroll">
            <table>
              <caption>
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
          </div>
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
}

export function UploadPage({ repositories }: UploadPageProps) {
  const activeRepositories = repositories.filter((repository) => repository.status === "active");
  return (
    <Page title="Upload Maven files">
      <section class="page-intro">
        <p class="eyebrow">Maven publishing</p>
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
        <form data-upload-form aria-describedby="upload-help upload-progress-help">
          <label for="upload-repository">
            Repository
            <select
              id="upload-repository"
              name="repository"
              data-upload-repository
              required
              disabled={activeRepositories.length === 0}
            >
              <option value="" selected>
                Choose a repository
              </option>
              {activeRepositories.map((repository) => (
                <option value={repository.slug} data-repository-id={repository.id}>
                  {repository.displayName} ({repository.slug})
                </option>
              ))}
            </select>
          </label>
          <label for="upload-files">
            Files
            <input
              id="upload-files"
              type="file"
              multiple
              data-upload-files
              aria-describedby="upload-help"
              disabled={activeRepositories.length === 0}
            />
          </label>
          <p id="upload-help" class="muted">
            Add each file to the queue, then assign its complete repository-relative Maven path. Use
            paths such as com/acme/demo/1.0.0/demo-1.0.0.jar without a leading slash.
          </p>
          <button
            class="button button-secondary"
            type="button"
            data-upload-add-files
            disabled={activeRepositories.length === 0}
          >
            Add selected files to queue
          </button>
          <p id="upload-progress-help" class="muted">
            Progress shows bytes sent. A file is published only after the server returns 201 or 204.
            After cancellation or a network interruption, its result must be checked before
            retrying.
          </p>
          <ol data-upload-queue aria-label="Files queued for upload" aria-live="polite"></ol>
          <template data-upload-queue-template>
            <li data-upload-item data-upload-state="queued">
              <h3 data-upload-file-name>Selected file</h3>
              <p data-upload-file-size></p>
              <label>
                Repository-relative path
                <input
                  name="path"
                  type="text"
                  maxlength={1_024}
                  autocomplete="off"
                  required
                  data-upload-path
                />
              </label>
              <progress data-upload-progress max={100} value={0} aria-label="Upload progress">
                0%
              </progress>
              <p data-upload-status role="status" aria-live="polite" aria-atomic="true">
                Waiting to upload
              </p>
              <p data-upload-result hidden aria-live="polite" aria-atomic="true"></p>
              <button class="button button-secondary" type="button" data-upload-cancel disabled>
                Cancel upload
              </button>
            </li>
          </template>
          <p data-upload-cancel-status role="status" aria-live="polite" aria-atomic="true"></p>
          <button
            class="button button-primary"
            type="submit"
            data-upload-start
            disabled={activeRepositories.length === 0}
          >
            Upload queued files
          </button>
          <p data-upload-form-status role="status" aria-live="polite" aria-atomic="true"></p>
        </form>
      </section>
    </Page>
  );
}
