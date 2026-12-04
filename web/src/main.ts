import { initFileDelete } from "./delete-controller";
import { initManagementForms } from "./management-controller";
import { initSessionForms } from "./session-controller";

type Theme = "light" | "dark";

const THEME_STORAGE_KEY = "maven-serverless-theme-v1";
const COPY_STATUS_SELECTOR = "[data-copy-status]";
const CONTENT_NAVIGATION_SELECTOR = "[data-content-navigation]";
const WORKSPACE_CONTENT_SELECTOR = "[data-workspace-content]";
const initializedCodeTabs = new WeakSet<HTMLElement>();
const initializedLocalTimes = new WeakSet<HTMLTimeElement>();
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
    toggle.setAttribute(
      "aria-label",
      theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
    );
    toggle.title = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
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

const initializedCopyButtons = new WeakSet<HTMLButtonElement>();

function initCopyButtons(): void {
  for (const element of document.querySelectorAll("[data-copy]")) {
    if (!(element instanceof HTMLButtonElement) || initializedCopyButtons.has(element)) {
      continue;
    }

    const button = element;
    initializedCopyButtons.add(button);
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
}

function initCodeTabs(): void {
  for (const element of document.querySelectorAll<HTMLElement>("[data-code-tabs]")) {
    if (initializedCodeTabs.has(element)) {
      continue;
    }
    initializedCodeTabs.add(element);
    const tabs = Array.from(element.querySelectorAll<HTMLButtonElement>("[data-code-tab]"));
    const panels = Array.from(element.querySelectorAll<HTMLElement>("[data-code-panel]"));
    const activate = (name: string, focus = false): void => {
      for (const tab of tabs) {
        const selected = tab.dataset.codeTab === name;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
        if (selected && focus) {
          tab.focus();
        }
      }
      for (const panel of panels) {
        panel.hidden = panel.dataset.codePanel !== name;
      }
    };

    for (const tab of tabs) {
      tab.addEventListener("click", () => {
        const name = tab.dataset.codeTab;
        if (name !== undefined) {
          activate(name);
        }
      });
      tab.addEventListener("keydown", (event) => {
        const currentIndex = tabs.indexOf(tab);
        let nextIndex = currentIndex;
        if (event.key === "ArrowRight") {
          nextIndex = (currentIndex + 1) % tabs.length;
        } else if (event.key === "ArrowLeft") {
          nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
        } else if (event.key === "Home") {
          nextIndex = 0;
        } else if (event.key === "End") {
          nextIndex = tabs.length - 1;
        } else {
          return;
        }
        event.preventDefault();
        const next = tabs[nextIndex];
        const name = next?.dataset.codeTab;
        if (name !== undefined) {
          activate(name, true);
        }
      });
    }
  }
}

function initLocalTimes(): void {
  const formatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  for (const element of document.querySelectorAll<HTMLTimeElement>("[data-local-time]")) {
    if (initializedLocalTimes.has(element)) {
      continue;
    }
    initializedLocalTimes.add(element);
    const milliseconds = Number(element.dataset.localTime);
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
      continue;
    }
    const date = new Date(milliseconds);
    if (Number.isNaN(date.getTime())) {
      continue;
    }
    element.textContent = formatter.format(date);
    element.title = date.toString();
  }
}

function initializeDynamicContent(): void {
  initCopyButtons();
  initCodeTabs();
  initLocalTimes();
  initManagementForms();
  initFileDelete();
}

function shouldHandleContentNavigation(
  event: MouseEvent,
  link: HTMLAnchorElement,
  url: URL,
): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    link.target === "" &&
    !link.hasAttribute("download") &&
    url.origin === window.location.origin &&
    url.pathname !== "/login" &&
    url.pathname !== "/setup"
  );
}

let contentRequestId = 0;
let contentRequestController: AbortController | null = null;

function hasUnfinishedUpload(): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-upload-item]")).some(
    (item) => item.dataset.uploadState !== "succeeded",
  );
}

async function navigateContent(
  url: URL,
  updateHistory: boolean,
  scrollTarget: number | null = null,
): Promise<void> {
  const currentWorkspace = document.querySelector<HTMLElement>(WORKSPACE_CONTENT_SELECTOR);
  if (currentWorkspace === null) {
    window.location.assign(url.href);
    return;
  }

  contentRequestController?.abort();
  const requestController = new AbortController();
  contentRequestController = requestController;
  contentRequestId += 1;
  const requestId = contentRequestId;
  currentWorkspace.setAttribute("aria-busy", "true");
  if (updateHistory) {
    const currentHistoryState =
      typeof window.history.state === "object" && window.history.state !== null
        ? window.history.state
        : {};
    window.history.replaceState(
      { ...currentHistoryState, scrollY: window.scrollY },
      "",
      window.location.href,
    );
  }
  try {
    const response = await fetch(url.href, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "text/html" },
      signal: requestController.signal,
    });
    const finalUrl = new URL(response.url);
    if (
      !response.ok ||
      finalUrl.origin !== window.location.origin ||
      finalUrl.pathname === "/login" ||
      finalUrl.pathname === "/setup"
    ) {
      window.location.assign(finalUrl.href);
      return;
    }

    const documentText = await response.text();
    if (requestId !== contentRequestId) {
      return;
    }
    const nextDocument = new DOMParser().parseFromString(documentText, "text/html");
    const nextWorkspace = nextDocument.querySelector<HTMLElement>(WORKSPACE_CONTENT_SELECTOR);
    if (nextWorkspace === null) {
      window.location.assign(finalUrl.href);
      return;
    }

    if (updateHistory) {
      window.history.pushState({ contentNavigation: true, scrollY: 0 }, "", finalUrl.href);
    }
    currentWorkspace.replaceWith(nextWorkspace);
    const activeNavigationHref = nextDocument
      .querySelector<HTMLAnchorElement>(".workspace-navigation a[aria-current='page']")
      ?.getAttribute("href");
    for (const link of document.querySelectorAll<HTMLAnchorElement>(
      ".workspace-navigation a[data-content-navigation]",
    )) {
      if (link.getAttribute("href") === activeNavigationHref) {
        link.setAttribute("aria-current", "page");
      } else {
        link.removeAttribute("aria-current");
      }
    }
    document.title = nextDocument.title;
    initializeDynamicContent();
    nextWorkspace.focus({ preventScroll: true });
    window.scrollTo({ top: scrollTarget ?? 0, behavior: "auto" });
  } catch {
    if (requestController.signal.aborted) {
      return;
    }
    window.location.assign(url.href);
  } finally {
    if (requestId === contentRequestId) {
      contentRequestController = null;
      document.querySelector<HTMLElement>(WORKSPACE_CONTENT_SELECTOR)?.removeAttribute("aria-busy");
    }
  }
}

document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) {
    return;
  }
  const link = event.target.closest<HTMLAnchorElement>(CONTENT_NAVIGATION_SELECTOR);
  if (link === null) {
    return;
  }
  const url = new URL(link.href, window.location.href);
  if (!shouldHandleContentNavigation(event, link, url)) {
    return;
  }
  event.preventDefault();
  if (
    url.pathname === window.location.pathname &&
    url.search === window.location.search &&
    url.hash === window.location.hash
  ) {
    return;
  }
  if (
    hasUnfinishedUpload() &&
    !window.confirm("Leaving this repository will discard the current upload queue. Continue?")
  ) {
    return;
  }
  void navigateContent(url, true);
});

window.addEventListener("popstate", () => {
  const scrollY =
    typeof window.history.state?.scrollY === "number" ? window.history.state.scrollY : 0;
  void navigateContent(new URL(window.location.href), false, scrollY);
});

initCopyButtons();
initCodeTabs();
initLocalTimes();
initSessionForms();
initManagementForms();
initFileDelete();
