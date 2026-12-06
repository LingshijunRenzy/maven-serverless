import type { RepositoryRecord } from "../application/repositories";

export interface UploadFormProps {
  readonly repositories: readonly RepositoryRecord[];
  readonly fixedRepository?: RepositoryRecord | null;
  readonly pathPrefix?: string;
  readonly idPrefix?: string;
}

export function UploadForm({
  repositories,
  fixedRepository = null,
  pathPrefix = "",
  idPrefix = "upload",
}: UploadFormProps) {
  const activeRepositories = repositories.filter(
    (repository) =>
      repository.status === "active" &&
      (fixedRepository === null || repository.id === fixedRepository.id),
  );
  const repositoryId = `${idPrefix}-repository`;
  const filesId = `${idPrefix}-files`;
  const helpId = `${idPrefix}-help`;
  const progressHelpId = `${idPrefix}-progress-help`;
  const pathExample =
    pathPrefix === "" ? "com/acme/demo/1.0.0/demo-1.0.0.jar" : `${pathPrefix}/artifact-name.ext`;
  return (
    <form
      data-upload-form
      data-upload-path-prefix={pathPrefix === "" ? undefined : pathPrefix}
      aria-describedby={`${helpId} ${progressHelpId}`}
    >
      <label for={repositoryId}>
        Repository
        <select
          id={repositoryId}
          name="repository"
          data-upload-repository
          required
          disabled={activeRepositories.length === 0 || fixedRepository !== null}
        >
          {fixedRepository === null ? (
            <option value="" selected>
              Choose a repository
            </option>
          ) : null}
          {activeRepositories.map((repository) => (
            <option
              value={repository.slug}
              data-repository-id={repository.id}
              selected={repository.id === fixedRepository?.id}
            >
              {repository.displayName} ({repository.slug})
            </option>
          ))}
        </select>
      </label>
      <label for={filesId}>
        Files
        <input
          id={filesId}
          type="file"
          multiple
          data-upload-files
          aria-describedby={helpId}
          disabled={activeRepositories.length === 0}
        />
      </label>
      <p id={helpId} class="muted">
        Add each file to the queue, then assign its complete repository-relative Maven path. Use
        paths such as {pathExample} without a leading slash.
      </p>
      <button
        class="button button-secondary"
        type="button"
        data-upload-add-files
        disabled={activeRepositories.length === 0}
      >
        Add selected files to queue
      </button>
      <p id={progressHelpId} class="muted">
        Progress shows bytes sent. A file is published only after the server returns 201 or 204.
        After cancellation or a network interruption, its result must be checked before retrying.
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
              placeholder={pathExample}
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
  );
}

export interface UploadDialogProps extends UploadFormProps {
  readonly title?: string;
}

export function UploadDialog({ title = "Upload here", ...formProps }: UploadDialogProps) {
  return (
    <dialog
      id="upload-dialog"
      class="upload-dialog"
      data-upload-dialog
      closedby="any"
      aria-labelledby="upload-dialog-heading"
    >
      <div class="upload-dialog-card">
        <div class="dialog-heading">
          <div>
            <h2 id="upload-dialog-heading">{title}</h2>
          </div>
          <form method="dialog" class="dialog-close-form">
            <button
              class="icon-button dialog-close"
              type="submit"
              value="close"
              aria-label="Close upload dialog"
            >
              <span aria-hidden="true">×</span>
            </button>
          </form>
        </div>
        <UploadForm {...formProps} />
      </div>
    </dialog>
  );
}
