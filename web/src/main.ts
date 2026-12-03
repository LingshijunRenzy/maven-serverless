import { initFileDelete } from "./delete-controller";
import { initManagementForms } from "./management-controller";
import { initSessionForms } from "./session-controller";

type Theme = "light" | "dark";

const THEME_STORAGE_KEY = "maven-serverless-theme-v1";
const COPY_STATUS_SELECTOR = "[data-copy-status]";
const root = document.documentElement;
root.dataset.runtime = "ready";

function isTheme(value: string | null): value is Theme {
  return value === "light" || value === "dark";
}

function readStoredTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(value) ? value : null;
  } catch {
    return null;
  }
}

function storeTheme(theme: Theme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Theme changes still apply for this page when storage is unavailable.
  }
}

const themeToggles: HTMLButtonElement[] = [];
for (const element of document.querySelectorAll("[data-theme-toggle]")) {
  if (element instanceof HTMLButtonElement) {
    themeToggles.push(element);
  }
}

const systemTheme =
  typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
const serverTheme = root.dataset.theme ?? null;
let savedTheme = readStoredTheme();
let activeTheme: Theme =
  savedTheme ?? (systemTheme?.matches ? "dark" : isTheme(serverTheme) ? serverTheme : "light");

function applyTheme(theme: Theme): void {
  activeTheme = theme;
  root.dataset.theme = theme;

  for (const toggle of themeToggles) {
    toggle.type = "button";
    toggle.setAttribute("aria-pressed", String(theme === "dark"));

    const hasAccessibleName =
      toggle.getAttribute("aria-label")?.trim() ||
      toggle.getAttribute("aria-labelledby")?.trim() ||
      toggle.textContent?.trim();
    if (!hasAccessibleName) {
      toggle.setAttribute("aria-label", "Dark theme");
    }
  }
}

applyTheme(activeTheme);

for (const toggle of themeToggles) {
  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    const nextTheme: Theme = activeTheme === "dark" ? "light" : "dark";
    savedTheme = nextTheme;
    storeTheme(nextTheme);
    applyTheme(nextTheme);
  });
}

systemTheme?.addEventListener("change", (event) => {
  if (savedTheme === null) {
    applyTheme(event.matches ? "dark" : "light");
  }
});

function createCopyStatus(): HTMLElement {
  const status = document.createElement("p");
  status.dataset.copyStatus = "";
  status.dataset.copyGenerated = "";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("aria-atomic", "true");
  (document.body ?? root).append(status);
  return status;
}

let generatedCopyStatus: HTMLElement | null = null;

function findCopyStatus(button: HTMLButtonElement): HTMLElement {
  const describedBy = button.getAttribute("aria-describedby");
  if (describedBy) {
    for (const id of describedBy.split(/\s+/u)) {
      const candidate = document.getElementById(id);
      if (candidate instanceof HTMLElement && candidate.matches(COPY_STATUS_SELECTOR)) {
        return candidate;
      }
    }
  }

  let ancestor: Element | null = button;
  while (ancestor) {
    if (ancestor instanceof HTMLElement && ancestor.matches(COPY_STATUS_SELECTOR)) {
      return ancestor;
    }
    const localStatus = ancestor.querySelector<HTMLElement>(COPY_STATUS_SELECTOR);
    if (localStatus) {
      return localStatus;
    }
    ancestor = ancestor.parentElement;
  }

  const pageStatus = document.querySelector<HTMLElement>(COPY_STATUS_SELECTOR);
  if (pageStatus) {
    return pageStatus;
  }

  generatedCopyStatus ??= createCopyStatus();
  return generatedCopyStatus;
}

function prepareCopyStatus(status: HTMLElement): void {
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

function readCopyText(button: HTMLButtonElement): string | null {
  const targetId = button.getAttribute("data-copy-target");
  if (targetId !== null) {
    const target = document.getElementById(targetId);
    if (!target || target === button) {
      return null;
    }
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    ) {
      return target.value;
    }
    return target.textContent ?? "";
  }

  return button.getAttribute("data-copy-text");
}

async function copyText(button: HTMLButtonElement, status: HTMLElement): Promise<void> {
  const text = readCopyText(button);
  if (text === null || text.length === 0) {
    status.textContent = "Copy failed. Select the text and copy it manually.";
    return;
  }

  try {
    const clipboard = navigator.clipboard;
    if (!clipboard || typeof clipboard.writeText !== "function") {
      status.textContent = "Copy failed. Select the text and copy it manually.";
      return;
    }

    await clipboard.writeText(text);
    status.textContent = "Copied.";
  } catch {
    status.textContent = "Copy failed. Select the text and copy it manually.";
  }
}

for (const element of document.querySelectorAll("[data-copy]")) {
  if (!(element instanceof HTMLButtonElement)) {
    continue;
  }

  const button = element;
  button.type = "button";
  const hasAccessibleName =
    button.getAttribute("aria-label")?.trim() ||
    button.getAttribute("aria-labelledby")?.trim() ||
    button.textContent?.trim();
  if (!hasAccessibleName) {
    button.setAttribute("aria-label", "Copy");
  }

  const status = findCopyStatus(button);
  prepareCopyStatus(status);

  button.addEventListener("click", (event) => {
    event.preventDefault();
    void copyText(button, status);
  });
}

initSessionForms();
initManagementForms();
initFileDelete();
