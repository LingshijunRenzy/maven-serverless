const LOGIN_FORM_SELECTOR = "[data-login-form]";
const SETUP_FORM_SELECTOR = "[data-setup-form]";
const FORM_STATUS_SELECTOR = "[data-form-status]";
const SESSION_PATH = "/api/v1/session";
const BOOTSTRAP_PATH = "/api/v1/bootstrap";
const ADMIN_PATH = "/admin/repositories";
const UPLOAD_PATH = "/upload";
const SETUP_DISMISS_PATH = "/login";
const ANONYMOUS_PATH = "/";
const SESSION_REFRESH_MARGIN_MS = 30_000;
const MAX_STATUS_MESSAGE_LENGTH = 240;
const TOKEN_ID_PATTERN = /^t_[A-Za-z0-9_-]{16}$/u;
const TOKEN_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const SESSION_NAVIGATION_SELECTOR = "[data-session-navigation]";
const SESSION_SIGN_IN_SELECTOR = "[data-session-sign-in]";
const SESSION_SIGN_OUT_SELECTOR = "[data-session-sign-out]";
const SESSION_STATUS_SELECTOR = "[data-session-status]";
const SESSION_SERVICE_SELECTOR = "[data-session-service]";
const SESSION_ADMIN_SELECTOR = "[data-session-admin]";
const MANAGE_TABLE_SELECTOR = ".manage-table";
const SIGN_OUT_FAILURE_MESSAGE =
  "Sign out was not confirmed. Your session remains active; try again.";

type SessionRole = "admin" | "service";

interface SessionIdentity {
  readonly tokenId: string;
  readonly role: SessionRole;
}

interface SessionSnapshot {
  readonly identity: SessionIdentity | null;
  readonly csrfToken: string | null;
  readonly expiresAt: number | null;
}

interface LoginResponse extends SessionSnapshot {
  readonly identity: SessionIdentity;
  readonly csrfToken: string;
  readonly expiresAt: number;
}

interface SetupToken {
  readonly tokenId: string;
  readonly secret: string;
}

let csrfToken: string | null = null;
let csrfExpiresAt: number | null = null;
let sessionIdentity: SessionIdentity | null = null;
let sessionRevision = 0;
let pendingSessionRefresh: Promise<void> | null = null;

const initializedLoginForms = new WeakSet<HTMLFormElement>();
const initializedSetupForms = new WeakSet<HTMLFormElement>();
const submittingForms = new WeakSet<HTMLFormElement>();
const initializedSessionNavigation = new WeakSet<HTMLElement>();
const submittingSessionActions = new WeakSet<HTMLButtonElement>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseIdentity(value: unknown): SessionIdentity | null {
  if (!isRecord(value)) {
    return null;
  }
  const tokenId = value.tokenId;
  const role = value.role;
  if (
    typeof tokenId !== "string" ||
    !TOKEN_ID_PATTERN.test(tokenId) ||
    (role !== "admin" && role !== "service")
  ) {
    return null;
  }
  return { tokenId, role };
}

function parseSessionSnapshot(value: unknown): SessionSnapshot | null {
  if (!isRecord(value) || !("identity" in value)) {
    return null;
  }

  let identity: SessionIdentity | null;
  if (value.identity === null) {
    identity = null;
  } else {
    identity = parseIdentity(value.identity);
    if (identity === null) {
      return null;
    }
  }

  const rawCsrfToken = value.csrfToken;
  const rawExpiresAt = value.expiresAt;
  if (rawCsrfToken === null && rawExpiresAt === null) {
    return { identity, csrfToken: null, expiresAt: null };
  }
  if (
    typeof rawCsrfToken !== "string" ||
    !CSRF_TOKEN_PATTERN.test(rawCsrfToken) ||
    !isSafeTimestamp(rawExpiresAt) ||
    identity === null
  ) {
    return null;
  }
  return { identity, csrfToken: rawCsrfToken, expiresAt: rawExpiresAt };
}

function parseLoginResponse(value: unknown): LoginResponse | null {
  const snapshot = parseSessionSnapshot(value);
  if (
    snapshot === null ||
    snapshot.identity === null ||
    snapshot.csrfToken === null ||
    snapshot.expiresAt === null ||
    snapshot.expiresAt <= Date.now()
  ) {
    return null;
  }
  return {
    identity: snapshot.identity,
    csrfToken: snapshot.csrfToken,
    expiresAt: snapshot.expiresAt,
  };
}

function parseSetupToken(value: unknown): SetupToken | null {
  if (!isRecord(value) || value.installed !== true || !isRecord(value.token)) {
    return null;
  }
  const tokenId = value.token.tokenId;
  const secret = value.token.secret;
  if (
    typeof tokenId !== "string" ||
    !TOKEN_ID_PATTERN.test(tokenId) ||
    typeof secret !== "string" ||
    !TOKEN_SECRET_PATTERN.test(secret) ||
    value.token.role !== "admin"
  ) {
    return null;
  }
  return { tokenId, secret };
}

async function readJson(response: Response): Promise<unknown | null> {
  try {
    const value: unknown = await response.json();
    return value;
  } catch {
    return null;
  }
}

function sanitizeStatusMessage(message: string): string {
  let safeMessage = "";
  for (const character of message) {
    const codePoint = character.codePointAt(0) ?? 0;
    safeMessage += codePoint <= 31 || (codePoint >= 127 && codePoint <= 159) ? " " : character;
  }
  return safeMessage.replace(/\s+/gu, " ").trim().slice(0, MAX_STATUS_MESSAGE_LENGTH);
}

function readApiError(payload: unknown): string | null {
  if (!isRecord(payload) || !isRecord(payload.error)) {
    return null;
  }
  const message = payload.error.message;
  if (typeof message !== "string") {
    return null;
  }
  const sanitized = sanitizeStatusMessage(message);
  return sanitized.length > 0 ? sanitized : null;
}

function responseFailureMessage(response: Response, payload: unknown): string {
  return readApiError(payload) ?? `Request failed with HTTP ${response.status}.`;
}

function getStatusElement(form: HTMLFormElement): HTMLElement {
  let status = form.querySelector<HTMLElement>(FORM_STATUS_SELECTOR);
  if (status === null) {
    status = document.createElement("p");
    status.dataset.formStatus = "";
    form.append(status);
  }
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.setAttribute("aria-atomic", "true");
  return status;
}

function setFormStatus(form: HTMLFormElement, message: string): void {
  getStatusElement(form).textContent = sanitizeStatusMessage(message);
}

function getInput(form: HTMLFormElement, name: string): HTMLInputElement | null {
  const input = form.querySelector(`input[name="${name}"]`);
  return input instanceof HTMLInputElement ? input : null;
}

function clearPasswordInputs(form: HTMLFormElement): void {
  for (const input of form.querySelectorAll<HTMLInputElement>('input[type="password"]')) {
    input.value = "";
  }
}

function lockForm(form: HTMLFormElement): () => void {
  const wasBusy = form.getAttribute("aria-busy");
  const submitters: Array<{ element: HTMLButtonElement | HTMLInputElement; disabled: boolean }> =
    [];
  for (const element of form.querySelectorAll("button[type='submit'], input[type='submit']")) {
    if (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) {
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
  };
}

function setSessionStatus(navigation: HTMLElement, message: string): void {
  const status = navigation.querySelector(SESSION_STATUS_SELECTOR);
  if (!(status instanceof HTMLElement)) {
    return;
  }
  status.textContent = sanitizeStatusMessage(message);
  status.hidden = message.length === 0;
}

function renderSessionNavigation(identity: SessionIdentity | null): void {
  for (const element of document.querySelectorAll(SESSION_NAVIGATION_SELECTOR)) {
    if (!(element instanceof HTMLElement)) {
      continue;
    }
    const authenticated = identity !== null;
    const signIn = element.querySelector(SESSION_SIGN_IN_SELECTOR);
    const signOut = element.querySelector(SESSION_SIGN_OUT_SELECTOR);
    if (signIn instanceof HTMLElement) {
      signIn.hidden = authenticated;
    }
    if (signOut instanceof HTMLButtonElement) {
      signOut.hidden = !authenticated;
    }
    for (const serviceItem of element.querySelectorAll(SESSION_SERVICE_SELECTOR)) {
      if (serviceItem instanceof HTMLElement) {
        serviceItem.hidden = !authenticated;
      }
    }
    for (const adminItem of element.querySelectorAll(SESSION_ADMIN_SELECTOR)) {
      if (adminItem instanceof HTMLElement) {
        adminItem.hidden = identity?.role !== "admin";
      }
    }
    if (authenticated) {
      setSessionStatus(element, "");
    }
  }
}

function installSession(identity: SessionIdentity, token: string, expiresAt: number): void {
  sessionRevision += 1;
  sessionIdentity = identity;
  csrfToken = token;
  csrfExpiresAt = expiresAt;
  renderSessionNavigation(identity);
}

function clearCsrfToken(): void {
  sessionRevision += 1;
  csrfToken = null;
  csrfExpiresAt = null;
}

function clearSession(): void {
  sessionRevision += 1;
  sessionIdentity = null;
  csrfToken = null;
  csrfExpiresAt = null;
  renderSessionNavigation(null);
}

function hasFreshCsrfToken(): boolean {
  return (
    sessionIdentity !== null &&
    csrfToken !== null &&
    csrfExpiresAt !== null &&
    csrfExpiresAt > Date.now() + SESSION_REFRESH_MARGIN_MS
  );
}

async function refreshSession(): Promise<void> {
  if (pendingSessionRefresh !== null) {
    return pendingSessionRefresh;
  }

  const revisionAtStart = sessionRevision;
  const refresh = (async () => {
    try {
      const response = await fetch(SESSION_PATH, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { Accept: "application/json" },
      });
      if (revisionAtStart !== sessionRevision) {
        return;
      }
      if (!response.ok) {
        clearSession();
        return;
      }

      const snapshot = parseSessionSnapshot(await readJson(response));
      if (revisionAtStart !== sessionRevision) {
        return;
      }
      if (
        snapshot === null ||
        snapshot.identity === null ||
        snapshot.csrfToken === null ||
        snapshot.expiresAt === null ||
        snapshot.expiresAt <= Date.now()
      ) {
        clearSession();
        return;
      }
      installSession(snapshot.identity, snapshot.csrfToken, snapshot.expiresAt);
    } catch {
      if (revisionAtStart === sessionRevision) {
        clearSession();
      }
    }
  })();

  pendingSessionRefresh = refresh;
  try {
    await refresh;
  } finally {
    if (pendingSessionRefresh === refresh) {
      pendingSessionRefresh = null;
    }
  }
}

function isSafeMethod(method: string): boolean {
  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

function assertSameOriginApiUrl(url: URL): URL {
  if (
    url.origin !== window.location.origin ||
    (url.pathname !== "/api/v1" && !url.pathname.startsWith("/api/v1/")) ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new TypeError("API requests must target this origin's /api/v1 endpoint.");
  }
  for (const name of url.searchParams.keys()) {
    if (/^(authorization|csrf|csrfToken|password|secret|session|token)$/iu.test(name)) {
      throw new TypeError("Credentials and session values cannot be sent in a URL.");
    }
  }
  return url;
}

function isSessionEstablishmentRequest(method: string, url: URL): boolean {
  return method === "POST" && (url.pathname === SESSION_PATH || url.pathname === BOOTSTRAP_PATH);
}

/** Returns the session CSRF token, refreshing it from the no-store session endpoint when needed. */
export async function getSessionCsrfToken(): Promise<string | null> {
  if (!hasFreshCsrfToken()) {
    await refreshSession();
  }
  return csrfToken !== null && csrfExpiresAt !== null && csrfExpiresAt > Date.now()
    ? csrfToken
    : null;
}

/** Performs a same-origin, no-store API request and adds the in-memory CSRF token to writes. */
export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const options = init ?? {};
  const url = assertSameOriginApiUrl(new URL(input, window.location.href));
  const method = (options.method ?? "GET").toUpperCase();
  const needsCsrf = !isSafeMethod(method) && !isSessionEstablishmentRequest(method, url);

  const headers = new Headers(options.headers);
  headers.delete("X-CSRF-Token");
  if (typeof FormData !== "undefined" && options.body instanceof FormData) {
    headers.delete("Content-Type");
  }
  if (needsCsrf) {
    const token = await getSessionCsrfToken();
    if (token !== null) {
      headers.set("X-CSRF-Token", token);
    }
  }

  const revisionAtDispatch = sessionRevision;
  const response = await fetch(input, {
    ...options,
    headers,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
  });
  if (response.status === 401) {
    if (revisionAtDispatch === sessionRevision) {
      clearSession();
    }
  } else if (
    method === "DELETE" &&
    url.pathname === SESSION_PATH &&
    response.status === 204 &&
    revisionAtDispatch === sessionRevision
  ) {
    clearCsrfToken();
  }
  return response;
}

async function submitLogin(form: HTMLFormElement): Promise<void> {
  if (submittingForms.has(form)) {
    return;
  }
  submittingForms.add(form);
  const unlock = lockForm(form);
  const tokenIdInput = getInput(form, "tokenId");
  const secretInput = getInput(form, "secret");
  const tokenId = tokenIdInput?.value.trim() ?? "";
  let secret = secretInput?.value ?? "";
  clearPasswordInputs(form);
  setFormStatus(form, "Signing in…");

  try {
    if (tokenId.length === 0 || secret.length === 0) {
      setFormStatus(form, "Enter both a token ID and secret.");
      return;
    }

    const response = await fetch(SESSION_PATH, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tokenId, secret }),
    });
    const payload = await readJson(response);
    if (!response.ok) {
      setFormStatus(form, responseFailureMessage(response, payload));
      return;
    }

    const login = parseLoginResponse(payload);
    if (login === null) {
      setFormStatus(form, "The service returned an invalid sign-in response.");
      return;
    }

    installSession(login.identity, login.csrfToken, login.expiresAt);
    window.location.assign(login.identity.role === "admin" ? ADMIN_PATH : UPLOAD_PATH);
  } catch {
    setFormStatus(form, "Could not reach the service. Check the connection and try again.");
  } finally {
    secret = "";
    clearPasswordInputs(form);
    unlock();
    submittingForms.delete(form);
  }
}

async function submitLogout(button: HTMLButtonElement): Promise<void> {
  if (submittingSessionActions.has(button)) {
    return;
  }
  submittingSessionActions.add(button);
  const wasDisabled = button.disabled;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  const navigation = button.closest(SESSION_NAVIGATION_SELECTOR);
  if (navigation instanceof HTMLElement) {
    setSessionStatus(navigation, "Signing out…");
  }

  try {
    const response = await apiFetch(SESSION_PATH, {
      method: "DELETE",
      headers: { Accept: "application/json" },
    });
    if (response.status === 401) {
      if (navigation instanceof HTMLElement) {
        setSessionStatus(navigation, "Your session has expired. Sign in again.");
      }
      window.location.assign(SETUP_DISMISS_PATH);
      return;
    }
    if (response.status !== 204) {
      if (navigation instanceof HTMLElement) {
        setSessionStatus(navigation, SIGN_OUT_FAILURE_MESSAGE);
      }
      return;
    }

    clearSession();
    if (navigation instanceof HTMLElement) {
      setSessionStatus(navigation, "Signed out.");
    }
    window.location.assign(ANONYMOUS_PATH);
  } catch {
    if (navigation instanceof HTMLElement) {
      setSessionStatus(navigation, SIGN_OUT_FAILURE_MESSAGE);
    }
  } finally {
    button.disabled = wasDisabled;
    button.removeAttribute("aria-busy");
    submittingSessionActions.delete(button);
  }
}

function uniqueId(base: string): string {
  let candidate = base;
  let suffix = 1;
  while (document.getElementById(candidate) !== null) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

async function copyCredential(value: HTMLElement, status: HTMLElement): Promise<void> {
  const text = value.textContent ?? "";
  if (text.length === 0) {
    status.textContent = "Copy failed. Select the value and copy it manually.";
    return;
  }
  try {
    const clipboard = navigator.clipboard;
    if (typeof clipboard?.writeText !== "function") {
      throw new Error("Clipboard is unavailable");
    }
    await clipboard.writeText(text);
    status.textContent = "Copied.";
  } catch {
    status.textContent = "Copy failed. Select the value and copy it manually.";
  }
}

function createSetupCredentialField(
  name: "token-id" | "token-secret",
  labelText: string,
  valueText: string,
  copyStatus: HTMLElement,
): { readonly container: HTMLDivElement; readonly value: HTMLElement } {
  const container = document.createElement("div");
  const label = document.createElement("p");
  label.textContent = labelText;

  const value = document.createElement("code");
  value.id = uniqueId(`setup-issued-${name}`);
  value.textContent = valueText;

  const copyButton = document.createElement("button");
  copyButton.type = "button";
  copyButton.dataset.copy = "";
  copyButton.dataset.copyTarget = value.id;
  copyButton.textContent = `Copy ${labelText.toLowerCase()}`;
  copyButton.addEventListener("click", () => {
    void copyCredential(value, copyStatus);
  });

  container.append(label, value, copyButton);
  return { container, value };
}

function showSetupToken(form: HTMLFormElement, token: SetupToken): void {
  const result = document.createElement("section");
  result.dataset.setupResult = "";
  result.className = "form-card";

  const heading = document.createElement("h2");
  heading.id = uniqueId("setup-issued-heading");
  heading.textContent = "Save the administrator token";
  result.setAttribute("aria-labelledby", heading.id);

  const guidance = document.createElement("p");
  guidance.textContent = "This token secret is shown once. Copy it before continuing to sign in.";

  const copyStatus = document.createElement("p");
  copyStatus.dataset.copyStatus = "";
  copyStatus.setAttribute("role", "status");
  copyStatus.setAttribute("aria-live", "polite");
  copyStatus.setAttribute("aria-atomic", "true");

  const tokenIdField = createSetupCredentialField(
    "token-id",
    "Token ID",
    token.tokenId,
    copyStatus,
  );
  const tokenSecretField = createSetupCredentialField(
    "token-secret",
    "Token secret",
    token.secret,
    copyStatus,
  );

  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.dataset.setupDismiss = "";
  dismiss.className = "button button-primary";
  dismiss.textContent = "I have saved the token; continue to sign in";
  dismiss.addEventListener("click", () => {
    tokenIdField.value.textContent = "";
    tokenSecretField.value.textContent = "";
    result.remove();
    window.location.assign(SETUP_DISMISS_PATH);
  });

  result.append(
    heading,
    guidance,
    tokenIdField.container,
    tokenSecretField.container,
    copyStatus,
    dismiss,
  );
  form.hidden = true;
  form.after(result);
}

async function submitSetup(form: HTMLFormElement): Promise<void> {
  if (submittingForms.has(form)) {
    return;
  }
  submittingForms.add(form);
  const unlock = lockForm(form);
  const secretInput = getInput(form, "secret");
  let secret = secretInput?.value ?? "";
  clearPasswordInputs(form);
  setFormStatus(form, "Initializing service…");

  try {
    if (secret.length === 0) {
      setFormStatus(form, "Enter the bootstrap secret.");
      return;
    }

    const response = await fetch(BOOTSTRAP_PATH, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ secret }),
    });
    const payload = await readJson(response);
    if (!response.ok) {
      setFormStatus(form, responseFailureMessage(response, payload));
      return;
    }

    const token = parseSetupToken(payload);
    if (token === null) {
      setFormStatus(form, "The service returned an invalid setup response.");
      return;
    }

    clearSession();
    showSetupToken(form, token);
  } catch {
    setFormStatus(form, "Could not reach the service. Check the connection and try again.");
  } finally {
    secret = "";
    clearPasswordInputs(form);
    unlock();
    submittingForms.delete(form);
  }
}

function initializeSessionNavigation(): void {
  for (const element of document.querySelectorAll(SESSION_NAVIGATION_SELECTOR)) {
    if (!(element instanceof HTMLElement) || initializedSessionNavigation.has(element)) {
      continue;
    }
    initializedSessionNavigation.add(element);
    const signOut = element.querySelector(SESSION_SIGN_OUT_SELECTOR);
    if (signOut instanceof HTMLButtonElement) {
      signOut.addEventListener("click", () => {
        void submitLogout(signOut);
      });
    }
  }

  renderSessionNavigation(null);
  void refreshSession();
}

function initializeManageTables(): void {
  for (const element of document.querySelectorAll(MANAGE_TABLE_SELECTOR)) {
    if (!(element instanceof HTMLElement)) {
      continue;
    }
    if (!element.hasAttribute("tabindex")) {
      element.tabIndex = 0;
    }
    if (!element.hasAttribute("role")) {
      element.setAttribute("role", "region");
    }
    if (
      element.getAttribute("aria-label") === null &&
      element.getAttribute("aria-labelledby") === null
    ) {
      const caption = element.querySelector("caption")?.textContent?.trim();
      element.setAttribute(
        "aria-label",
        caption === undefined || caption.length === 0 ? "Management table" : caption,
      );
    }
  }
}

/** Attaches the login and one-time setup flows to the server-rendered forms. */
export function initSessionForms(): void {
  initializeSessionNavigation();
  initializeManageTables();

  for (const element of document.querySelectorAll(LOGIN_FORM_SELECTOR)) {
    if (!(element instanceof HTMLFormElement) || initializedLoginForms.has(element)) {
      continue;
    }
    initializedLoginForms.add(element);
    element.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitLogin(element);
    });
  }

  for (const element of document.querySelectorAll(SETUP_FORM_SELECTOR)) {
    if (!(element instanceof HTMLFormElement) || initializedSetupForms.has(element)) {
      continue;
    }
    initializedSetupForms.add(element);
    element.addEventListener("submit", (event) => {
      event.preventDefault();
      void submitSetup(element);
    });
  }
}
