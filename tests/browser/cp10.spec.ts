import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";

import {
  assertNoCredentialPersistence,
  authenticatedFetch,
  bootstrapSecret,
  browsePath,
  crossOriginImagePath,
  expectPlainHttpError,
  mavenPath,
  nonce,
  openContext,
  origin,
  type RepositoryDocument,
  runDirectory,
  type SeededState,
  seedBrowserState,
} from "./support";

const DELETE_UI = {
  trigger: "[data-delete-file]",
  dialog: "[data-delete-dialog]",
  path: "[data-delete-path]",
  etag: "[data-delete-etag]",
  confirm: "[data-confirm-file-delete]",
  cancel: "[data-cancel-file-delete]",
  status: "[data-delete-status]",
} as const;

const RESPONSIVE_VIEWPORTS = [
  { label: "375px", width: 375, height: 812 },
  { label: "768px", width: 768, height: 900 },
  { label: "1440px", width: 1_440, height: 1_000 },
] as const;

let seeded: SeededState;
const openBrowserContexts = new Set<BrowserContext>();

test.beforeAll(async ({ browser, request }) => {
  seeded = await seedBrowserState(browser, request);
});

test.afterEach(async () => {
  await Promise.all(
    [...openBrowserContexts].map((context) => context.close().catch(() => undefined)),
  );
  openBrowserContexts.clear();
});

function trackContext(context: BrowserContext): BrowserContext {
  openBrowserContexts.add(context);
  return context;
}

async function contextWithState(
  browser: Browser,
  state: SeededState["adminStorageState"],
  viewport = { width: 1_440, height: 1_000 },
) {
  const opened = await openContext(browser, state, viewport);
  trackContext(opened.context);
  return opened;
}

function repositoryRow(page: Page, slug: string) {
  return page.locator("[data-repository-edit]").filter({ hasText: slug });
}

function configuredTokenRow(page: Page, label: string) {
  return page.locator("tr").filter({ hasText: label });
}

async function expectNavigationTargets(page: Page): Promise<void> {
  const targets = await page
    .getByRole("navigation", { name: "Primary navigation" })
    .locator("a, button")
    .evaluateAll((elements) =>
      elements
        .filter((element) => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== "none" && rect.width > 0 && rect.height > 0;
        })
        .map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            name: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
            width: rect.width,
            height: rect.height,
          };
        }),
    );

  expect(targets.length).toBeGreaterThan(0);
  for (const target of targets) {
    expect(target.width, `${target.name} width`).toBeGreaterThanOrEqual(44);
    expect(target.height, `${target.name} height`).toBeGreaterThanOrEqual(44);
  }
}

async function expectKeyboardScrollableManageTable(page: Page, name: string): Promise<void> {
  const region = page.getByRole("region", { name });
  await expect(region).toHaveAttribute("tabindex", "0");
  const dimensions = await region.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  if (dimensions.scrollWidth <= dimensions.clientWidth) {
    return;
  }

  await region.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => region.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
}

async function expectStickyActionReachable(action: Locator): Promise<void> {
  const staysVisibleInTable = await action.evaluate((element) => {
    const tableWrapper = element.closest(".manage-table");
    if (!(tableWrapper instanceof HTMLElement)) {
      return false;
    }
    const actionRect = element.getBoundingClientRect();
    const wrapperRect = tableWrapper.getBoundingClientRect();
    return actionRect.left >= wrapperRect.left && actionRect.right <= wrapperRect.right;
  });
  expect(staysVisibleInTable).toBe(true);
  await action.scrollIntoViewIfNeeded();
  await expect(action).toBeVisible();
  await expect(action).toBeInViewport();
}

async function createFreshServiceStorageState(
  browser: Browser,
  adminPage: Page,
): Promise<SeededState["serviceStorageState"]> {
  const issued = await authenticatedFetch<{
    readonly token: { readonly tokenId: string };
    readonly secret: string;
  }>(adminPage, "/api/v1/tokens", {
    method: "POST",
    body: {
      label: `responsive service ${nonce}`,
      role: "service",
      expiresInDays: 1,
      grants: [
        {
          repositoryId: seeded.repositoryId,
          prefix: "com/acme",
          capability: "read",
        },
        {
          repositoryId: seeded.repositoryId,
          prefix: "com/acme",
          capability: "deploy",
        },
      ],
    },
  });
  expect(issued.status).toBe(201);

  const context = trackContext(await browser.newContext());
  const page = await context.newPage();
  await page.goto(`${origin}/login`);
  const login = await page.request.post(`${origin}/api/v1/session`, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Origin: origin,
    },
    data: {
      tokenId: issued.body.token.tokenId,
      secret: issued.body.secret,
    },
  });
  expect(login.status()).toBe(200);
  const storageState = await page.request.storageState();
  await context.close();
  return storageState;
}

test("real bootstrap and session APIs issue, reload, and invalidate opaque sessions", async ({
  browser,
}) => {
  const context = trackContext(await browser.newContext());
  const page = await context.newPage();
  await page.goto(`${origin}/login`);

  const login = await page.request.post(`${origin}/api/v1/session`, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Origin: origin,
    },
    data: seeded.admin,
  });
  expect(login.status()).toBe(200);
  const loginPayload = (await login.json()) as {
    identity: { tokenId: string; role: string };
    csrfToken: string;
    expiresAt: number;
  };
  expect(loginPayload.identity.tokenId).toBe(seeded.admin.tokenId);
  expect(loginPayload.identity.role).toBe("admin");
  expect(loginPayload.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(loginPayload.expiresAt).toBeGreaterThan(Date.now());
  expect(
    (await page.request.storageState()).cookies.some(({ name }) => name.includes("maven_session")),
  ).toBe(true);

  const reloaded = await page.request.get(`${origin}/api/v1/session`);
  expect(reloaded.status()).toBe(200);
  const reloadedPayload = (await reloaded.json()) as {
    identity: { tokenId: string };
    csrfToken: string;
  };
  expect(reloadedPayload.identity.tokenId).toBe(seeded.admin.tokenId);
  expect(reloadedPayload.csrfToken).toBe(loginPayload.csrfToken);

  const logout = await page.request.delete(`${origin}/api/v1/session`, {
    headers: {
      Origin: origin,
      "X-CSRF-Token": loginPayload.csrfToken,
    },
  });
  expect(logout.status()).toBe(204);
  const afterLogout = await page.request.get(`${origin}/api/v1/session`);
  expect(afterLogout.status()).toBe(401);
  await context.close();
});

test("setup form reports the initialized state without a credential URL", async ({ browser }) => {
  const context = trackContext(await browser.newContext());
  const page = await context.newPage();
  const navigatedUrls: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      navigatedUrls.push(frame.url());
    }
  });

  await page.goto(`${origin}/setup`);
  await page.locator("#bootstrap-secret").fill(bootstrapSecret);
  await page.getByRole("button", { name: "Initialize service" }).click();
  await expect(page.locator("[data-form-status]")).toContainText(/already initialized/i);
  expect(new URL(page.url()).pathname).toBe("/setup");
  await assertNoCredentialPersistence(
    page,
    [bootstrapSecret, seeded.admin.secret, seeded.service.secret],
    navigatedUrls,
  );
  await context.close();
});

test("login form creates an opaque session and redirects to admin", async ({ browser }) => {
  const context = trackContext(await browser.newContext());
  const page = await context.newPage();
  const navigatedUrls: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      navigatedUrls.push(frame.url());
    }
  });
  let loginSecretClearedBeforeNavigation = false;
  await page.route("**/api/v1/session", async (route) => {
    if (route.request().method() === "POST") {
      await expect(page.locator("#token-secret")).toHaveValue("");
      loginSecretClearedBeforeNavigation = true;
    }
    await route.continue();
  });
  await page.goto(`${origin}/login`);
  await page.locator("#token-id").fill(seeded.admin.tokenId);
  await page.locator("#token-secret").fill(seeded.admin.secret);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/admin\/repositories$/u);
  expect(loginSecretClearedBeforeNavigation).toBe(true);
  await assertNoCredentialPersistence(
    page,
    [bootstrapSecret, seeded.admin.secret, seeded.service.secret],
    navigatedUrls,
  );
  await context.close();
});

test("login then logout updates shared navigation without persisting session values", async ({
  browser,
}) => {
  const context = trackContext(await browser.newContext());
  const page = await context.newPage();
  const navigatedUrls: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      navigatedUrls.push(frame.url());
    }
  });

  await page.goto(`${origin}/login`);
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);

  await page.locator("#token-id").fill(seeded.admin.tokenId);
  await page.locator("#token-secret").fill(seeded.admin.secret);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/admin\/repositories$/u);

  const session = await page.request.get(`${origin}/api/v1/session`);
  expect(session.status()).toBe(200);
  const sessionPayload = (await session.json()) as {
    csrfToken: string;
  };
  expect(sessionPayload.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  await expect(page.getByRole("link", { name: "Sign in" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();

  let failedOnce = false;
  await page.route("**/api/v1/session", async (route) => {
    if (route.request().method() === "DELETE" && !failedOnce) {
      failedOnce = true;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            message: "logout\u0000<script>session must remain active</script>",
          },
        }),
      });
      return;
    }
    await route.continue();
  });

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.locator("[data-session-status]")).toHaveText(
    "Sign out was not confirmed. Your session remains active; try again.",
  );
  await expect(page.getByRole("button", { name: "Sign out" })).toBeEnabled();
  await expect(page.getByRole("link", { name: "Sign in" })).toBeHidden();
  expect(new URL(page.url()).pathname).toBe("/admin/repositories");
  await page.unroute("**/api/v1/session");

  const logoutRequestPromise = page.waitForRequest(
    (request) => request.method() === "DELETE" && request.url() === `${origin}/api/v1/session`,
  );
  const logoutResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" && response.url() === `${origin}/api/v1/session`,
  );
  await page.getByRole("button", { name: "Sign out" }).click();
  const logoutRequest = await logoutRequestPromise;
  const logoutResponse = await logoutResponsePromise;
  expect(logoutRequest.headers()["x-csrf-token"]).toBe(sessionPayload.csrfToken);
  expect(new URL(logoutRequest.url()).search).toBe("");
  expect(logoutResponse.status()).toBe(204);

  await expect(page).toHaveURL(`${origin}/`);
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  const renderedPage = await page.locator("body").innerHTML();
  expect(renderedPage).not.toContain(sessionPayload.csrfToken);
  expect(renderedPage).not.toContain(seeded.admin.tokenId);
  await assertNoCredentialPersistence(
    page,
    [seeded.admin.secret, seeded.admin.tokenId, sessionPayload.csrfToken],
    navigatedUrls,
  );
  await context.close();
});

test("repository admin page creates, edits with revision conflict, and archives", async ({
  browser,
}) => {
  const first = await contextWithState(browser, seeded.adminStorageState);
  const second = await contextWithState(browser, seeded.adminStorageState);
  const page = first.page;
  const concurrentPage = second.page;
  const slug = `ui-repo-${nonce}`;

  await page.goto(`${origin}/admin/repositories`);
  await page.locator("#repository-slug").fill(slug);
  await page.locator("#repository-display-name").fill(`UI repository ${nonce}`);
  await page.locator("#repository-visibility").selectOption("private");
  await page.locator("#repository-version-policy").selectOption("mixed");
  await page.getByRole("button", { name: "Create repository" }).click();
  await expect(page.locator("[data-repository-create-status]")).toContainText(
    /Repository created/i,
  );
  await page.reload();

  const row = repositoryRow(page, slug);
  await expect(row).toBeVisible();
  const uiRepositoryId = (await row.getAttribute("data-repository-id")) ?? "";
  expect(uiRepositoryId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  const createdDocument = await authenticatedFetch<RepositoryDocument>(
    page,
    `/api/v1/repositories/${uiRepositoryId}`,
  );
  expect(createdDocument.status).toBe(200);

  await concurrentPage.goto(`${origin}/admin/repositories`);
  await page
    .locator(`[data-repository-edit]:has-text("${slug}") [data-repository-redeploy]`)
    .check();
  await page
    .locator(`[data-repository-edit]:has-text("${slug}") [data-repository-save-form]`)
    .getByRole("button", { name: "Save changes" })
    .click();
  await expect(
    page.locator(`[data-repository-edit]:has-text("${slug}") [data-repository-save-status]`),
  ).toContainText(/saved/i);

  const current = await authenticatedFetch<RepositoryDocument>(
    concurrentPage,
    `/api/v1/repositories/${createdDocument.body.id}`,
  );
  expect(current.status).toBe(200);
  const externalPatch = await authenticatedFetch<RepositoryDocument>(
    concurrentPage,
    `/api/v1/repositories/${createdDocument.body.id}`,
    {
      method: "PATCH",
      headers: {
        "If-Match": current.body.etag,
      },
      body: {
        visibility: "private",
        versionPolicy: "mixed",
        allowRedeploy: false,
        status: "active",
      },
    },
  );
  expect(externalPatch.status).toBe(200);

  const staleRow = repositoryRow(page, slug);
  await staleRow.locator("[data-repository-redeploy]").check();
  await staleRow.getByRole("button", { name: "Save changes" }).click();
  await expect(staleRow.locator("[data-repository-save-status]")).toContainText(
    /changed since this page loaded/i,
  );

  await page.reload();
  const archiveRow = repositoryRow(page, slug);
  await archiveRow.locator("[data-repository-status]").selectOption("archived");
  await archiveRow.getByRole("button", { name: "Save changes" }).click();
  await expect(archiveRow.locator("[data-repository-save-status]")).toContainText(/saved/i);
  await page.reload();
  await expect(repositoryRow(page, slug).locator("[data-repository-status]")).toHaveValue(
    "archived",
  );

  await first.context.close();
  await second.context.close();
});

test("token admin page issues a scoped token once and revokes it", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const label = `UI token ${nonce}`;
  const navigatedUrls: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      navigatedUrls.push(frame.url());
    }
  });

  await page.goto(`${origin}/admin/tokens`);
  await page.locator("#token-label").fill(label);
  await page.locator("[data-token-role]").selectOption("service");
  for (const capability of ["read", "deploy", "delete"] as const) {
    await page.getByRole("button", { name: "Add repository grant" }).click();
    const grant = page.locator("[data-token-grant-row]").last();
    await grant.locator("[data-token-grant-repository]").selectOption(seeded.repositoryId);
    await grant.locator("[data-token-grant-prefix]").fill("com/acme");
    await grant.locator("[data-token-grant-capability]").selectOption(capability);
  }
  await page.getByRole("button", { name: "Issue token" }).click();
  await expect(page.locator("[data-token-form-status]")).toContainText(/Token issued/i);
  const issuedSecret = await page.locator("[data-token-secret]").textContent();
  expect(issuedSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);

  await page.reload();
  const tokenRow = configuredTokenRow(page, label);
  await expect(tokenRow).toBeVisible();
  const tokenId = (await tokenRow.locator("code").first().textContent())?.trim() ?? "";
  expect(tokenId).toMatch(/^t_[A-Za-z0-9_-]{16}$/u);
  expect(await tokenRow.textContent()).not.toContain(issuedSecret ?? "");

  page.once("dialog", (dialog) => dialog.accept());
  await tokenRow.getByRole("button", { name: `Revoke token ${label}` }).click();
  await expect(tokenRow.locator("[data-token-revoke-status]")).toContainText(/Token revoked/i);
  await expect(tokenRow.getByRole("button", { name: `Revoke token ${label}` })).toBeDisabled();

  await assertNoCredentialPersistence(
    page,
    [bootstrapSecret, seeded.admin.secret, seeded.service.secret, issuedSecret ?? ""],
    navigatedUrls,
  );
  await context.close();
});

test("audit page paginates sanitized management events", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}/admin/repositories`);

  for (let index = 0; index < 55; index += 1) {
    const result = await authenticatedFetch<RepositoryDocument>(page, "/api/v1/repositories", {
      method: "POST",
      body: {
        slug: `audit-${nonce}-${index}`,
        displayName: `Audit ${index}`,
        visibility: "private",
        versionPolicy: "mixed",
        allowRedeploy: false,
      },
    });
    expect(result.status).toBe(201);
  }

  await page.goto(`${origin}/admin/audit`);
  const rows = page.locator("[data-audit-event]");
  await expect(rows).toHaveCount(50);
  const firstPageIds = await rows.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-audit-id")),
  );
  await expect(page.locator("[data-audit-cursor]")).toBeVisible();
  await page.locator("[data-audit-cursor]").click();
  const secondPageIds = await page
    .locator("[data-audit-event]")
    .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-audit-id")));
  expect(secondPageIds.length).toBeGreaterThan(0);
  expect(secondPageIds.some((id) => firstPageIds.includes(id))).toBe(false);
  await context.close();
});

test("scoped publisher sees the eligible upload UI", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.serviceStorageState);
  await page.goto(`${origin}/browse/${seeded.repositorySlug}/`);

  const trigger = page.getByRole("button", { name: "Upload here" });
  const dialog = page.locator("[data-upload-dialog]");
  await expect(trigger).toBeVisible();
  await expect(dialog).toBeHidden();
  await trigger.click();
  await expect(page.getByRole("heading", { name: "Upload here" })).toBeVisible();
  await expect(dialog).toBeVisible();
  const repository = dialog.locator("select[data-upload-repository]");
  await expect(repository).toBeDisabled();
  await expect(repository).toHaveValue(seeded.repositorySlug);
  await expect(repository.locator(`option[value="${seeded.repositorySlug}"]`)).toHaveText(
    /Browser .+ \(browser-[0-9a-f]{12}\)/u,
  );
  await expect(page.locator("[data-upload-files]")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Add selected files to queue" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Upload queued files" })).toBeEnabled();
  await page.getByRole("button", { name: "Close upload dialog" }).click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.getByRole("link", { name: "com", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/browse/${seeded.repositorySlug}/com/`);
  const nestedUpload = page.getByRole("button", { name: "Upload here" });
  await expect(nestedUpload).toBeVisible();
  expect(
    await nestedUpload.evaluate((element) =>
      element.parentElement?.classList.contains("repository-directory-footer"),
    ),
  ).toBe(true);
  await context.close();
});

test("upload queue reports progress, final 201 status, and a partial 409 outcome", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.serviceStorageState);
  await page.goto(`${origin}/upload`);
  await page.locator("[data-upload-repository]").selectOption(seeded.repositorySlug);
  await page.locator("[data-upload-files]").setInputFiles([
    {
      name: "created.jar",
      mimeType: "application/octet-stream",
      buffer: Buffer.from(`created-${nonce}-${"x".repeat(2 * 1_024 * 1_024)}`),
    },
    {
      name: "conflict.jar",
      mimeType: "application/octet-stream",
      buffer: Buffer.from(`conflict-${nonce}`),
    },
  ]);
  await page.getByRole("button", { name: "Add selected files to queue" }).click();

  const items = page.locator("[data-upload-item]");
  await expect(items).toHaveCount(2);
  await items.nth(0).locator("[data-upload-path]").fill(`com/acme/demo/1.1.0/demo-1.1.0.jar`);
  await items.nth(1).locator("[data-upload-path]").fill("com/acme/demo/1.0.0/demo-1.0.0.jar");

  const putStatuses: number[] = [];
  page.on("response", (response) => {
    if (response.request().method() === "PUT" && response.url().includes("/maven/")) {
      putStatuses.push(response.status());
    }
  });
  await page.getByRole("button", { name: "Upload queued files" }).click();
  await expect(items.nth(0)).toHaveAttribute("data-upload-state", "succeeded");
  await expect(items.nth(0).locator("[data-upload-progress]")).toHaveJSProperty("value", 100);
  await expect(items.nth(0).locator("[data-upload-result]")).toHaveText("Published.");
  await expect(items.nth(1)).toHaveAttribute("data-upload-state", "failed");
  expect(putStatuses).toEqual([201, 409]);
  await expect(page.locator("[data-upload-form-status]")).toContainText(
    "Queue finished: 1 published, 1 failed, 0 interrupted.",
  );
  await context.close();
});

test("cancelled upload checks the current ETag without claiming rollback", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.serviceStorageState);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 250,
    downloadThroughput: -1,
    uploadThroughput: 32 * 1_024,
  });

  await page.goto(`${origin}/upload`);
  await page.locator("[data-upload-repository]").selectOption(seeded.repositorySlug);
  await page.locator("[data-upload-files]").setInputFiles({
    name: "cancel.jar",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(1 * 1_024 * 1_024, 0x5a),
  });
  await page.getByRole("button", { name: "Add selected files to queue" }).click();
  const item = page.locator("[data-upload-item]").first();
  await item.locator("[data-upload-path]").fill("com/acme/cancel/1.0.0/cancel-1.0.0.jar");
  await page.getByRole("button", { name: "Upload queued files" }).click();
  await expect(item).toHaveAttribute("data-upload-state", "uploading");
  await expect(item.locator("[data-upload-cancel]")).toBeEnabled();
  await item.locator("[data-upload-cancel]").click();
  await expect(item).toHaveAttribute("data-upload-state", "cancelled");
  await expect(item.locator("[data-upload-result]")).toContainText(
    /does not prove rollback|does not claim rollback/i,
  );
  await expect(page.locator("[data-upload-cancel-status]")).toContainText(
    /does not perform or claim rollback/i,
  );
  await context.close();
});

test("directory timestamps and file workspace adapt to each viewport", async ({ browser }) => {
  for (const viewport of RESPONSIVE_VIEWPORTS) {
    const { context, page } = await contextWithState(browser, seeded.adminStorageState, viewport);
    await page.goto(`${origin}/browse/${seeded.repositorySlug}/`);
    const localTime = page.locator("[data-local-time]").first();
    await expect(localTime).toBeVisible();
    const milliseconds = await localTime.getAttribute("data-local-time");
    expect(milliseconds).toMatch(/^[0-9]+$/u);
    const expectedLocalTime = await page.evaluate(
      (value) =>
        new Intl.DateTimeFormat(undefined, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date(Number(value))),
      milliseconds,
    );
    await expect(localTime).toHaveText(expectedLocalTime);

    await page.goto(`${origin}${browsePath(seeded.repositorySlug, seeded.filePath)}`);
    const fileLayout = await page.locator(".file-workspace").evaluate((element) => {
      const columns = getComputedStyle(element)
        .gridTemplateColumns.split(" ")
        .filter((value) => value.length > 0);
      return {
        columns: columns.length,
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(fileLayout.columns).toBe(viewport.width <= 768 ? 1 : 2);
    expect(fileLayout.scrollWidth).toBeLessThanOrEqual(fileLayout.clientWidth);
    await context.close();
  }
});

test("browser download matches the server-projected SHA-256", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}${browsePath(seeded.repositorySlug, seeded.filePath)}`);
  await expect(page.getByText(seeded.fileSha256, { exact: true })).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download file" }).click();
  const download = await downloadPromise;
  const downloadPath = resolve(runDirectory, "downloads", download.suggestedFilename());
  await download.saveAs(downloadPath);
  const downloaded = await import("node:fs/promises").then(({ readFile }) =>
    readFile(downloadPath),
  );
  const digest = createHash("sha256").update(downloaded).digest("hex");
  expect(digest).toBe(seeded.fileSha256);
  expect(downloaded.equals(Buffer.from(seeded.fileBodyBase64, "base64"))).toBe(true);
  await context.close();
});

test("file delete shows path and ETag and requires explicit confirmation", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}${browsePath(seeded.repositorySlug, seeded.filePath)}`);
  await expect(page.locator(".home-workspace.file-workspace")).toBeVisible();
  await expect(page.locator(".details-panel > nav.breadcrumbs")).toBeVisible();
  await expect(page.locator(".details-panel .detail-card-heading > p.muted")).toHaveCount(0);
  await expect(page.locator(".details-panel > .detail-list")).toBeVisible();
  await expect(page.locator('nav[aria-label="Breadcrumb"] [aria-current="page"]')).toHaveText(
    seeded.filePath.split("/").at(-1) ?? "",
  );
  const metadataLayout = await page
    .locator(".details-panel > .detail-list > div")
    .first()
    .evaluate((row) => {
      const key = row.querySelector("dt");
      const value = row.querySelector("dd");
      if (!(key instanceof HTMLElement) || !(value instanceof HTMLElement)) {
        return null;
      }
      return {
        display: getComputedStyle(row).display,
        keyLeft: key.getBoundingClientRect().left,
        valueLeft: value.getBoundingClientRect().left,
      };
    });
  expect(metadataLayout?.display).toBe("grid");
  expect(metadataLayout?.valueLeft).toBeGreaterThan(metadataLayout?.keyLeft ?? 0);

  const actionLayout = await page.locator(".file-actions").evaluate((actions) => {
    const download = actions.querySelector("a");
    const remove = actions.querySelector("[data-delete-file]");
    if (!(download instanceof HTMLElement) || !(remove instanceof HTMLElement)) {
      return null;
    }
    return {
      justify: getComputedStyle(actions).justifyContent,
      downloadClass: download.className,
      removeClass: remove.className,
      downloadCenter:
        download.getBoundingClientRect().top + download.getBoundingClientRect().height / 2,
      removeCenter: remove.getBoundingClientRect().top + remove.getBoundingClientRect().height / 2,
    };
  });
  expect(actionLayout?.justify).toMatch(/^(?:flex-end|flow-end)$/u);
  expect(actionLayout?.downloadClass).toContain("button-info");
  expect(actionLayout?.removeClass).toContain("button-error");
  expect(
    Math.abs((actionLayout?.downloadCenter ?? 0) - (actionLayout?.removeCenter ?? 1)),
  ).toBeLessThan(2);
  const copy = page.getByRole("button", { name: /^Copy /u }).first();
  await expect(copy.locator("svg")).toBeVisible();
  await copy.hover();
  expect(await copy.evaluate((element) => getComputedStyle(element).position)).toBe("absolute");
  await expect(copy).toHaveCSS("opacity", "1");

  const expectedMarkup =
    "File delete confirmation must show the exact path and current ETag before explicit confirmation.";
  await expect(page.locator(DELETE_UI.trigger), expectedMarkup).toBeVisible();
  await page.locator(DELETE_UI.trigger).click();
  await expect(page.locator(DELETE_UI.dialog)).toBeVisible();
  await expect(page.locator(DELETE_UI.path)).toHaveText(seeded.filePath);
  await expect(page.locator(DELETE_UI.etag)).toHaveText(`"${seeded.fileSha256}"`);

  await page.locator(DELETE_UI.cancel).click();
  await expect(page.locator(DELETE_UI.dialog)).toBeHidden();
  expect(
    (
      await page.request.get(`${origin}${mavenPath(seeded.repositorySlug, seeded.filePath)}`)
    ).status(),
  ).toBe(200);

  await page.locator(DELETE_UI.trigger).click();
  await page.locator(DELETE_UI.confirm).click();
  await expect(page.locator(DELETE_UI.status)).toContainText(/deleted/i);
  const deleted = await page.request.get(
    `${origin}${mavenPath(seeded.repositorySlug, seeded.filePath)}`,
  );
  expect(deleted.status()).toBe(404);
  await context.close();
});

test("private tree projection hides ungranted siblings and HTTP misses stay plain", async ({
  browser,
}) => {
  const service = await contextWithState(browser, seeded.serviceStorageState);
  const anonymous = trackContext(await browser.newContext());
  const anonymousPage = await anonymous.newPage();

  await anonymousPage.goto(`${origin}/`);
  await expect(anonymousPage.getByText(seeded.repositorySlug, { exact: true })).toHaveCount(0);

  await service.page.goto(`${origin}${browsePath(seeded.repositorySlug, "com")}`);
  await expect(service.page.getByRole("link", { name: /acme/u })).toBeVisible();
  await expect(service.page.getByRole("link", { name: /acmecorp/u })).toHaveCount(0);

  const hiddenBrowse = await service.page.goto(
    `${origin}${browsePath(seeded.repositorySlug, "com/acmecorp/")}`,
  );
  expect(hiddenBrowse?.status()).toBe(404);
  await expect(service.page.getByRole("alert")).toContainText(/not found|unavailable/i);

  await expectPlainHttpError(
    await service.page.request.get(
      `${origin}${mavenPath(seeded.repositorySlug, seeded.siblingPath)}`,
    ),
    [401, 403],
  );
  await expectPlainHttpError(
    await service.page.request.get(
      `${origin}${mavenPath(seeded.repositorySlug, "com/acme/demo/1.0.0/missing.jar")}`,
    ),
    [404],
  );
  await expectPlainHttpError(
    await service.page.request.get(
      `${origin}/maven/missing-repository/com/acme/demo/1.0/not-a-file.jar`,
    ),
    [404],
  );

  await service.context.close();
  await anonymous.close();
});

test("CORP allows same-origin images and blocks the same-site cross-origin probe", async ({
  browser,
}) => {
  const service = await contextWithState(browser, seeded.serviceStorageState);
  const page = service.page;
  const privateImageUrl = `${origin}${mavenPath(seeded.repositorySlug, crossOriginImagePath)}`;

  const delivered = await page.request.get(privateImageUrl);
  expect(delivered.status()).toBe(200);
  expect(delivered.headers()["cross-origin-resource-policy"]).toBe("same-origin");

  await page.goto(`${origin}/`);
  const sameOrigin = await page.evaluate(
    async (url) =>
      new Promise<{ readonly loaded: boolean; readonly width: number; readonly height: number }>(
        (resolve) => {
          const image = new Image();
          image.addEventListener(
            "load",
            () =>
              resolve({
                loaded: true,
                width: image.naturalWidth,
                height: image.naturalHeight,
              }),
            { once: true },
          );
          image.addEventListener(
            "error",
            () =>
              resolve({ loaded: false, width: image.naturalWidth, height: image.naturalHeight }),
            { once: true },
          );
          image.src = url;
        },
      ),
    privateImageUrl,
  );
  expect(sameOrigin.loaded).toBe(true);
  expect(sameOrigin.width).toBe(1);
  expect(sameOrigin.height).toBe(1);

  const serviceOrigin = new URL(origin);
  const servicePort = Number(serviceOrigin.port);
  const attackPort = servicePort === 65_535 ? 65_534 : servicePort + 1;
  const attackOrigin = `${serviceOrigin.protocol}//${serviceOrigin.hostname}:${attackPort}`;
  await page.route(`${attackOrigin}/attack`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html><img id="probe" src="${privateImageUrl}">`,
    }),
  );
  await page.goto(`${attackOrigin}/attack`);
  const crossOrigin = await page.locator("#probe").evaluate(async (element) => {
    const image = element as HTMLImageElement;
    if (!image.complete) {
      await new Promise<void>((resolve) => {
        image.addEventListener("load", () => resolve(), { once: true });
        image.addEventListener("error", () => resolve(), { once: true });
      });
    }
    return {
      loaded: image.complete && image.naturalWidth > 0,
      width: image.naturalWidth,
      height: image.naturalHeight,
    };
  });
  expect(crossOrigin.loaded).toBe(false);
  expect(crossOrigin.width).toBe(0);
  expect(crossOrigin.height).toBe(0);

  await service.context.close();
});

test("revoked session page navigation redirects to sign in and accepts a valid admin", async ({
  browser,
}) => {
  const publisher = await contextWithState(browser, seeded.serviceStorageState);
  const administrator = await contextWithState(browser, seeded.adminStorageState);

  await publisher.page.goto(`${origin}/upload`);
  await expect(publisher.page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await administrator.page.goto(`${origin}/admin/tokens`);

  const revoke = await authenticatedFetch<{ readonly revoked: boolean }>(
    administrator.page,
    `/api/v1/tokens/${seeded.service.tokenId}/revoke`,
    { method: "POST" },
  );
  expect(revoke.status).toBe(204);

  await publisher.page.goto(`${origin}/upload`);
  await expect(publisher.page).toHaveURL(`${origin}/login`);
  await expect(publisher.page.getByRole("link", { name: "Sign in" })).toBeVisible();
  await expect(publisher.page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  expect((await publisher.page.request.get(`${origin}/api/v1/session`)).status()).toBe(401);

  await publisher.page.locator("#token-id").fill(seeded.admin.tokenId);
  await publisher.page.locator("#token-secret").fill(seeded.admin.secret);
  await publisher.page.getByRole("button", { name: "Sign in" }).click();
  await expect(publisher.page).toHaveURL(/\/admin\/repositories$/u);
  await expect(publisher.page.getByRole("button", { name: "Sign out" })).toBeVisible();
});

test("header is limited to session controls and uses an icon theme toggle", async ({ browser }) => {
  const anonymous = trackContext(await browser.newContext({ baseURL: origin }));
  const page = await anonymous.newPage();
  await page.goto(`${origin}/`);

  const header = page.locator("header.site-header");
  await expect(header.getByRole("link", { name: "Sign in" })).toBeVisible();
  await expect(header.getByRole("link", { name: "Repositories" })).toHaveCount(0);
  await expect(header.getByRole("navigation")).toHaveCount(0);
  const toggle = header.locator("[data-theme-toggle]");
  await expect(toggle).toBeVisible();
  await expect(toggle.locator("svg")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-label", /Switch to (dark|light) theme/u);
  await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "maven-serverless" })).toBeVisible();
  await expect(page.locator(".quickstart-panel")).toHaveCount(0);
  await expect(page.locator('link[rel="stylesheet"][href="/_site/theme.css"]')).toHaveCount(1);

  const initialPalette = await page.evaluate(() => {
    const styles = getComputedStyle(document.documentElement);
    return {
      brand: styles.getPropertyValue("--brand-color").trim(),
      accent: styles.getPropertyValue("--accent").trim(),
      page: styles.getPropertyValue("--page").trim(),
    };
  });
  expect(initialPalette.brand).toBe("#2563eb");
  expect(initialPalette.accent).toMatch(/^#[0-9a-f]{6}$/u);
  expect(initialPalette.page).toMatch(/^#[0-9a-f]{6}$/u);

  await toggle.click();
  const darkPalette = await page.evaluate(() => {
    const styles = getComputedStyle(document.documentElement);
    return {
      accent: styles.getPropertyValue("--accent").trim(),
      page: styles.getPropertyValue("--page").trim(),
    };
  });
  expect(darkPalette.accent).toMatch(/^#[0-9a-f]{6}$/u);
  expect(darkPalette.page).toMatch(/^#[0-9a-f]{6}$/u);
  expect(darkPalette.accent).not.toBe(initialPalette.accent);
  expect(darkPalette.page).not.toBe(initialPalette.page);
});

test("repository navigation updates only the workspace and keeps the page shell", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}/`);
  await page.evaluate(() => {
    Reflect.set(window, "__contentNavigationMarker", "kept");
    document.querySelector(".site-identity")?.setAttribute("data-retained-shell", "identity");
    document.querySelector("header.site-header")?.setAttribute("data-retained-shell", "header");
  });

  const design = await page.evaluate(() => {
    const header = document.querySelector("header.site-header");
    const signIn = header?.querySelector("a");
    const icon = document.querySelector(".site-identity-icon");
    const repository = document.querySelector(".repository-link");
    if (
      !(header instanceof HTMLElement) ||
      !(signIn instanceof HTMLElement) ||
      !(icon instanceof HTMLElement) ||
      !(repository instanceof HTMLElement)
    ) {
      return null;
    }
    return {
      headerBackground: getComputedStyle(header).backgroundColor,
      signInRadius: getComputedStyle(signIn).borderRadius,
      iconRadius: getComputedStyle(icon).borderRadius,
      iconWidth: icon.getBoundingClientRect().width,
      repositoryBackground: getComputedStyle(repository).backgroundColor,
      repositoryRadius: getComputedStyle(repository).borderRadius,
    };
  });
  expect(design).not.toBeNull();
  expect(design?.headerBackground).toBe("rgba(0, 0, 0, 0)");
  expect(design?.signInRadius).toBe("999px");
  expect(design?.iconRadius).toBe("50%");
  expect(design?.iconWidth).toBeGreaterThanOrEqual(100);
  expect(design?.repositoryBackground).not.toBe("rgba(0, 0, 0, 0)");
  expect(design?.repositoryRadius).toBe("16px");
  await expect(page.locator("section.tab-shell > nav.workspace-navigation")).toBeVisible();
  expect(
    await page
      .locator(".tab-content")
      .evaluate((element) => getComputedStyle(element).paddingBlockStart),
  ).toBe("20px");
  expect(
    await page
      .locator(".tab-content")
      .evaluate((element) => getComputedStyle(element).paddingBlockEnd),
  ).toBe("20px");
  await expect(page.locator(".quickstart-panel")).toHaveCount(0);
  const workspaceBeforeSelection = await page.locator(".home-workspace").evaluate((element) => ({
    columns: getComputedStyle(element).gridTemplateColumns,
    browserWidth: element.querySelector(".repository-browser")?.getBoundingClientRect().width,
  }));

  const selectedRepository = page.locator(".repository-link").first();
  const selectedRepositoryHref = await selectedRepository.getAttribute("href");
  expect(selectedRepositoryHref).toMatch(/^\/browse\/[a-z0-9-]+\/$/u);
  const selectedRepositoryPath = selectedRepositoryHref ?? "";
  await selectedRepository.click();
  await expect(page).toHaveURL(`${origin}${selectedRepositoryPath}`);
  await expect(page.locator(".repository-list")).toHaveCount(0);
  await expect(page.locator("section.repository-directory")).toBeVisible();
  await expect(page.locator(".quickstart-panel")).toBeVisible();
  const workspaceAfterSelection = await page.locator(".home-workspace").evaluate((element) => ({
    columns: getComputedStyle(element).gridTemplateColumns,
    browserWidth: element.querySelector(".repository-browser")?.getBoundingClientRect().width,
  }));
  expect(workspaceAfterSelection.columns).toBe(workspaceBeforeSelection.columns);
  expect(
    Math.abs(
      (workspaceAfterSelection.browserWidth ?? 0) - (workspaceBeforeSelection.browserWidth ?? 1),
    ),
  ).toBeLessThanOrEqual(1);
  await expect(page.getByRole("tab", { name: "Maven" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Gradle Groovy" }).click();
  await expect(page.getByRole("tab", { name: "Gradle Groovy" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.locator('[data-code-panel="groovy"]')).toBeVisible();
  await expect(page.locator('[data-code-panel="maven"]')).toBeHidden();
  await page.getByRole("tab", { name: "Gradle Kotlin" }).click();
  await expect(page.locator('[data-code-panel="kotlin"]')).toBeVisible();
  await expect(page.locator('nav[aria-label="Breadcrumb"] a').first()).toHaveText("Repositories");
  await expect(page.locator("[data-workspace-content] #contents-heading")).toBeVisible();
  await expect(page.getByRole("link", { name: "Up one level" })).toHaveCount(0);
  await expect(page.locator(".directory-navigation-row")).toHaveCount(1);
  await expect(page.locator(".directory-navigation-row")).toContainText("..");
  await expect(page.getByRole("columnheader", { name: "Last Changed" })).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "__contentNavigationMarker"))).toBe("kept");
  await expect(page.locator('[data-retained-shell="identity"]')).toHaveCount(1);
  await expect(page.locator('[data-retained-shell="header"]')).toHaveCount(1);

  await page.goBack();
  await expect(page).toHaveURL(`${origin}/`);
  await expect(page.locator(".repository-list")).toBeVisible();
  await expect(page.locator("section.repository-directory")).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, "__contentNavigationMarker"))).toBe("kept");
  await page.getByRole("link", { name: "Tokens", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/admin/tokens`);
  await expect(page.locator("[data-token-form]")).toBeVisible();
  await expect(page.getByRole("link", { name: "Tokens", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(await page.evaluate(() => Reflect.get(window, "__contentNavigationMarker"))).toBe("kept");
  await context.close();
});

test("management cards and rows use the compact shared layout", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}/admin/repositories`);

  await expect(page.locator("section.form-card .card-heading")).toHaveCount(1);
  await expect(page.locator("section.panel .card-heading")).toHaveCount(1);
  expect(
    await page
      .locator("section.panel")
      .evaluate((element) => getComputedStyle(element).marginBlockStart),
  ).toBe("20px");
  const checkRow = page.locator(".form-check-row");
  const checkAlignment = await checkRow.evaluate((element) => {
    const text = element.querySelector("span");
    const input = element.querySelector("input");
    if (!(text instanceof HTMLElement) || !(input instanceof HTMLElement)) {
      return null;
    }
    return {
      display: getComputedStyle(element).display,
      textLeft: text.getBoundingClientRect().left,
      inputLeft: input.getBoundingClientRect().left,
    };
  });
  expect(checkAlignment?.display).toBe("grid");
  expect(checkAlignment?.inputLeft).toBeGreaterThan(checkAlignment?.textLeft ?? 0);

  const cells = page.locator("[data-repository-edit]").first().locator("th, td");
  const alignments = await cells.evaluateAll((elements) =>
    elements.map((element) => getComputedStyle(element).verticalAlign),
  );
  expect(alignments.every((alignment) => alignment === "middle")).toBe(true);

  await page.goto(`${origin}/admin/tokens`);
  const tokenRow = page.locator("tbody tr").first();
  await expect(tokenRow.locator("th .manage-row-name .badge")).toBeVisible();
  await expect(tokenRow.locator("td").first()).toHaveText(/^(admin|service)$/u);
  await context.close();
});

for (const viewport of RESPONSIVE_VIEWPORTS) {
  test(`role-aware navigation and management actions are usable at ${viewport.label}`, async ({
    browser,
  }) => {
    const anonymous = trackContext(
      await browser.newContext({
        baseURL: origin,
        viewport: { width: viewport.width, height: viewport.height },
      }),
    );
    const anonymousPage = await anonymous.newPage();
    await anonymousPage.goto(`${origin}/`);
    await expect(
      anonymousPage.getByRole("link", { name: "Repositories", exact: true }),
    ).toBeVisible();
    await expect(anonymousPage.getByRole("link", { name: "Sign in" })).toBeVisible();
    await expect(anonymousPage.getByRole("link", { name: "Upload" })).toHaveCount(0);
    await expect(anonymousPage.getByRole("button", { name: "Sign out" })).toHaveCount(0);
    await expectNavigationTargets(anonymousPage);

    const admin = await contextWithState(browser, seeded.adminStorageState, viewport);
    await admin.page.goto(`${origin}/admin/repositories`);
    const serviceStorageState = await createFreshServiceStorageState(browser, admin.page);
    const service = await contextWithState(browser, serviceStorageState, viewport);
    await service.page.goto(`${origin}/browse/${seeded.repositorySlug}/`);
    await expect(service.page.getByRole("button", { name: "Sign out" })).toBeVisible();
    await expect(
      service.page
        .getByRole("navigation", { name: "Primary navigation" })
        .getByRole("link", { name: "Repositories", exact: true }),
    ).toBeVisible();
    await expect(service.page.getByRole("link", { name: "Upload" })).toHaveCount(0);
    await expect(service.page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
    for (const inaccessible of ["Manage repositories", "Tokens", "Audit"]) {
      await expect(service.page.getByRole("link", { name: inaccessible })).toHaveCount(0);
    }
    await expectNavigationTargets(service.page);
    await service.page.getByRole("button", { name: "Upload here" }).click();
    await expect(service.page.locator("[data-upload-dialog]")).toBeVisible();

    const longFileName = `${"selected-".repeat(24)}${nonce}.jar`;
    await expect(service.page.locator("select[data-upload-repository]")).toHaveValue(
      seeded.repositorySlug,
    );
    await expect(service.page.locator("select[data-upload-repository]")).toBeDisabled();
    await service.page.locator("[data-upload-files]").setInputFiles({
      name: longFileName,
      mimeType: "application/octet-stream",
      buffer: Buffer.from(nonce),
    });
    await service.page.getByRole("button", { name: "Add selected files to queue" }).click();
    const uploadName = service.page.locator("[data-upload-item] [data-upload-file-name]");
    await expect(uploadName).toHaveText(longFileName);
    const uploadOverflow = await service.page.evaluate(() => ({
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(
      uploadOverflow.scrollWidth,
      `${viewport.width}px upload document overflow`,
    ).toBeLessThanOrEqual(uploadOverflow.clientWidth);
    await expect(uploadName).toBeInViewport();

    await admin.page.goto(`${origin}/admin/repositories`);
    await expect(admin.page.getByRole("button", { name: "Sign out" })).toBeVisible();
    for (const accessible of ["Repositories", "Manage repositories", "Tokens", "Audit"]) {
      await expect(admin.page.getByRole("link", { name: accessible, exact: true })).toBeVisible();
    }
    await expect(admin.page.getByRole("link", { name: "Upload", exact: true })).toHaveCount(0);
    await expect(admin.page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
    await expectNavigationTargets(admin.page);

    await expectKeyboardScrollableManageTable(admin.page, "Repository settings table");
    const save = admin.page.getByRole("button", { name: "Save changes" }).first();
    await expectStickyActionReachable(save);

    await admin.page.goto(`${origin}/admin/tokens`);
    await expectKeyboardScrollableManageTable(admin.page, "Issued token settings table");
    const revoke = admin.page.locator("[data-confirm-token-revoke]:not(:disabled)").first();
    await expectStickyActionReachable(revoke);

    const overflow = await admin.page.evaluate(() => ({
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(overflow.scrollWidth, `${viewport.width}px admin document overflow`).toBeLessThanOrEqual(
      overflow.clientWidth,
    );
  });
}

test("keyboard operation creates a repository without pointer input", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const slug = `keyboard-${nonce}`;
  await page.goto(`${origin}/admin/repositories`);
  await page.locator("#repository-slug").focus();
  await page.keyboard.type(slug);
  await page.keyboard.press("Tab");
  await page.keyboard.type(`Keyboard ${nonce}`);
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-repository-create-status]")).toContainText(/created/i);
  await page.reload();
  await expect(repositoryRow(page, slug)).toBeVisible();

  const toggle = page.locator("[data-theme-toggle]");
  await expect(toggle.locator("svg")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-label", /Switch to (dark|light) theme/u);
  await toggle.focus();
  const before = await page.locator("html").getAttribute("data-theme");
  await page.keyboard.press("Enter");
  expect(await page.locator("html").getAttribute("data-theme")).not.toBe(before);
  await context.close();
});

test("credentials never enter localStorage, IndexedDB, cookies, URLs, or history", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const navigatedUrls: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      navigatedUrls.push(frame.url());
    }
  });

  await page.goto(`${origin}/admin/repositories`);
  await page.goto(`${origin}/admin/tokens`);
  await page.goto(`${origin}/upload`);
  await page.goto(`${origin}${browsePath(seeded.repositorySlug, seeded.filePath)}`);
  await writeFile(
    resolve(runDirectory, "reports", "credential-storage-check.txt"),
    "Credentials checked against browser storage, URLs, referrers, and main-frame navigations.\n",
    "utf8",
  );
  await assertNoCredentialPersistence(
    page,
    [bootstrapSecret, seeded.admin.secret, seeded.service.secret],
    navigatedUrls,
  );
  await context.close();
});
