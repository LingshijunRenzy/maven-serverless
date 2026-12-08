import { canonicalPathToUrlPath, parseDecodedLogicalPath } from "../../src/domain/path";
import { repositoryAccessCapabilities } from "../../src/domain/repository-access";
import type { Capability } from "../../src/domain/types";
import { showModalWithInvoker } from "./native-dialog";
import { apiFetch, getSessionCsrfToken } from "./session-controller";

const API_PREFIX = "/api/v1";
const REPOSITORY_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const REPOSITORY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const TOKEN_ID_PATTERN = /^t_[A-Za-z0-9_-]{0,30}$/u;
const TOKEN_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const REPOSITORY_ETAG_PATTERN = /^"repo-r([1-9][0-9]*)"$/u;
const FILE_ETAG_PATTERN = /^"[0-9a-f]{64}"$/u;
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;

const SELECTORS = {
  repositoryCreate: "[data-repository-form]",
  repositoryCreateStatus: "[data-repository-create-status]",
  repositoryEdit: "[data-repository-edit]",
  repositorySave: "[data-repository-save-form]",
  repositorySaveStatus: "[data-repository-save-status]",
  repositoryStatus: "[data-repository-status]",
  repositoryPolicy: "[data-repository-policy]",
  repositoryVisibility: "[data-repository-visibility]",
  repositoryRedeploy: "[data-repository-redeploy]",
  tokenForm: "[data-token-form]",
  tokenStatus: "[data-token-form-status]",
  tokenRole: "[data-token-role]",
  tokenExpiryUnit: "[data-token-expiry-unit]",
  tokenGrants: "[data-token-grants]",
  tokenGrantList: "[data-token-grant-list]",
  tokenGrantTemplate: "[data-token-grant-template]",
  tokenGrantRow: "[data-token-grant-row]",
  tokenGrantAdd: "[data-token-grant-add]",
  tokenGrantRemove: "[data-token-grant-remove]",
  tokenGrantRepository: "[data-token-grant-repository]",
  tokenGrantPrefix: "[data-token-grant-prefix]",
  tokenGrantRead: "[data-token-grant-read]",
  tokenGrantWrite: "[data-token-grant-write]",
  tokenIssueResult: "[data-token-issue-result]",
  tokenSecret: "[data-token-secret]",
  tokenCopyStatus: "[data-copy-status]",
  tokenRevoke: "[data-token-revoke]",
  tokenRevokeButton: "[data-confirm-token-revoke]",
  tokenRevokeStatus: "[data-token-revoke-status]",
  uploadForm: "[data-upload-form]",
  uploadRepository: "[data-upload-repository]",
  uploadFiles: "[data-upload-files]",
  uploadAddFiles: "[data-upload-add-files]",
  uploadQueue: "[data-upload-queue]",
  uploadTemplate: "[data-upload-queue-template]",
  uploadItem: "[data-upload-item]",
  uploadFileName: "[data-upload-file-name]",
  uploadFileSize: "[data-upload-file-size]",
  uploadPath: "[data-upload-path]",
  uploadProgress: "[data-upload-progress]",
  uploadStatus: "[data-upload-status]",
  uploadResult: "[data-upload-result]",
  uploadCancel: "[data-upload-cancel]",
  uploadStart: "[data-upload-start]",
  uploadCancelStatus: "[data-upload-cancel-status]",
  uploadFormStatus: "[data-upload-form-status]",
  uploadOpen: "[data-upload-open]",
  uploadDialog: "[data-upload-dialog]",
} as const;

type JsonRecord = Record<string, unknown>;
type DisableControl = HTMLButtonElement | HTMLInputElement | HTMLSelectElement;
type RepositoryStatus = "active" | "disabled" | "archived";
type VersionPolicy = "release" | "snapshot" | "mixed";
type RepositoryVisibility = "private" | "public";
type TokenRole = "admin" | "service";

interface TokenGrantInput {
  readonly repositoryId: string;
  readonly prefix: string;
  readonly capability: Capability;
}

interface FileSnapshotPresent {
  readonly kind: "present";
  readonly etag: string;
}

interface FileSnapshotAbsent {
  readonly kind: "absent";
}

interface FileSnapshotUnknown {
  readonly kind: "unknown";
}

type FileSnapshot = FileSnapshotPresent | FileSnapshotAbsent | FileSnapshotUnknown;
type ReconciliationKind = "confirmed" | "changed" | "unknown";
type InterruptionReason = "cancellation" | "network interruption" | "server response";

interface ActiveUpload {
  cancelRequested: boolean;
  readonly snapshotAbort: AbortController;
  xhr: XMLHttpRequest | null;
}

type XhrOutcome =
  | { readonly kind: "response"; readonly status: number; readonly matchesTarget: boolean }
  | { readonly kind: "aborted" }
  | { readonly kind: "network_error" }
  | { readonly kind: "setup_error" };

const initializedForms = new WeakSet<HTMLFormElement>();
const submittingForms = new WeakSet<HTMLFormElement>();
const queuedFiles = new WeakMap<HTMLLIElement, File>();
const activeUploads = new WeakMap<HTMLLIElement, ActiveUpload>();
const initializedUploadOpeners = new WeakSet<HTMLButtonElement>();

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeMessage(message: string): string {
  let sanitized = "";
  for (const character of message) {
    const codePoint = character.codePointAt(0) ?? 0;
    sanitized += codePoint <= 31 || (codePoint >= 127 && codePoint <= 159) ? " " : character;
  }
  return sanitized.replace(/\s+/gu, " ").trim().slice(0, 240);
}

function setStatus(container: ParentNode, selector: string, message: string): void {
  const status = container.querySelector<HTMLElement>(selector);
  if (status === null) {
    return;
  }
  status.textContent = sanitizeMessage(message);
  if (!status.hasAttribute("role")) {
    status.setAttribute("role", "status");
  }
  if (!status.hasAttribute("aria-live")) {
    status.setAttribute("aria-live", "polite");
  }
  if (!status.hasAttribute("aria-atomic")) {
    status.setAttribute("aria-atomic", "true");
  }
}

function setRepositorySaveStatus(form: HTMLFormElement, message: string): void {
  const row = form.closest(SELECTORS.repositoryEdit);
  if (row !== null) {
    setStatus(row, SELECTORS.repositorySaveStatus, message);
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    const payload: unknown = await response.json();
    return payload;
  } catch {
    return null;
  }
}

function responseErrorMessage(payload: unknown, status: number): string {
  if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === "string") {
    const message = sanitizeMessage(payload.error.message);
    if (message.length > 0) {
      return message;
    }
  }
  return `Request failed with HTTP ${status}.`;
}

function beginSubmission(form: HTMLFormElement): (() => void) | null {
  if (submittingForms.has(form)) {
    return null;
  }
  submittingForms.add(form);

  const wasBusy = form.getAttribute("aria-busy");
  const submitters: Array<{ readonly element: DisableControl; readonly disabled: boolean }> = [];
  for (const element of form.elements) {
    if (
      (element instanceof HTMLButtonElement && element.type === "submit") ||
      (element instanceof HTMLInputElement && element.type === "submit")
    ) {
      submitters.push({ element, disabled: element.disabled });
      element.disabled = true;
    }
  }
  form.setAttribute("aria-busy", "true");

  return () => {
    for (const submitter of submitters) {
      submitter.element.disabled = submitter.disabled;
    }
    if (wasBusy === null) {
      form.removeAttribute("aria-busy");
    } else {
      form.setAttribute("aria-busy", wasBusy);
    }
    submittingForms.delete(form);
  };
}

function lockControls(controls: readonly DisableControl[]): () => void {
  const previous = controls.map((element) => ({ element, disabled: element.disabled }));
  for (const element of controls) {
    element.disabled = true;
  }
  return () => {
    for (const item of previous) {
      item.element.disabled = item.disabled;
    }
  };
}

function formString(formData: FormData, name: string): string | null {
  const value = formData.get(name);
  return typeof value === "string" ? value : null;
}

function validDisplayName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    value.trim() === value &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

function isRepositoryVisibility(value: string): value is RepositoryVisibility {
  return value === "private" || value === "public";
}

function isVersionPolicy(value: string): value is VersionPolicy {
  return value === "release" || value === "snapshot" || value === "mixed";
}

function isRepositoryStatus(value: string): value is RepositoryStatus {
  return value === "active" || value === "disabled" || value === "archived";
}

function createApiUrl(path: string): URL {
  if (!path.startsWith(`${API_PREFIX}/`) || path.startsWith("//") || path.includes("\\")) {
    throw new TypeError("API paths must be same-origin /api/v1 paths.");
  }
  return assertSameOriginApiUrl(new URL(path, window.location.href));
}

function assertSameOriginApiUrl(url: URL): URL {
  if (
    url.origin !== window.location.origin ||
    !url.pathname.startsWith(`${API_PREFIX}/`) ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0
  ) {
    throw new TypeError("API paths must be same-origin /api/v1 paths.");
  }
  for (const name of url.searchParams.keys()) {
    if (/^(authorization|csrf|csrfToken|password|secret|session|token)$/iu.test(name)) {
      throw new TypeError("Credentials cannot be sent in a URL.");
    }
  }
  return url;
}

function parseRepositoryEtag(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const match = REPOSITORY_ETAG_PATTERN.exec(value);
  if (match === null) {
    return null;
  }
  const revision = Number(match[1]);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : null;
}

async function submitRepositoryCreate(form: HTMLFormElement): Promise<void> {
  const unlock = beginSubmission(form);
  if (unlock === null) {
    return;
  }
  setStatus(form, SELECTORS.repositoryCreateStatus, "Creating repository…");

  try {
    const formData = new FormData(form);
    const slug = formString(formData, "slug") ?? "";
    const displayName = formString(formData, "displayName") ?? "";
    const visibility = formString(formData, "visibility") ?? "";
    const versionPolicy = formString(formData, "versionPolicy") ?? "";
    const redeployInput = form.querySelector<HTMLInputElement>('input[name="allowRedeploy"]');

    if (
      !REPOSITORY_SLUG_PATTERN.test(slug) ||
      !validDisplayName(displayName) ||
      !isRepositoryVisibility(visibility) ||
      !isVersionPolicy(versionPolicy) ||
      redeployInput === null
    ) {
      setStatus(form, SELECTORS.repositoryCreateStatus, "Enter valid repository settings.");
      return;
    }

    const response = await apiFetch(createApiUrl(`${API_PREFIX}/repositories`).href, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        slug,
        displayName,
        visibility,
        versionPolicy,
        allowRedeploy: redeployInput.checked,
      }),
    });
    const payload = await readJson(response);
    if (response.status !== 201) {
      setStatus(
        form,
        SELECTORS.repositoryCreateStatus,
        responseErrorMessage(payload, response.status),
      );
      return;
    }

    form.reset();
    setStatus(
      form,
      SELECTORS.repositoryCreateStatus,
      "Repository created. Reload this page to edit its settings.",
    );
  } catch {
    setStatus(
      form,
      SELECTORS.repositoryCreateStatus,
      "Could not create the repository. Check the connection and try again.",
    );
  } finally {
    unlock();
  }
}

async function submitRepositoryPatch(form: HTMLFormElement): Promise<void> {
  const unlock = beginSubmission(form);
  if (unlock === null) {
    return;
  }

  const row = form.closest<HTMLTableRowElement>(SELECTORS.repositoryEdit);
  const repositoryId = row?.dataset.repositoryId ?? "";
  const revisionText = row?.dataset.revision ?? "";
  const revision = /^[1-9][0-9]*$/u.test(revisionText) ? Number(revisionText) : Number.NaN;
  const statusInput = row?.querySelector<HTMLSelectElement>(SELECTORS.repositoryStatus) ?? null;
  const policyInput = row?.querySelector<HTMLSelectElement>(SELECTORS.repositoryPolicy) ?? null;
  const visibilityInput =
    row?.querySelector<HTMLSelectElement>(SELECTORS.repositoryVisibility) ?? null;
  const redeployInput = row?.querySelector<HTMLInputElement>(SELECTORS.repositoryRedeploy) ?? null;

  try {
    if (
      row === null ||
      !REPOSITORY_ID_PATTERN.test(repositoryId) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      statusInput === null ||
      !isRepositoryStatus(statusInput.value) ||
      policyInput === null ||
      !isVersionPolicy(policyInput.value) ||
      visibilityInput === null ||
      !isRepositoryVisibility(visibilityInput.value) ||
      redeployInput === null
    ) {
      setRepositorySaveStatus(form, "Repository settings are invalid. Reload the page.");
      return;
    }

    const url = createApiUrl(`${API_PREFIX}/repositories/${encodeURIComponent(repositoryId)}`);
    const response = await apiFetch(url.href, {
      method: "PATCH",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "If-Match": `"repo-r${revision}"`,
      },
      body: JSON.stringify({
        status: statusInput.value,
        versionPolicy: policyInput.value,
        visibility: visibilityInput.value,
        allowRedeploy: redeployInput.checked,
      }),
    });
    const payload = await readJson(response);
    if (response.status !== 200) {
      const message =
        response.status === 412
          ? "The repository changed since this page loaded. Reload before saving again."
          : responseErrorMessage(payload, response.status);
      setRepositorySaveStatus(form, message);
      return;
    }

    const bodyRevision = isRecord(payload) ? payload.revision : null;
    const responseRevision = parseRepositoryEtag(response.headers.get("ETag"));
    if (
      !isRecord(payload) ||
      payload.id !== repositoryId ||
      typeof bodyRevision !== "number" ||
      !Number.isSafeInteger(bodyRevision) ||
      bodyRevision !== revision + 1 ||
      responseRevision !== bodyRevision ||
      payload.etag !== `"repo-r${bodyRevision}"`
    ) {
      setRepositorySaveStatus(
        form,
        "The server accepted the update, but its revision could not be verified. Reload before editing again.",
      );
      return;
    }

    row.dataset.revision = String(bodyRevision);
    row.dataset.status = statusInput.value;
    row.dataset.policy = policyInput.value;
    row.dataset.visibility = visibilityInput.value;
    row.dataset.redeploy = String(redeployInput.checked);
    const revisionInput = form.querySelector<HTMLInputElement>('input[name="revision"]');
    if (revisionInput !== null) {
      revisionInput.value = String(bodyRevision);
    }
    setRepositorySaveStatus(form, "Repository settings saved.");
  } catch {
    setRepositorySaveStatus(
      form,
      "Could not save repository settings. Check the connection and try again.",
    );
  } finally {
    unlock();
  }
}

function isTokenRole(value: string): value is TokenRole {
  return value === "admin" || value === "service";
}

const EXPIRY_UNIT_DAYS = {
  hour: 1 / 24,
  day: 1,
  week: 7,
  month: 30,
  year: 365,
} as const;

interface TokenFormIssue {
  readonly control: HTMLElement;
  readonly message: string;
}

function tokenIdErrorMessage(value: string): string | null {
  if (value === "") return null;
  if (value.length > 32) return "Token ID cannot be longer than 32 characters.";
  if (!value.startsWith("t_")) return "Token ID must start with t_.";
  if (!/^t_[A-Za-z0-9_-]*$/u.test(value)) {
    return "Token ID can contain only letters, numbers, underscores, and hyphens after t_.";
  }
  return null;
}

function tokenControlIssue(
  form: HTMLFormElement,
  control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
): TokenFormIssue | null {
  if (control.matches('input[name="tokenId"]') && control instanceof HTMLInputElement) {
    const message = tokenIdErrorMessage(control.value);
    return message === null ? null : { control, message };
  }
  if (control.matches('input[name="tag"]') && control instanceof HTMLInputElement) {
    if (control.value.length === 0) {
      return { control, message: "Enter a tag so the token can be identified." };
    }
    if (Array.from(control.value).length > 200) {
      return { control, message: "Tag cannot be longer than 200 characters." };
    }
    if (control.value.trim() !== control.value) {
      return { control, message: "Remove spaces before or after the tag." };
    }
    if (CONTROL_CHARACTER_PATTERN.test(control.value)) {
      return { control, message: "Tag cannot contain control characters." };
    }
  }
  if (control.matches(SELECTORS.tokenRole) && !isTokenRole(control.value)) {
    return { control, message: "Choose either a service token or an administrator token." };
  }
  if (control.matches('input[name="expiresIn"]') && control instanceof HTMLInputElement) {
    if (control.value === "") return null;
    const amount = control.valueAsNumber;
    if (!Number.isSafeInteger(amount)) {
      return { control, message: "Expiry must be a whole number." };
    }
    if (amount < 0) return { control, message: "Expiry cannot be negative." };
    const unit = form.querySelector<HTMLSelectElement>(SELECTORS.tokenExpiryUnit)?.value ?? "";
    if (!(unit in EXPIRY_UNIT_DAYS)) {
      return { control, message: "Choose a valid expiry unit." };
    }
    const maximum = Math.floor(365 / EXPIRY_UNIT_DAYS[unit as keyof typeof EXPIRY_UNIT_DAYS]);
    if (amount > maximum) {
      return {
        control,
        message: `Expiry cannot exceed ${maximum} ${unit}${maximum === 1 ? "" : "s"} (365 days total).`,
      };
    }
  }
  if (control.matches(SELECTORS.tokenExpiryUnit) && !(control.value in EXPIRY_UNIT_DAYS)) {
    return { control, message: "Choose an expiry unit." };
  }
  if (
    control.matches(SELECTORS.tokenGrantRepository) &&
    control instanceof HTMLSelectElement &&
    !REPOSITORY_ID_PATTERN.test(control.value)
  ) {
    return { control, message: "Choose a repository for every grant row." };
  }
  if (control.matches(SELECTORS.tokenGrantPrefix) && control instanceof HTMLInputElement) {
    try {
      parseDecodedLogicalPath(control.value, { allowRoot: true });
    } catch {
      return {
        control,
        message:
          "Path prefix must be empty or a canonical path such as com/acme, without leading or trailing slashes or .. segments.",
      };
    }
  }
  if (control.matches(SELECTORS.tokenGrantRead)) {
    const row = control.closest(SELECTORS.tokenGrantRow);
    const read = row?.querySelector<HTMLInputElement>(SELECTORS.tokenGrantRead);
    const write = row?.querySelector<HTMLInputElement>(SELECTORS.tokenGrantWrite);
    if (read !== null && read !== undefined && write !== null && write !== undefined) {
      if (!read.checked && !write.checked) {
        return { control, message: "Choose Read or Write for each repository." };
      }
    }
  }
  return null;
}

function showTokenFormIssue(
  form: HTMLFormElement,
  issue: TokenFormIssue,
  focusControl = true,
): void {
  if (
    issue.control instanceof HTMLInputElement ||
    issue.control instanceof HTMLSelectElement ||
    issue.control instanceof HTMLTextAreaElement
  ) {
    issue.control.setCustomValidity(issue.message);
    issue.control.setAttribute("aria-invalid", "true");
    issue.control.setAttribute("aria-errormessage", "token-issue-form-status");
  }
  setStatus(form, SELECTORS.tokenStatus, issue.message);
  if (focusControl) issue.control.focus();
}

function clearTokenControlError(control: EventTarget): void {
  if (!(control instanceof HTMLElement)) return;
  if (
    control instanceof HTMLInputElement ||
    control instanceof HTMLSelectElement ||
    control instanceof HTMLTextAreaElement
  ) {
    control.setCustomValidity("");
    control.setAttribute("aria-invalid", "false");
  }
}

function tokenGrantIssue(form: HTMLFormElement): TokenFormIssue | null {
  const rows = form.querySelectorAll<HTMLFieldSetElement>(SELECTORS.tokenGrantRow);
  if (rows.length > 32) {
    const first = rows[0]?.querySelector<HTMLElement>(SELECTORS.tokenGrantPrefix);
    return first === null || first === undefined
      ? null
      : { control: first, message: "A token can have at most 32 repository grant rows." };
  }

  const seen = new Set<string>();
  let expandedGrants = 0;
  for (const row of rows) {
    const repository = row.querySelector<HTMLSelectElement>(SELECTORS.tokenGrantRepository);
    const prefix = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantPrefix);
    const read = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantRead);
    const write = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantWrite);
    if (repository === null || prefix === null || read === null || write === null) {
      continue;
    }
    const controlIssue = tokenControlIssue(form, repository) ?? tokenControlIssue(form, prefix);
    if (controlIssue !== null) return controlIssue;
    if (!read.checked && !write.checked) {
      return { control: read, message: "Choose Read or Write for each repository." };
    }
    for (const capability of repositoryAccessCapabilities(read.checked, write.checked)) {
      const key = `${repository.value}\0${prefix.value}\0${capability}`;
      if (seen.has(key)) {
        return {
          control: prefix,
          message:
            "The same repository, path prefix, and access combination appears more than once.",
        };
      }
      seen.add(key);
      expandedGrants += 1;
      if (expandedGrants > 32) {
        return {
          control: read,
          message:
            "Access selections expand to more than 32 grants. Remove or reduce the number of rows, or narrow their permissions.",
        };
      }
    }
  }
  return null;
}

function tokenIssueIssue(form: HTMLFormElement): TokenFormIssue | null {
  const controls = form.querySelectorAll<
    HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
  >(
    'input[name="tokenId"], input[name="tag"], select[name="role"], input[name="expiresIn"], select[name="expiresUnit"]',
  );
  for (const control of controls) {
    const issue = tokenControlIssue(form, control);
    if (issue !== null) return issue;
  }
  const role = form.querySelector<HTMLSelectElement>(SELECTORS.tokenRole)?.value;
  return role === "service" ? tokenGrantIssue(form) : null;
}

function syncTokenExpiryMaximum(form: HTMLFormElement): void {
  const amount = form.querySelector<HTMLInputElement>('input[name="expiresIn"]');
  const unit = form.querySelector<HTMLSelectElement>(SELECTORS.tokenExpiryUnit);
  if (amount === null || unit === null || !(unit.value in EXPIRY_UNIT_DAYS)) return;
  amount.max = String(
    Math.floor(365 / EXPIRY_UNIT_DAYS[unit.value as keyof typeof EXPIRY_UNIT_DAYS]),
  );
}

function syncTokenGrantValidity(row: HTMLFieldSetElement): void {
  const read = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantRead);
  const write = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantWrite);
  if (read === null || write === null) return;
  const valid = read.checked || write.checked;
  read.setCustomValidity(valid ? "" : "Choose Read or Write for this repository.");
  read.setAttribute("aria-invalid", valid ? "false" : "true");
}

function syncGrantControls(form: HTMLFormElement): void {
  const role = form.querySelector<HTMLSelectElement>(SELECTORS.tokenRole);
  syncTokenExpiryMaximum(form);
  const grants = form.querySelector<HTMLFieldSetElement>(SELECTORS.tokenGrants);
  if (role === null || grants === null) {
    return;
  }
  const admin = role.value === "admin";
  grants.hidden = admin;
  grants.disabled = admin;
}

function addTokenGrantRow(form: HTMLFormElement): void {
  const list = form.querySelector<HTMLElement>(SELECTORS.tokenGrantList);
  const template = form.querySelector<HTMLTemplateElement>(SELECTORS.tokenGrantTemplate);
  if (list === null || template === null) {
    setStatus(form, SELECTORS.tokenStatus, "Repository grants are unavailable on this page.");
    return;
  }
  if (form.querySelectorAll(SELECTORS.tokenGrantRow).length >= 32) {
    setStatus(form, SELECTORS.tokenStatus, "A token can have at most 32 repository grants.");
    return;
  }

  const source = template.content.querySelector(SELECTORS.tokenGrantRow);
  const row = source?.cloneNode(true);
  if (!(row instanceof HTMLFieldSetElement)) {
    setStatus(form, SELECTORS.tokenStatus, "Repository grant controls could not be created.");
    return;
  }
  const repository = row.querySelector<HTMLSelectElement>(SELECTORS.tokenGrantRepository);
  const prefix = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantPrefix);
  const read = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantRead);
  const write = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantWrite);
  if (repository === null || prefix === null || read === null || write === null) {
    setStatus(form, SELECTORS.tokenStatus, "Repository grant controls are incomplete.");
    return;
  }
  repository.required = true;
  list.append(row);
  syncTokenGrantValidity(row);
  syncGrantControls(form);
}

function parseTokenGrants(form: HTMLFormElement): readonly TokenGrantInput[] | null {
  const rows = form.querySelectorAll<HTMLFieldSetElement>(SELECTORS.tokenGrantRow);
  if (rows.length > 32) {
    return null;
  }

  const grants: TokenGrantInput[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const repository = row.querySelector<HTMLSelectElement>(SELECTORS.tokenGrantRepository);
    const prefixInput = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantPrefix);
    const readInput = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantRead);
    const writeInput = row.querySelector<HTMLInputElement>(SELECTORS.tokenGrantWrite);
    const repositoryId = repository?.value ?? "";
    const prefix = prefixInput?.value ?? "";
    if (
      !REPOSITORY_ID_PATTERN.test(repositoryId) ||
      prefixInput === null ||
      readInput === null ||
      writeInput === null ||
      (!readInput.checked && !writeInput.checked)
    ) {
      return null;
    }

    try {
      parseDecodedLogicalPath(prefix, { allowRoot: true });
    } catch {
      return null;
    }
    for (const capability of repositoryAccessCapabilities(readInput.checked, writeInput.checked)) {
      const key = JSON.stringify([repositoryId, prefix, capability]);
      if (seen.has(key)) return null;
      seen.add(key);
      grants.push({ repositoryId, prefix, capability });
      if (grants.length > 32) return null;
    }
  }
  return grants;
}

function takeIssuedTokenSecret(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null;
  }
  const secret = payload.secret;
  Reflect.deleteProperty(payload, "secret");
  const token = payload.token;
  if (isRecord(token)) {
    Reflect.deleteProperty(token, "secret");
  }
  if (
    typeof secret !== "string" ||
    !TOKEN_SECRET_PATTERN.test(secret) ||
    !isRecord(token) ||
    typeof token.tokenId !== "string" ||
    !TOKEN_ID_PATTERN.test(token.tokenId) ||
    (token.role !== "admin" && token.role !== "service")
  ) {
    return null;
  }
  return secret;
}

function clearTokenIssueResult(form: HTMLFormElement): void {
  const result = form.querySelector<HTMLElement>(SELECTORS.tokenIssueResult);
  const output = form.querySelector<HTMLOutputElement>(SELECTORS.tokenSecret);
  if (output !== null) {
    output.textContent = "";
  }
  if (result !== null) {
    result.hidden = true;
  }
  setStatus(form, SELECTORS.tokenCopyStatus, "");
}

async function submitTokenIssue(form: HTMLFormElement): Promise<void> {
  const result = form.querySelector<HTMLElement>(SELECTORS.tokenIssueResult);
  const output = form.querySelector<HTMLOutputElement>(SELECTORS.tokenSecret);
  if (result === null || output === null) {
    setStatus(form, SELECTORS.tokenStatus, "The one-time secret display area is unavailable.");
    return;
  }
  if (
    output.textContent !== "" &&
    !window.confirm("Issuing another token will erase the current one-time secret. Continue?")
  ) {
    return;
  }

  const unlock = beginSubmission(form);
  if (unlock === null) {
    return;
  }
  clearTokenIssueResult(form);
  let issuedSecret = "";

  try {
    const issue = tokenIssueIssue(form);
    if (issue !== null) {
      showTokenFormIssue(form, issue);
      return;
    }
    const formData = new FormData(form);
    const customTokenId = formString(formData, "tokenId") ?? "";
    const tag = formString(formData, "tag") ?? "";
    const role = formString(formData, "role") ?? "";
    const expiryValue = form.querySelector<HTMLInputElement>('input[name="expiresIn"]');
    const expiryUnit = formString(formData, "expiresUnit") ?? "";
    const rawExpiry = expiryValue?.value.trim() ?? "";
    const expiresIn = rawExpiry === "" ? 0 : (expiryValue?.valueAsNumber ?? Number.NaN);

    const grants = role === "admin" ? [] : parseTokenGrants(form);
    if (grants === null) {
      setStatus(
        form,
        SELECTORS.tokenStatus,
        "Check repository access, remove duplicate permissions, or reduce the number of selections.",
      );
      return;
    }
    setStatus(form, SELECTORS.tokenStatus, "Issuing token…");

    const response = await apiFetch(createApiUrl(`${API_PREFIX}/tokens`).href, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(customTokenId === "" ? {} : { tokenId: customTokenId }),
        tag,
        role,
        expiresIn,
        expiresUnit: expiryUnit,
        grants,
      }),
    });
    const payload = await readJson(response);
    issuedSecret = takeIssuedTokenSecret(payload) ?? "";
    if (response.status !== 201 || issuedSecret.length === 0) {
      const code = isRecord(payload) && isRecord(payload.error) ? payload.error.code : null;
      setStatus(
        form,
        SELECTORS.tokenStatus,
        code === "TOKEN_ID_TAKEN"
          ? "That token ID is already in use. Choose a different ID."
          : responseErrorMessage(payload, response.status),
      );
      return;
    }

    output.textContent = issuedSecret;
    result.hidden = false;
    const tokenIdInput = form.querySelector<HTMLInputElement>('input[name="tokenId"]');
    const tagInput = form.querySelector<HTMLInputElement>('input[name="tag"]');
    if (tokenIdInput !== null) {
      tokenIdInput.value = "";
    }
    if (tagInput !== null) {
      tagInput.value = "";
    }
    setStatus(
      form,
      SELECTORS.tokenStatus,
      "Token issued. Save the one-time secret below; reload to see the token in the list.",
    );
  } catch {
    setStatus(
      form,
      SELECTORS.tokenStatus,
      "Could not issue the token. Check the connection and try again.",
    );
  } finally {
    issuedSecret = "";
    unlock();
  }
}

async function submitTokenRevoke(form: HTMLFormElement): Promise<void> {
  const tokenId = form.dataset.tokenId ?? "";
  const button = form.querySelector<HTMLButtonElement>(SELECTORS.tokenRevokeButton);
  if (!TOKEN_ID_PATTERN.test(tokenId) || button === null || button.disabled) {
    setStatus(form, SELECTORS.tokenRevokeStatus, "This token cannot be revoked from this page.");
    return;
  }
  if (
    !window.confirm(
      `Revoke token ${tokenId}? Its future requests and browser sessions will stop working.`,
    )
  ) {
    setStatus(form, SELECTORS.tokenRevokeStatus, "Token revocation cancelled.");
    return;
  }

  const unlock = beginSubmission(form);
  if (unlock === null) {
    return;
  }
  setStatus(form, SELECTORS.tokenRevokeStatus, "Revoking token…");
  let revoked = false;
  try {
    const path = `${API_PREFIX}/tokens/${encodeURIComponent(tokenId)}/revoke`;
    const response = await apiFetch(createApiUrl(path).href, {
      method: "POST",
      headers: { Accept: "application/json" },
    });
    if (response.status !== 204) {
      const payload = await readJson(response);
      setStatus(form, SELECTORS.tokenRevokeStatus, responseErrorMessage(payload, response.status));
      return;
    }
    revoked = true;
    setStatus(
      form,
      SELECTORS.tokenRevokeStatus,
      "Token revoked. Reload to refresh the token list.",
    );
  } catch {
    setStatus(
      form,
      SELECTORS.tokenRevokeStatus,
      "Could not revoke the token. Check the connection and try again.",
    );
  } finally {
    unlock();
    if (revoked) {
      button.disabled = true;
    }
  }
}

function initRepositoryForms(): void {
  for (const element of document.querySelectorAll(SELECTORS.repositoryCreate)) {
    if (!(element instanceof HTMLFormElement) || initializedForms.has(element)) {
      continue;
    }
    initializedForms.add(element);
    element.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitRepositoryCreate(element);
    });
  }

  for (const element of document.querySelectorAll(SELECTORS.repositorySave)) {
    if (!(element instanceof HTMLFormElement) || initializedForms.has(element)) {
      continue;
    }
    initializedForms.add(element);
    element.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitRepositoryPatch(element);
    });
  }
}

function initTokenForms(): void {
  for (const element of document.querySelectorAll(SELECTORS.tokenForm)) {
    if (!(element instanceof HTMLFormElement) || initializedForms.has(element)) {
      continue;
    }
    initializedForms.add(element);
    syncGrantControls(element);
    const touched = new WeakSet<Element>();
    let pendingInvalidIssue: TokenFormIssue | null = null;

    element.addEventListener("change", (event) => {
      if (event.target instanceof HTMLSelectElement && event.target.matches(SELECTORS.tokenRole)) {
        syncGrantControls(element);
      }
      if (
        event.target instanceof HTMLSelectElement &&
        event.target.matches(SELECTORS.tokenExpiryUnit)
      ) {
        syncTokenExpiryMaximum(element);
      }
      if (
        event.target instanceof HTMLInputElement &&
        (event.target.matches(SELECTORS.tokenGrantRead) ||
          event.target.matches(SELECTORS.tokenGrantWrite))
      ) {
        const row = event.target.closest(SELECTORS.tokenGrantRow);
        if (row instanceof HTMLFieldSetElement) syncTokenGrantValidity(row);
      }
      if (event.target instanceof Element) {
        touched.add(event.target);
        clearTokenControlError(event.target);
        if (!submittingForms.has(element)) setStatus(element, SELECTORS.tokenStatus, "");
      }
    });

    element.addEventListener("input", (event) => {
      if (!(event.target instanceof Element)) return;
      touched.add(event.target);
      clearTokenControlError(event.target);
      if (!submittingForms.has(element)) setStatus(element, SELECTORS.tokenStatus, "");
    });

    element.addEventListener("focusout", (event) => {
      if (
        !(event.target instanceof HTMLInputElement) &&
        !(event.target instanceof HTMLSelectElement) &&
        !(event.target instanceof HTMLTextAreaElement)
      ) {
        return;
      }
      if (!touched.has(event.target)) return;
      const issue = tokenControlIssue(element, event.target);
      if (issue !== null) showTokenFormIssue(element, issue, false);
    });

    element.addEventListener(
      "invalid",
      (event) => {
        if (
          !(event.target instanceof HTMLInputElement) &&
          !(event.target instanceof HTMLSelectElement) &&
          !(event.target instanceof HTMLTextAreaElement)
        ) {
          return;
        }
        const issue = tokenControlIssue(element, event.target);
        if (issue === null) return;
        event.preventDefault();
        pendingInvalidIssue ??= issue;
        queueMicrotask(() => {
          const firstIssue = pendingInvalidIssue;
          pendingInvalidIssue = null;
          if (firstIssue !== null) showTokenFormIssue(element, firstIssue);
        });
      },
      true,
    );

    element.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) {
        return;
      }
      const addButton = event.target.closest<HTMLButtonElement>(SELECTORS.tokenGrantAdd);
      if (addButton !== null && element.contains(addButton)) {
        event.preventDefault();
        addTokenGrantRow(element);
        return;
      }
      const removeButton = event.target.closest<HTMLButtonElement>(SELECTORS.tokenGrantRemove);
      if (removeButton === null || !element.contains(removeButton)) {
        return;
      }
      event.preventDefault();
      removeButton.closest(SELECTORS.tokenGrantRow)?.remove();
    });

    element.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitTokenIssue(element);
    });
  }

  for (const element of document.querySelectorAll(SELECTORS.tokenRevoke)) {
    if (!(element instanceof HTMLFormElement) || initializedForms.has(element)) {
      continue;
    }
    initializedForms.add(element);
    element.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitTokenRevoke(element);
    });
  }
}

function createSameOriginMavenUrl(repositorySlug: string, path: string): URL {
  if (!REPOSITORY_SLUG_PATTERN.test(repositorySlug)) {
    throw new TypeError("Repository path is invalid.");
  }
  const canonicalPath = parseDecodedLogicalPath(path);
  const encodedPath = canonicalPathToUrlPath(canonicalPath);
  const requestPath = `/maven/${encodeURIComponent(repositorySlug)}/${encodedPath}`;
  const url = new URL(requestPath, window.location.href);
  if (
    url.origin !== window.location.origin ||
    url.pathname !== requestPath ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new TypeError("Maven uploads must target this origin's canonical repository path.");
  }
  return url;
}

function fileInfoApiUrl(repositoryId: string, path: string): string {
  if (!REPOSITORY_ID_PATTERN.test(repositoryId)) {
    throw new TypeError("Repository identifier is invalid.");
  }
  const canonicalPath = parseDecodedLogicalPath(path);
  const url = createApiUrl(`${API_PREFIX}/repositories/${encodeURIComponent(repositoryId)}/files`);
  url.searchParams.set("path", canonicalPath);
  assertSameOriginApiUrl(url);
  return url.href;
}

async function readFileSnapshot(
  repositoryId: string,
  path: string,
  signal?: AbortSignal,
): Promise<FileSnapshot> {
  try {
    const url = fileInfoApiUrl(repositoryId, path);
    const response = await apiFetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    });
    if (response.status === 404) {
      return { kind: "absent" };
    }
    if (response.status !== 200) {
      return { kind: "unknown" };
    }
    const payload = await readJson(response);
    if (
      !isRecord(payload) ||
      typeof payload.etag !== "string" ||
      !FILE_ETAG_PATTERN.test(payload.etag)
    ) {
      return { kind: "unknown" };
    }
    return { kind: "present", etag: payload.etag };
  } catch {
    return { kind: "unknown" };
  }
}

function compareSnapshots(before: FileSnapshot, after: FileSnapshot): ReconciliationKind {
  if (before.kind === "unknown" || after.kind === "unknown") {
    return "unknown";
  }
  if (before.kind !== after.kind) {
    return "changed";
  }
  if (before.kind === "absent" || after.kind === "absent") {
    return "confirmed";
  }
  return before.etag === after.etag ? "confirmed" : "changed";
}

function reconciliationMessage(
  kind: ReconciliationKind,
  before: FileSnapshot,
  reason: InterruptionReason,
): string {
  const action = `after ${reason}`;
  if (kind === "confirmed" && before.kind === "absent") {
    return `Confirmed: no visible file was found before and after ${action}. This check does not claim rollback.`;
  }
  if (kind === "confirmed") {
    return `Confirmed: the visible file ETag matches the pre-upload check ${action}. This does not prove rollback or exclude an in-flight write.`;
  }
  if (kind === "changed") {
    return `Changed: the visible file ETag differs from the pre-upload check ${action}. This may be another publisher's write; no rollback is claimed.`;
  }
  return `Unknown: the visible file ETag could not be compared ${action}. This check does not claim rollback; verify the path and current state before retrying.`;
}

function setUploadStatus(item: HTMLLIElement, message: string): void {
  setStatus(item, SELECTORS.uploadStatus, message);
}

function setUploadResult(item: HTMLLIElement, message: string): void {
  const result = item.querySelector<HTMLElement>(SELECTORS.uploadResult);
  if (result === null) {
    return;
  }
  result.textContent = sanitizeMessage(message);
  result.hidden = false;
  if (!result.hasAttribute("aria-live")) {
    result.setAttribute("aria-live", "polite");
  }
  if (!result.hasAttribute("aria-atomic")) {
    result.setAttribute("aria-atomic", "true");
  }
}

function formatFileSize(size: number): string {
  if (size < 1_024) {
    return `${size.toLocaleString()} bytes`;
  }
  const units = ["KiB", "MiB", "GiB"] as const;
  let value = size;
  let unitIndex = -1;
  do {
    value /= 1_024;
    unitIndex += 1;
  } while (value >= 1_024 && unitIndex < units.length - 1);
  const unit = units[unitIndex] ?? "GiB";
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

function addSelectedFiles(form: HTMLFormElement): void {
  const input = form.querySelector<HTMLInputElement>(SELECTORS.uploadFiles);
  const queue = form.querySelector<HTMLOListElement>(SELECTORS.uploadQueue);
  const template = form.querySelector<HTMLTemplateElement>(SELECTORS.uploadTemplate);
  if (input === null || queue === null || template === null) {
    setStatus(form, SELECTORS.uploadFormStatus, "The upload queue is unavailable on this page.");
    return;
  }
  const selected = input.files === null ? [] : Array.from(input.files);
  if (selected.length === 0) {
    setStatus(form, SELECTORS.uploadFormStatus, "Choose one or more files before adding them.");
    return;
  }

  try {
    const pathPrefix = form.dataset.uploadPathPrefix?.replace(/\/+$/u, "") ?? "";
    const clones = selected.map(
      (file) => new File([file], file.name, { type: file.type, lastModified: file.lastModified }),
    );
    for (const file of clones) {
      const fragment = document.importNode(template.content, true);
      const item = fragment.querySelector<HTMLLIElement>(SELECTORS.uploadItem);
      const name = fragment.querySelector<HTMLElement>(SELECTORS.uploadFileName);
      const size = fragment.querySelector<HTMLElement>(SELECTORS.uploadFileSize);
      const pathInput = fragment.querySelector<HTMLInputElement>(SELECTORS.uploadPath);
      const cancelButton = fragment.querySelector<HTMLButtonElement>(SELECTORS.uploadCancel);
      if (
        item === null ||
        name === null ||
        size === null ||
        pathInput === null ||
        cancelButton === null
      ) {
        setStatus(form, SELECTORS.uploadFormStatus, "An upload queue template is incomplete.");
        return;
      }
      name.textContent = file.name;
      size.textContent = formatFileSize(file.size);
      pathInput.value = pathPrefix === "" ? "" : `${pathPrefix}/${file.name}`;
      pathInput.required = true;
      pathInput.placeholder = "com/acme/demo/1.0.0/demo-1.0.0.jar";
      pathInput.addEventListener("input", () => {
        pathInput.setCustomValidity("");
        pathInput.removeAttribute("aria-invalid");
      });
      item.dataset.uploadState = "queued";
      queuedFiles.set(item, file);
      queue.append(fragment);
    }
    input.value = "";
    setStatus(
      form,
      SELECTORS.uploadFormStatus,
      `${clones.length} file${clones.length === 1 ? "" : "s"} added. Enter a complete Maven path for each file.`,
    );
  } catch {
    setStatus(form, SELECTORS.uploadFormStatus, "Could not add the selected files to the queue.");
  }
}

function responseMatchesTarget(responseUrl: string, target: URL): boolean {
  if (responseUrl.length === 0) {
    return false;
  }
  try {
    const response = new URL(responseUrl, window.location.href);
    return (
      response.origin === window.location.origin &&
      response.pathname === target.pathname &&
      response.search.length === 0 &&
      response.hash.length === 0
    );
  } catch {
    return false;
  }
}

function sendMavenPut(
  file: File,
  target: URL,
  csrfToken: string,
  item: HTMLLIElement,
  active: ActiveUpload,
): Promise<XhrOutcome> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    active.xhr = xhr;
    let settled = false;
    const finish = (outcome: XhrOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (active.xhr === xhr) {
        active.xhr = null;
      }
      resolve(outcome);
    };

    xhr.upload.addEventListener("progress", (event) => {
      const progress = item.querySelector<HTMLProgressElement>(SELECTORS.uploadProgress);
      if (progress === null) {
        return;
      }
      if (event.lengthComputable && event.total > 0) {
        const percent = Math.min(100, Math.floor((event.loaded / event.total) * 100));
        progress.value = percent;
        setUploadStatus(
          item,
          percent >= 100
            ? "All bytes sent; waiting for the server's publish response…"
            : `Uploading: ${percent}% (${formatFileSize(event.loaded)} of ${formatFileSize(event.total)}).`,
        );
      } else {
        setUploadStatus(item, `Uploading ${formatFileSize(event.loaded)}…`);
      }
    });
    xhr.addEventListener("load", () => {
      finish({
        kind: "response",
        status: xhr.status,
        matchesTarget: responseMatchesTarget(xhr.responseURL, target),
      });
    });
    xhr.addEventListener("abort", () => {
      finish({ kind: active.cancelRequested ? "aborted" : "network_error" });
    });
    xhr.addEventListener("error", () => finish({ kind: "network_error" }));
    xhr.addEventListener("timeout", () => finish({ kind: "network_error" }));

    try {
      xhr.open("PUT", target.href, true);
      xhr.setRequestHeader("Accept", "text/plain, */*");
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-CSRF-Token", csrfToken);
      xhr.send(file);
    } catch {
      finish({ kind: "setup_error" });
    }
  });
}

async function reconcileInterruptedUpload(
  form: HTMLFormElement,
  item: HTMLLIElement,
  repositoryId: string,
  path: string,
  before: FileSnapshot,
  reason: InterruptionReason,
): Promise<ReconciliationKind> {
  setUploadStatus(item, "Checking the current visible file ETag…");
  const after = await readFileSnapshot(repositoryId, path);
  const kind = compareSnapshots(before, after);
  item.dataset.uploadState = reason === "cancellation" ? "cancelled" : "interrupted";
  setUploadResult(item, reconciliationMessage(kind, before, reason));
  if (reason === "cancellation") {
    setStatus(
      form,
      SELECTORS.uploadCancelStatus,
      "The ETag check reports current visible state; it does not perform or claim rollback.",
    );
  }
  return kind;
}

async function uploadOneFile(
  form: HTMLFormElement,
  item: HTMLLIElement,
  file: File,
  repositorySlug: string,
  repositoryId: string,
  path: string,
): Promise<void> {
  const cancelButton = item.querySelector<HTMLButtonElement>(SELECTORS.uploadCancel);
  const progress = item.querySelector<HTMLProgressElement>(SELECTORS.uploadProgress);
  const pathInput = item.querySelector<HTMLInputElement>(SELECTORS.uploadPath);
  if (cancelButton === null || progress === null || pathInput === null) {
    item.dataset.uploadState = "failed";
    setUploadResult(item, "Upload controls are unavailable. Reload the page before retrying.");
    return;
  }

  const active: ActiveUpload = {
    cancelRequested: false,
    snapshotAbort: new AbortController(),
    xhr: null,
  };
  activeUploads.set(item, active);
  item.dataset.uploadState = "uploading";
  progress.value = 0;
  const unlockPath = lockControls([pathInput]);
  cancelButton.disabled = false;
  const priorResult = item.querySelector<HTMLElement>(SELECTORS.uploadResult);
  if (priorResult !== null) {
    priorResult.textContent = "";
    priorResult.hidden = true;
  }

  try {
    const target = createSameOriginMavenUrl(repositorySlug, path);
    setUploadStatus(item, "Checking the current file ETag…");
    const before = await readFileSnapshot(repositoryId, path, active.snapshotAbort.signal);
    if (active.cancelRequested) {
      await reconcileInterruptedUpload(form, item, repositoryId, path, before, "cancellation");
      return;
    }

    setUploadStatus(item, "Preparing the authenticated upload…");
    let csrfToken: string | null;
    try {
      csrfToken = await getSessionCsrfToken();
    } catch {
      csrfToken = null;
    }
    if (active.cancelRequested) {
      await reconcileInterruptedUpload(form, item, repositoryId, path, before, "cancellation");
      return;
    }
    if (csrfToken === null) {
      item.dataset.uploadState = "failed";
      setUploadStatus(item, "Upload was not sent because the browser session is unavailable.");
      setUploadResult(item, "Sign in again before uploading this file.");
      return;
    }

    setUploadStatus(item, "Uploading; the file is not published until the server confirms it…");
    const outcome = await sendMavenPut(file, target, csrfToken, item, active);
    if (
      outcome.kind === "response" &&
      outcome.matchesTarget &&
      (outcome.status === 201 || outcome.status === 204)
    ) {
      item.dataset.uploadState = "succeeded";
      progress.value = 100;
      setUploadStatus(item, `Server confirmed publication with HTTP ${outcome.status}.`);
      setUploadResult(item, "Published.");
      return;
    }

    if (active.cancelRequested || outcome.kind === "aborted") {
      await reconcileInterruptedUpload(form, item, repositoryId, path, before, "cancellation");
      return;
    }
    if (outcome.kind === "network_error" || outcome.kind === "setup_error") {
      if (outcome.kind === "network_error") {
        await reconcileInterruptedUpload(
          form,
          item,
          repositoryId,
          path,
          before,
          "network interruption",
        );
        return;
      }
      item.dataset.uploadState = "failed";
      setUploadStatus(item, "The browser could not start the upload request.");
      setUploadResult(item, "No accepted 201 or 204 response was received.");
      return;
    }
    if (
      outcome.kind === "response" &&
      (!outcome.matchesTarget ||
        outcome.status >= 500 ||
        outcome.status < 200 ||
        (outcome.status >= 200 && outcome.status < 300))
    ) {
      await reconcileInterruptedUpload(form, item, repositoryId, path, before, "server response");
      return;
    }

    const status = outcome.kind === "response" ? outcome.status : 0;
    item.dataset.uploadState = "failed";
    setUploadStatus(item, `Server did not confirm publication (HTTP ${status}).`);
    setUploadResult(item, `Upload failed with HTTP ${status}; no success was reported.`);
  } catch {
    item.dataset.uploadState = "failed";
    setUploadStatus(item, "Upload could not be completed.");
    setUploadResult(item, "Check this file's current state before retrying.");
  } finally {
    active.snapshotAbort.abort();
    activeUploads.delete(item);
    cancelButton.disabled = true;
    unlockPath();
  }
}

function cancelUploadItem(form: HTMLFormElement, item: HTMLLIElement): void {
  const active = activeUploads.get(item);
  const button = item.querySelector<HTMLButtonElement>(SELECTORS.uploadCancel);
  if (active === undefined || active.cancelRequested || button === null) {
    return;
  }
  active.cancelRequested = true;
  button.disabled = true;
  setUploadStatus(item, "Cancellation requested; checking whether the visible file state changed…");
  setStatus(form, SELECTORS.uploadCancelStatus, "Cancellation requested for this file.");
  active.snapshotAbort.abort();
  active.xhr?.abort();
}

function isRetryState(state: string | undefined): boolean {
  return state === "failed" || state === "cancelled" || state === "interrupted";
}

async function submitUploadQueue(form: HTMLFormElement): Promise<void> {
  const repositorySelect = form.querySelector<HTMLSelectElement>(SELECTORS.uploadRepository);
  const fileInput = form.querySelector<HTMLInputElement>(SELECTORS.uploadFiles);
  const addButton = form.querySelector<HTMLButtonElement>(SELECTORS.uploadAddFiles);
  const startButton = form.querySelector<HTMLButtonElement>(SELECTORS.uploadStart);
  const queue = form.querySelector<HTMLOListElement>(SELECTORS.uploadQueue);
  if (
    repositorySelect === null ||
    fileInput === null ||
    addButton === null ||
    startButton === null ||
    queue === null
  ) {
    setStatus(form, SELECTORS.uploadFormStatus, "The upload form is incomplete. Reload the page.");
    return;
  }

  const selectedOption = repositorySelect.selectedOptions.item(0);
  const repositorySlug = selectedOption?.value ?? "";
  const repositoryId = selectedOption?.dataset.repositoryId ?? "";
  if (!REPOSITORY_SLUG_PATTERN.test(repositorySlug) || !REPOSITORY_ID_PATTERN.test(repositoryId)) {
    setStatus(form, SELECTORS.uploadFormStatus, "Choose an available repository.");
    return;
  }

  const items = Array.from(queue.querySelectorAll<HTMLLIElement>(SELECTORS.uploadItem));
  const candidates = items.filter(
    (item) => item.dataset.uploadState === "queued" || isRetryState(item.dataset.uploadState),
  );
  if (candidates.length === 0) {
    setStatus(form, SELECTORS.uploadFormStatus, "Add files to the queue before uploading.");
    return;
  }
  if (
    candidates.some((item) => isRetryState(item.dataset.uploadState)) &&
    !window.confirm(
      "Some previous uploads did not receive a final 201 or 204 response. Review their ETag checks before retrying. Continue with these files?",
    )
  ) {
    return;
  }

  const prepared: Array<{
    readonly item: HTMLLIElement;
    readonly file: File;
    readonly path: string;
  }> = [];
  for (const item of candidates) {
    const file = queuedFiles.get(item);
    const pathInput = item.querySelector<HTMLInputElement>(SELECTORS.uploadPath);
    if (file === undefined || pathInput === null) {
      setUploadStatus(item, "This queued file is unavailable. Add it to the queue again.");
      item.dataset.uploadState = "failed";
      continue;
    }
    try {
      const canonicalPath = parseDecodedLogicalPath(pathInput.value);
      canonicalPathToUrlPath(canonicalPath);
      pathInput.setCustomValidity("");
      pathInput.removeAttribute("aria-invalid");
      prepared.push({ item, file, path: canonicalPath });
    } catch {
      pathInput.setCustomValidity("Enter a complete canonical Maven path for this file.");
      pathInput.setAttribute("aria-invalid", "true");
      setUploadStatus(item, "Enter a valid full repository-relative Maven path.");
      setStatus(
        form,
        SELECTORS.uploadFormStatus,
        "Correct every file path before starting the queue.",
      );
    }
  }
  if (prepared.length !== candidates.length) {
    return;
  }

  const unlock = beginSubmission(form);
  if (unlock === null) {
    return;
  }
  const unlockGlobalControls = lockControls([repositorySelect, fileInput, addButton]);
  setStatus(form, SELECTORS.uploadCancelStatus, "");
  setStatus(form, SELECTORS.uploadFormStatus, `Uploading ${prepared.length} file(s) in order…`);

  let succeeded = 0;
  let failed = 0;
  let interrupted = 0;
  try {
    for (const entry of prepared) {
      await uploadOneFile(form, entry.item, entry.file, repositorySlug, repositoryId, entry.path);
      const state = entry.item.dataset.uploadState;
      if (state === "succeeded") {
        succeeded += 1;
      } else if (state === "cancelled" || state === "interrupted") {
        interrupted += 1;
      } else {
        failed += 1;
      }
    }
    setStatus(
      form,
      SELECTORS.uploadFormStatus,
      `Queue finished: ${succeeded} published, ${failed} failed, ${interrupted} interrupted. Review each file result.`,
    );
  } finally {
    unlockGlobalControls();
    unlock();
  }
}

function initUploadForms(): void {
  for (const element of document.querySelectorAll(SELECTORS.uploadForm)) {
    if (!(element instanceof HTMLFormElement) || initializedForms.has(element)) {
      continue;
    }
    initializedForms.add(element);

    const addButton = element.querySelector<HTMLButtonElement>(SELECTORS.uploadAddFiles);
    addButton?.addEventListener("click", (event) => {
      event.preventDefault();
      addSelectedFiles(element);
    });

    element.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) {
        return;
      }
      const button = event.target.closest<HTMLButtonElement>(SELECTORS.uploadCancel);
      const item = button?.closest<HTMLLIElement>(SELECTORS.uploadItem);
      if (button !== null && item !== null && item !== undefined && element.contains(button)) {
        event.preventDefault();
        cancelUploadItem(element, item);
      }
    });

    element.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitUploadQueue(element);
    });
  }
}

function initUploadDialogs(): void {
  for (const element of document.querySelectorAll(SELECTORS.uploadDialog)) {
    if (!(element instanceof HTMLDialogElement)) {
      continue;
    }
    const dialog = element;
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (event: PointerEvent): boolean => {
        const rect = dialog.getBoundingClientRect();
        return (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        );
      };
      dialog.addEventListener("pointerdown", (event) => {
        pressedOutside = isOutside(event);
      });
      dialog.addEventListener("pointerup", (event) => {
        if (pressedOutside && isOutside(event) && dialog.open) dialog.close();
        pressedOutside = false;
      });
    }
  }

  for (const element of document.querySelectorAll(SELECTORS.uploadOpen)) {
    if (!(element instanceof HTMLButtonElement) || initializedUploadOpeners.has(element)) {
      continue;
    }
    initializedUploadOpeners.add(element);
    element.addEventListener("click", () => {
      const dialogId = element.getAttribute("aria-controls");
      const dialog = dialogId === null ? null : document.getElementById(dialogId);
      if (!(dialog instanceof HTMLDialogElement)) {
        return;
      }
      const form = dialog.querySelector<HTMLFormElement>(SELECTORS.uploadForm);
      const repository = form?.querySelector<HTMLSelectElement>(SELECTORS.uploadRepository);
      const requestedSlug = element.dataset.uploadRepository;
      if (!(form instanceof HTMLFormElement) || !(repository instanceof HTMLSelectElement)) {
        return;
      }
      if (requestedSlug !== undefined) {
        const option = Array.from(repository.options).find(
          (candidate) => candidate.value === requestedSlug,
        );
        if (option === undefined) {
          return;
        }
        repository.value = option.value;
      }
      showModalWithInvoker(dialog, element);
    });
  }
}

/** Attaches repository, token, and raw Maven upload controls to the SSR management pages. */
export function initManagementForms(): void {
  initRepositoryForms();
  initTokenForms();
  initUploadDialogs();
  initUploadForms();
}
