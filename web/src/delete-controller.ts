import { apiFetch } from "./session-controller";

const SELECTORS = {
  trigger: "[data-delete-file]",
  dialog: "[data-delete-dialog]",
  path: "[data-delete-path]",
  etag: "[data-delete-etag]",
  confirm: "[data-confirm-file-delete]",
  cancel: "[data-cancel-file-delete]",
  status: "[data-delete-status]",
} as const;

const REPOSITORY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const FILE_ETAG_PATTERN = /^"[0-9a-f]{64}"$/u;
const MAX_PATH_BYTES = 1_024;
const MAX_SEGMENT_BYTES = 255;
const MAX_PATH_SEGMENTS = 32;
const textEncoder = new TextEncoder();

const initializedTriggers = new WeakSet<HTMLButtonElement>();

function isCanonicalDeletePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("\\") ||
    value.includes("%") ||
    textEncoder.encode(value).byteLength > MAX_PATH_BYTES ||
    Array.from(value).some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 31 || (codePoint >= 127 && codePoint <= 159);
    })
  ) {
    return false;
  }
  const segments = value.split("/");
  return (
    segments.length <= MAX_PATH_SEGMENTS &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== ".." &&
        textEncoder.encode(segment).byteLength <= MAX_SEGMENT_BYTES,
    )
  );
}

function findRequiredElement<T extends Element>(
  dialog: HTMLDialogElement,
  selector: string,
  elementType: { new (): T },
): T | null {
  const element = dialog.querySelector(selector);
  return element instanceof elementType ? element : null;
}

function deleteStatus(status: HTMLElement, message: string): void {
  status.textContent = message;
}

function initTrigger(trigger: HTMLButtonElement): void {
  if (initializedTriggers.has(trigger)) {
    return;
  }
  const dialog = trigger
    .closest(".file-actions")
    ?.querySelector<HTMLDialogElement>(SELECTORS.dialog);
  if (!dialog) {
    return;
  }
  const path = findRequiredElement(dialog, SELECTORS.path, HTMLElement);
  const etag = findRequiredElement(dialog, SELECTORS.etag, HTMLElement);
  const confirm = findRequiredElement(dialog, SELECTORS.confirm, HTMLButtonElement);
  const cancel = findRequiredElement(dialog, SELECTORS.cancel, HTMLButtonElement);
  const status = findRequiredElement(dialog, SELECTORS.status, HTMLElement);
  if (!path || !etag || !confirm || !cancel || !status) {
    return;
  }

  initializedTriggers.add(trigger);
  trigger.type = "button";
  confirm.type = "button";
  cancel.type = "button";

  trigger.addEventListener("click", (event) => {
    event.preventDefault();
    deleteStatus(status, "");
    confirm.disabled = false;
    if (!dialog.open) {
      dialog.showModal();
    }
    cancel.focus();
  });

  cancel.addEventListener("click", () => {
    if (dialog.open) {
      dialog.close();
    }
  });

  confirm.addEventListener("click", () => {
    void confirmDelete();
  });

  const confirmDelete = async (): Promise<void> => {
    if (!dialog.open || confirm.disabled) {
      return;
    }
    const repositoryId = dialog.dataset.deleteRepositoryId ?? "";
    const filePath = path.textContent ?? "";
    const fileEtag = etag.textContent ?? "";
    if (
      !REPOSITORY_ID_PATTERN.test(repositoryId) ||
      !isCanonicalDeletePath(filePath) ||
      !FILE_ETAG_PATTERN.test(fileEtag)
    ) {
      deleteStatus(status, "This delete request is invalid. Reload the page and try again.");
      return;
    }

    confirm.disabled = true;
    dialog.setAttribute("aria-busy", "true");
    deleteStatus(status, "Deleting the exact file…");
    const endpoint = `/api/v1/repositories/${repositoryId}/files?path=${encodeURIComponent(filePath)}`;
    let deleted = false;
    try {
      const response = await apiFetch(endpoint, {
        method: "DELETE",
        headers: {
          Accept: "application/json",
          "If-Match": fileEtag,
        },
      });
      switch (response.status) {
        case 204:
          deleted = true;
          trigger.disabled = true;
          trigger.textContent = "File deleted";
          deleteStatus(status, `Deleted ${filePath}.`);
          return;
        case 403:
          deleteStatus(status, "Your identity cannot delete this file. Nothing was deleted.");
          break;
        case 404:
          deleteStatus(
            status,
            "The file was not found. No deletion was confirmed; reload before retrying.",
          );
          break;
        case 412:
          deleteStatus(
            status,
            "The file changed after this page loaded. Nothing was deleted; reload and review the current ETag.",
          );
          break;
        case 401:
          deleteStatus(
            status,
            "Your session is no longer valid. Sign in again before retrying; no deletion was confirmed.",
          );
          break;
        default:
          deleteStatus(
            status,
            `The service did not confirm deletion (HTTP ${response.status}). Check the file before retrying.`,
          );
      }
    } catch {
      deleteStatus(
        status,
        "The delete result could not be confirmed. Check the current file before retrying.",
      );
    } finally {
      dialog.removeAttribute("aria-busy");
      confirm.disabled = deleted;
    }
  };
}

/** Initializes exact-file confirmation dialogs on browsable file pages. */
export function initFileDelete(): void {
  for (const element of document.querySelectorAll(SELECTORS.trigger)) {
    if (element instanceof HTMLButtonElement) {
      initTrigger(element);
    }
  }
}
