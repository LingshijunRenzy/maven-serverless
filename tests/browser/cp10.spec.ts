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
import { contrastRatio, deriveTheme, themeStylesheet } from "../../src/theme";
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
  { label: "390px", width: 390, height: 844 },
  { label: "768px", width: 768, height: 900 },
  { label: "1440px", width: 1_440, height: 1_000 },
] as const;

let seeded: SeededState;
const openBrowserContexts = new Set<BrowserContext>();

test.beforeAll(async ({ browser, browserName, request }) => {
  seeded = await seedBrowserState(browser, request, browserName);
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

function cssRgb(hexColor: string): string {
  const channels = hexColor
    .slice(1)
    .match(/.{2}/gu)
    ?.map((channel) => Number.parseInt(channel, 16));
  if (channels === undefined || channels.length !== 3) {
    throw new TypeError(`Invalid six-digit hex color: ${hexColor}`);
  }
  return `rgb(${channels.join(", ")})`;
}

function configuredTokenRow(page: Page, label: string) {
  return page.locator("tr").filter({ hasText: label });
}

async function expectNavigationTargets(page: Page, minimumSize = 44): Promise<void> {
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
    expect(target.width, `${target.name} width`).toBeGreaterThanOrEqual(minimumSize);
    expect(target.height, `${target.name} height`).toBeGreaterThanOrEqual(minimumSize);
  }
}

async function expectKeyboardScrollableRegion(page: Page, region: Locator): Promise<void> {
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
      tag: `responsive service ${nonce}`,
      role: "service",
      expiresIn: 1,
      expiresUnit: "day",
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

async function createFreshAdminCredential(
  browser: Browser,
): Promise<{ readonly tokenId: string; readonly secret: string }> {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}/admin/repositories`);
  const issued = await authenticatedFetch<{
    readonly token: { readonly tokenId: string };
    readonly secret: string;
  }>(page, "/api/v1/tokens", {
    method: "POST",
    body: {
      tag: `browser login admin ${nonce}`,
      role: "admin",
      expiresIn: 1,
      expiresUnit: "day",
      grants: [],
    },
  });
  expect(issued.status).toBe(201);
  await context.close();
  return { tokenId: issued.body.token.tokenId, secret: issued.body.secret };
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
  await expect(page.locator("[data-setup-form] [data-form-status]")).toContainText(
    /already initialized/i,
  );
  expect(new URL(page.url()).pathname).toBe("/setup");
  await assertNoCredentialPersistence(
    page,
    [bootstrapSecret, seeded.admin.secret, seeded.service.secret],
    navigatedUrls,
  );
  await context.close();
});

test("login form creates an opaque session and redirects to admin", async ({ browser }) => {
  const loginCredential = await createFreshAdminCredential(browser);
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
  await page.locator("#token-id").fill(loginCredential.tokenId);
  await page.locator("#token-secret").fill(loginCredential.secret);
  await page.locator("#login-dialog").getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/admin\/repositories$/u);
  expect(loginSecretClearedBeforeNavigation).toBe(true);
  await assertNoCredentialPersistence(
    page,
    [bootstrapSecret, seeded.admin.secret, loginCredential.secret, seeded.service.secret],
    navigatedUrls,
  );
  await context.close();
});

test("login then logout updates shared navigation without persisting session values", async ({
  browser,
}) => {
  const loginCredential = await createFreshAdminCredential(browser);
  const context = trackContext(await browser.newContext());
  const page = await context.newPage();
  const navigatedUrls: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      navigatedUrls.push(frame.url());
    }
  });

  await page.goto(`${origin}/login`);
  await expect(page.locator(".site-header [data-session-sign-in]")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);

  await page.locator("#token-id").fill(loginCredential.tokenId);
  await page.locator("#token-secret").fill(loginCredential.secret);
  await page.locator("#login-dialog").getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/admin\/repositories$/u);

  const session = await page.request.get(`${origin}/api/v1/session`);
  expect(session.status()).toBe(200);
  const sessionPayload = (await session.json()) as {
    csrfToken: string;
  };
  expect(sessionPayload.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  await expect(page.locator(".site-header [data-session-sign-in]")).toBeHidden();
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
  await expect(page.locator(".site-header [data-session-sign-in]")).toBeHidden();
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
  await expect(page.locator(".site-header [data-session-sign-in]")).toBeVisible();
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
  const createDialog = page.locator("#repository-create-dialog");
  const createButton = page.getByRole("button", { name: "Create repository" });
  await createButton.click();
  await expect(createDialog).toBeVisible();
  await expect(page.locator("#repository-slug")).toBeFocused();
  await createDialog.getByRole("button", { name: "Close repository form" }).click();
  await expect(createDialog).toBeHidden();
  await expect(createButton).toBeFocused();
  await createButton.click();
  await expect(createDialog).toBeVisible();
  await expect(page.locator("#repository-slug")).toBeFocused();
  await page.screenshot({ path: `${runDirectory}/a2-repository-create-dialog.png` });
  await page.locator("#repository-slug").fill(slug);
  await page.locator("#repository-display-name").fill(`UI repository ${nonce}`);
  await page.locator("#repository-visibility").selectOption("private");
  await page.locator("#repository-version-policy").selectOption("mixed");
  await createDialog.getByRole("button", { name: "Create repository" }).click();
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
  const saveAlignment = await page
    .locator(`[data-repository-edit]:has-text("${slug}") td:last-child`)
    .evaluate((cell) => {
      const button = cell.querySelector("button[form]");
      if (!(button instanceof HTMLElement)) return null;
      const cellBounds = cell.getBoundingClientRect();
      const buttonBounds = button.getBoundingClientRect();
      return {
        cellCenter: (cellBounds.top + cellBounds.bottom) / 2,
        buttonCenter: (buttonBounds.top + buttonBounds.bottom) / 2,
      };
    });
  expect(saveAlignment).not.toBeNull();
  expect(
    Math.abs((saveAlignment?.buttonCenter ?? 0) - (saveAlignment?.cellCenter ?? 0)),
    JSON.stringify(saveAlignment),
  ).toBeLessThanOrEqual(1);
  await page
    .locator(`[data-repository-edit]:has-text("${slug}")`)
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

test("token admin page combines Read and Write in one grant and revokes the token", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const tag = `UI token ${nonce}`;
  const customTokenId = `t_${nonce}feed`;
  const navigatedUrls: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      navigatedUrls.push(frame.url());
    }
  });

  await page.goto(`${origin}/admin/tokens`);
  const issueDialog = page.locator("#token-issue-dialog");
  await page.getByRole("button", { name: "Issue token" }).click();
  await expect(issueDialog).toBeVisible();
  const roleControlHeight = await page
    .locator("#token-role")
    .evaluate((node) => node.getBoundingClientRect().height);
  const expiryControlHeight = await page
    .locator("#token-expiry")
    .evaluate((node) => node.getBoundingClientRect().height);
  expect(roleControlHeight).toBe(expiryControlHeight);
  expect(
    await issueDialog
      .locator(".dialog-close-form .dialog-close")
      .evaluate((node) => getComputedStyle(node).borderWidth),
  ).toBe("0px");
  const tokenHeadingAlignment = await issueDialog.locator(".dialog-heading").evaluate((header) => {
    const title = header.querySelector("h1");
    const close = header.querySelector(".dialog-close");
    if (!(title instanceof HTMLElement) || !(close instanceof HTMLElement)) return null;
    const titleBounds = title.getBoundingClientRect();
    const closeBounds = close.getBoundingClientRect();
    return Math.abs(
      (titleBounds.top + titleBounds.bottom) / 2 - (closeBounds.top + closeBounds.bottom) / 2,
    );
  });
  expect(tokenHeadingAlignment).not.toBeNull();
  expect(tokenHeadingAlignment ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(1);
  await expect(page.locator("#token-id-custom")).toBeFocused();
  await page.locator("#token-id-custom").fill(customTokenId);
  await page.locator("#token-tag").fill(tag);
  await page.locator("#token-expiry").fill("2");
  await page.locator("[data-token-expiry-unit]").selectOption("hour");
  await page.locator("[data-token-role]").selectOption("service");
  await page.getByRole("button", { name: "Add repository grant" }).click();
  const grant = page.locator("[data-token-grant-row]").last();
  await expect(page.locator("[data-token-form-status]")).toBeEmpty();
  expect(
    await page.locator("#token-expiry-help").evaluate((element) => getComputedStyle(element).color),
  ).toBe(
    await page.locator("#token-id-help").evaluate((element) => getComputedStyle(element).color),
  );
  await grant.locator("[data-token-grant-repository]").selectOption(seeded.repositoryId);
  await grant.locator("[data-token-grant-prefix]").fill("com/acme");
  await expect(grant.getByRole("checkbox", { name: "Read", exact: true })).toBeChecked();
  await grant.getByRole("checkbox", { name: "Write", exact: true }).check();
  const issueResponse = page.waitForResponse(
    (response) =>
      response.url() === `${origin}/api/v1/tokens` && response.request().method() === "POST",
  );
  await issueDialog.getByRole("button", { name: "Issue token" }).click();
  const issued = (await (await issueResponse).json()) as {
    token: {
      tokenId: string;
      expiresAt: number;
      createdAt: number;
      grants: { repositoryId: string; prefix: string; capability: string }[];
    };
  };
  expect(issued.token.tokenId).toBe(customTokenId);
  expect(issued.token.expiresAt - issued.token.createdAt).toBe(2 * 60 * 60 * 1_000);
  expect(issued.token.grants.map((entry) => entry.capability).sort()).toEqual([
    "delete",
    "deploy",
    "read",
  ]);
  expect(issued.token.grants.every((entry) => entry.prefix === "com/acme")).toBe(true);
  await expect(page.locator("[data-token-form-status]")).toContainText(/Token issued/i);
  const issuedSecret = await page.locator("[data-token-secret]").textContent();
  expect(issuedSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);

  await page.reload();
  const tokenRow = configuredTokenRow(page, tag);
  await expect(tokenRow).toBeVisible();
  const tokenId = (await tokenRow.locator("code").first().textContent())?.trim() ?? "";
  expect(tokenId).toBe(customTokenId);
  expect(await tokenRow.textContent()).not.toContain(issuedSecret ?? "");

  const artifactUrl = `${origin}${mavenPath(seeded.repositorySlug, `com/acme/ui-token/1.0.0-${nonce}/ui-token-1.0.0-${nonce}.jar`)}`;
  const tokenHeaders = {
    Authorization: `Basic ${Buffer.from(`${tokenId}:${issuedSecret}`).toString("base64")}`,
  };
  const artifactBytes = Buffer.from(`read-write token ${nonce}`);
  expect(
    (
      await context.request.put(artifactUrl, { headers: tokenHeaders, data: artifactBytes })
    ).status(),
  ).toBe(201);
  const downloaded = await context.request.get(artifactUrl, { headers: tokenHeaders });
  expect(downloaded.status()).toBe(200);
  expect(await downloaded.body()).toEqual(artifactBytes);
  expect((await context.request.delete(artifactUrl, { headers: tokenHeaders })).status()).toBe(204);

  page.once("dialog", (dialog) => dialog.accept());
  await tokenRow.getByRole("button", { name: `Revoke token ${customTokenId}` }).click();
  await expect(tokenRow.locator("[data-token-revoke-status]")).toContainText(/Token revoked/i);
  await expect(
    tokenRow.getByRole("button", { name: `Revoke token ${customTokenId}` }),
  ).toBeDisabled();

  await assertNoCredentialPersistence(
    page,
    [bootstrapSecret, seeded.admin.secret, seeded.service.secret, issuedSecret ?? ""],
    navigatedUrls,
  );
  await context.close();
});

test("token form explains field errors and accepts short custom IDs", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const tokenId = `t_ui${nonce.slice(0, 4)}`;
  const tag = `Validation feedback ${nonce}`;
  await page.goto(`${origin}/admin/tokens`);
  await page.getByRole("button", { name: "Issue token", exact: true }).click();

  const tokenIdInput = page.locator("#token-id-custom");
  await expect(tokenIdInput).not.toHaveAttribute("minlength");
  await expect(tokenIdInput).toHaveAttribute("maxlength", "32");
  await tokenIdInput.fill("invalid");
  await page.locator("#token-tag").fill(tag);
  await page
    .locator("#token-issue-dialog")
    .getByRole("button", { name: "Issue token", exact: true })
    .click();
  await expect(page.locator("[data-token-form-status]")).toContainText("must start with t_");
  await expect(tokenIdInput).toHaveAttribute("aria-invalid", "true");

  await tokenIdInput.fill(tokenId);
  await page.locator("#token-tag").fill("");
  await page
    .locator("#token-issue-dialog")
    .getByRole("button", { name: "Issue token", exact: true })
    .click();
  await expect(page.locator("[data-token-form-status]")).toContainText(
    "Enter a tag so the token can be identified",
  );

  await page.locator("#token-tag").fill(tag);
  await page.locator("[data-token-expiry-unit]").selectOption("hour");
  await page.locator("#token-expiry").fill("8761");
  await page
    .locator("#token-issue-dialog")
    .getByRole("button", { name: "Issue token", exact: true })
    .click();
  await expect(page.locator("[data-token-form-status]")).toContainText(
    "Expiry cannot exceed 8760 hours",
  );

  await page.locator("#token-expiry").fill("2");
  const responsePromise = page.waitForResponse(
    (response) =>
      response.url() === `${origin}/api/v1/tokens` && response.request().method() === "POST",
  );
  await page
    .locator("#token-issue-dialog")
    .getByRole("button", { name: "Issue token", exact: true })
    .click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  expect((await response.json()) as { token: { tokenId: string } }).toMatchObject({
    token: { tokenId },
  });
  await context.close();
});

test("token admin page keeps Read and Write independent and rejects an empty access selection", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const artifactUrl = `${origin}${mavenPath(seeded.repositorySlug, `com/acme/access-selection/1.0.0-${nonce}/access-selection-1.0.0-${nonce}.jar`)}`;

  for (const access of ["Read", "Write"] as const) {
    await page.goto(`${origin}/admin/tokens`);
    await page.getByRole("button", { name: "Issue token", exact: true }).click();
    await page.locator("#token-tag").fill(`UI ${access} only ${nonce}`);
    await page.getByRole("button", { name: "Add repository grant" }).click();
    const grant = page.locator("[data-token-grant-row]").last();
    await grant.locator("[data-token-grant-repository]").selectOption(seeded.repositoryId);
    await grant.locator("[data-token-grant-prefix]").fill("com/acme");
    const read = grant.getByRole("checkbox", { name: "Read", exact: true });
    const write = grant.getByRole("checkbox", { name: "Write", exact: true });
    await read.uncheck();
    await write.uncheck();
    await page
      .locator("#token-issue-dialog")
      .getByRole("button", { name: "Issue token", exact: true })
      .click();
    await expect(page.locator("[data-token-form-status]")).toContainText("Choose Read or Write");
    await expect(read).toHaveAttribute("aria-invalid", "true");
    await grant.getByRole("checkbox", { name: access, exact: true }).focus();
    await page.keyboard.press("Space");
    await expect(grant.getByRole("checkbox", { name: access, exact: true })).toBeChecked();
    const responsePromise = page.waitForResponse(
      (response) =>
        response.url() === `${origin}/api/v1/tokens` && response.request().method() === "POST",
    );
    await page
      .locator("#token-issue-dialog")
      .getByRole("button", { name: "Issue token", exact: true })
      .click();
    const response = await responsePromise;
    expect(response.status()).toBe(201);
    const issued = (await response.json()) as {
      token: { tokenId: string; grants: { capability: string }[] };
      secret: string;
    };
    expect(issued.token.grants.map((entry) => entry.capability).sort()).toEqual(
      access === "Read" ? ["read"] : ["delete", "deploy"],
    );
    const headers = {
      Authorization: `Basic ${Buffer.from(`${issued.token.tokenId}:${issued.secret}`).toString("base64")}`,
    };
    if (access === "Read") {
      expect(
        (await context.request.put(artifactUrl, { headers, data: "read-only data" })).status(),
      ).toBe(403);
      expect((await context.request.delete(artifactUrl, { headers })).status()).toBe(403);
    } else {
      expect(
        (await context.request.put(artifactUrl, { headers, data: "write-only data" })).status(),
      ).toBe(201);
      expect((await context.request.get(artifactUrl, { headers })).status()).toBe(403);
      expect((await context.request.delete(artifactUrl, { headers })).status()).toBe(204);
    }
    const revoked = await authenticatedFetch(
      page,
      `/api/v1/tokens/${issued.token.tokenId}/revoke`,
      { method: "POST" },
    );
    expect(revoked.status).toBe(204);
  }
  await context.close();
});

test("token admin page accepts a blank expiry and lists the token as never expiring", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const tag = `UI permanent ${nonce}`;
  await page.goto(`${origin}/admin/tokens`);
  await page.getByRole("button", { name: "Issue token", exact: true }).click();
  await page.locator("#token-tag").fill(tag);
  await page.locator("#token-expiry").fill("");
  await page.getByRole("button", { name: "Add repository grant" }).click();
  const grant = page.locator("[data-token-grant-row]").last();
  await grant.locator("[data-token-grant-repository]").selectOption(seeded.repositoryId);
  await grant.locator("[data-token-grant-prefix]").fill("com/acme");

  const issueResponse = page.waitForResponse(
    (response) =>
      response.url() === `${origin}/api/v1/tokens` && response.request().method() === "POST",
  );
  await page.locator("#token-issue-dialog").getByRole("button", { name: "Issue token" }).click();
  const issued = (await (await issueResponse).json()) as {
    token: { tokenId: string; expiresAt: number | null; status: string };
  };
  expect(issued.token.expiresAt).toBeNull();
  expect(issued.token.status).toBe("active");

  await page.reload();
  const row = configuredTokenRow(page, tag);
  await expect(row).toBeVisible();
  await expect(row.locator("td").nth(2)).toHaveText("Never");
  await expect(row.locator("td").nth(3)).toHaveText("active");
  await context.close();
});

test("token admin page caps expanded permissions before sending an issue request", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}/admin/tokens`);
  await page.getByRole("button", { name: "Issue token", exact: true }).click();
  await page.locator("#token-tag").fill(`UI permission limit ${nonce}`);
  let issueRequests = 0;
  page.on("request", (request) => {
    if (request.url() === `${origin}/api/v1/tokens` && request.method() === "POST")
      issueRequests += 1;
  });
  for (let index = 0; index < 11; index += 1) {
    await page.getByRole("button", { name: "Add repository grant" }).click();
    const grant = page.locator("[data-token-grant-row]").last();
    await grant.locator("[data-token-grant-repository]").selectOption(seeded.repositoryId);
    await grant.locator("[data-token-grant-prefix]").fill(`com/acme/rule-${index}`);
    await grant.getByRole("checkbox", { name: "Write", exact: true }).check();
  }
  await page
    .locator("#token-issue-dialog")
    .getByRole("button", { name: "Issue token", exact: true })
    .click();
  await expect(page.locator("[data-token-form-status]")).toContainText("reduce the number");
  expect(issueRequests).toBe(0);
  await expect(page.locator("[data-token-secret]")).toBeEmpty();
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
  await expectKeyboardScrollableRegion(
    page,
    page.getByRole("region", {
      name: "Audit records are sanitized and do not represent exact download counts.",
    }),
  );
  const rows = page.locator("[data-audit-event]");
  await expect(rows).toHaveCount(50);
  await page.screenshot({ path: `${runDirectory}/a2-admin-audit-desktop.png` });
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.screenshot({ path: `${runDirectory}/a2-admin-audit-desktop-scrolled.png` });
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

test("repository sidebar pagination replaces its entries without replacing the shell", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}/`);
  await page.evaluate(() => Reflect.set(window, "__sidebarShellMarker", "kept"));
  const firstPageSlugs = await page
    .locator("[data-sidebar-repository]")
    .evaluateAll((links) => links.map((link) => link.getAttribute("data-sidebar-repository")));
  expect(firstPageSlugs).toHaveLength(50);

  await page.getByRole("link", { name: "More repositories" }).click();
  await expect(page).toHaveURL(/\?cursor=/u);
  const nextPageSlugs = await page
    .locator("[data-sidebar-repository]")
    .evaluateAll((links) => links.map((link) => link.getAttribute("data-sidebar-repository")));
  expect(nextPageSlugs.length).toBeGreaterThan(0);
  expect(nextPageSlugs.some((slug) => firstPageSlugs.includes(slug))).toBe(false);
  expect(await page.evaluate(() => Reflect.get(window, "__sidebarShellMarker"))).toBe("kept");
  await context.close();
});

test("scoped publisher sees the eligible upload UI", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.serviceStorageState);
  await page.addInitScript(() => {
    if (!Reflect.deleteProperty(HTMLDialogElement.prototype, "closedBy")) {
      throw new Error("Could not force-test the closedby fallback");
    }
  });
  await page.goto(`${origin}/browse/${seeded.repositorySlug}/`);
  expect(await page.evaluate(() => "closedBy" in HTMLDialogElement.prototype)).toBe(false);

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
  await page.mouse.click(2, 2);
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
    await nestedUpload.evaluate(
      (element) =>
        element.parentElement?.classList.contains("repository-directory-actions") &&
        element.parentElement.parentElement?.classList.contains("repository-directory-heading"),
    ),
  ).toBe(true);
  await context.close();
});

test("custom brand palettes reach rendered light, dark, and system surfaces", async ({
  browser,
}) => {
  let activeStylesheet = themeStylesheet("#2563eb");
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/_site/theme.css", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/css; charset=UTF-8",
      headers: { "Cache-Control": "no-store" },
      body: activeStylesheet,
    }),
  );
  await page.goto(`${origin}/admin/repositories`);
  const primaryAction = page.locator("button.button-primary").first();
  await expect(primaryAction).toBeVisible();

  for (const brandColor of ["#2563eb", "#ff0000", "#00ff00", "#000000", "#ffffff", "#aabbcc"]) {
    activeStylesheet = themeStylesheet(brandColor);
    await page.reload();

    const palettes = deriveTheme(brandColor);
    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
      }, mode);
      const actual = await page.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        const action = document.querySelector<HTMLButtonElement>("button.button-primary");
        if (action === null) throw new Error("Primary action is missing");
        const actionStyle = getComputedStyle(action);
        return {
          brand: root.getPropertyValue("--brand-color").trim(),
          page: root.getPropertyValue("--page").trim(),
          surface: root.getPropertyValue("--surface").trim(),
          text: root.getPropertyValue("--text").trim(),
          textMuted: root.getPropertyValue("--text-muted").trim(),
          border: root.getPropertyValue("--border").trim(),
          accent: root.getPropertyValue("--accent").trim(),
          accentContrast: root.getPropertyValue("--accent-contrast").trim(),
          bodyBackground: getComputedStyle(document.body).backgroundColor,
          actionBackground: actionStyle.backgroundColor,
          actionText: actionStyle.color,
          colorScheme: root.colorScheme,
        };
      });
      const expected = palettes[mode];
      expect(actual.brand).toBe(brandColor);
      expect(actual.page).toBe(expected.page);
      expect(actual.surface).toBe(expected.surface);
      expect(actual.text).toBe(expected.text);
      expect(actual.textMuted).toBe(expected.textMuted);
      expect(actual.border).toBe(expected.border);
      expect(actual.accent).toBe(expected.accent);
      expect(actual.accentContrast).toBe(expected.accentContrast);
      expect(actual.bodyBackground).toBe(cssRgb(expected.page));
      expect(actual.actionBackground).toBe(cssRgb(expected.accent));
      expect(actual.actionText).toBe(cssRgb(expected.accentContrast));
      expect(actual.colorScheme).toBe(mode);
      expect(contrastRatio(expected.accentContrast, expected.accent)).toBeGreaterThanOrEqual(4.5);
    }

    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "system";
    });
    await expect
      .poll(() =>
        page
          .locator("html")
          .evaluate((element) => getComputedStyle(element).getPropertyValue("--page").trim()),
      )
      .toBe(palettes.dark.page);

    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(() =>
        page
          .locator("html")
          .evaluate((element) => getComputedStyle(element).getPropertyValue("--page").trim()),
      )
      .toBe(palettes.light.page);
  }
  await context.close();
});

test("A2 directory and inspector remain composed at desktop and mobile widths", async ({
  browser,
}) => {
  const directoryUrl = `${origin}/browse/${seeded.repositorySlug}/com/acme/demo/1.0.0/`;
  const desktop = await contextWithState(browser, seeded.adminStorageState);
  await desktop.page.goto(directoryUrl);
  await expect(desktop.page.locator(".repository-directory")).toBeVisible();
  await desktop.page.screenshot({ path: `${runDirectory}/a2-clean-directory-desktop.png` });
  await desktop.page.screenshot({
    path: `${runDirectory}/a2-clean-directory-desktop-full.png`,
    fullPage: true,
  });
  await desktop.context.close();

  const mobile = await contextWithState(browser, seeded.adminStorageState, {
    width: 390,
    height: 844,
  });
  await mobile.page.goto(directoryUrl);
  await expect(mobile.page.locator("[data-workspace-inspector]")).toBeHidden();
  await mobile.page.getByRole("button", { name: "Show information for demo-1.0.0.jar" }).click();
  await expect(mobile.page.locator("[data-workspace-inspector]")).toBeVisible();
  const dimensions = await mobile.page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
  await mobile.page.screenshot({
    path: `${runDirectory}/a2-clean-directory-mobile.png`,
    fullPage: true,
  });
  await mobile.context.close();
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

test("cancelled upload checks the current ETag without claiming rollback [Chromium only]", async ({
  browser,
}) => {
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
  await page.goto(`${origin}${browsePath(seeded.repositorySlug, seeded.deleteFilePath)}`);
  await expect(page.locator(".home-workspace.file-workspace")).toBeVisible();
  await expect(page.locator(".details-panel > nav.breadcrumbs")).toBeVisible();
  await expect(page.locator(".details-panel .detail-card-heading > p.muted")).toHaveCount(0);
  await expect(page.locator(".details-panel > .detail-list")).toBeVisible();
  await expect(page.locator('nav[aria-label="Breadcrumb"] [aria-current="page"]')).toHaveText(
    seeded.deleteFilePath.split("/").at(-1) ?? "",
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
  await expect(page.locator(DELETE_UI.path)).toHaveText(seeded.deleteFilePath);
  await expect(page.locator(DELETE_UI.etag)).toHaveText(`"${seeded.deleteFileSha256}"`);

  await page.locator(DELETE_UI.cancel).click();
  await expect(page.locator(DELETE_UI.dialog)).toBeHidden();
  expect(
    (
      await page.request.get(`${origin}${mavenPath(seeded.repositorySlug, seeded.deleteFilePath)}`)
    ).status(),
  ).toBe(200);

  await page.locator(DELETE_UI.trigger).click();
  await page.locator(DELETE_UI.confirm).click();
  await expect(page.locator(DELETE_UI.status)).toContainText(/deleted/i);
  const deleted = await page.request.get(
    `${origin}${mavenPath(seeded.repositorySlug, seeded.deleteFilePath)}`,
  );
  expect(deleted.status()).toBe(404);
  await context.close();
});

test("directory listing deletes exact files with confirmation and refreshes the row", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const directoryUrl = `${origin}/browse/${seeded.repositorySlug}/com/acme/directory-delete/1.0.0/`;
  const fileName = seeded.directoryDeleteFilePath.split("/").at(-1) ?? "";
  await page.goto(directoryUrl);

  const row = page
    .locator("tr[data-directory-entry]")
    .filter({ hasText: "directory-delete-1.0.0.jar" });
  await expect(row).toBeVisible();
  const trigger = row.getByRole("button", { name: `Delete ${fileName}` });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const dialog = page.locator("#directory-delete-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("[data-delete-path]")).toHaveText(seeded.directoryDeleteFilePath);
  await expect(dialog.locator("[data-delete-etag]")).toHaveText(
    `"${seeded.directoryDeleteFileSha256}"`,
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(
    (
      await page.request.get(
        `${origin}${mavenPath(seeded.repositorySlug, seeded.directoryDeleteFilePath)}`,
      )
    ).status(),
  ).toBe(200);

  await trigger.click();
  await dialog.getByRole("button", { name: "Confirm delete" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);
  await expect(page.locator("[data-directory-delete-status]")).toContainText(
    `Deleted ${seeded.directoryDeleteFilePath}.`,
  );
  await expect(page.locator("[data-directory-entry]")).toHaveCount(0);
  await expect(page.locator("[data-directory-empty-row]")).toContainText("No visible entries");
  expect(
    (
      await page.request.get(
        `${origin}${mavenPath(seeded.repositorySlug, seeded.directoryDeleteFilePath)}`,
      )
    ).status(),
  ).toBe(404);
  await context.close();
});

test("directory listing deletes folders recursively with confirmation and refreshes the empty state", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const parentUrl = `${origin}/browse/${seeded.repositorySlug}/com/acme/recursive-only/`;
  await page.goto(parentUrl);
  const row = page.locator("tr[data-directory-entry]").filter({ hasText: "child" });
  await expect(row).toBeVisible();
  const trigger = row.getByRole("button", { name: "Delete folder child" });
  await expect(trigger).toBeVisible();
  expect(await page.locator("[data-delete-entry]").count()).toBe(0);

  await trigger.click();
  const dialog = page.locator("#directory-entry-delete-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("[data-directory-delete-path]")).toHaveText(
    seeded.recursiveDeleteDirectoryPath,
  );
  await expect(dialog.locator("[data-directory-delete-etag]")).toHaveText(
    /^"dir-r[1-9][0-9]*-[0-9]+"$/u,
  );
  await expect(dialog.getByRole("heading")).toHaveText(
    "Delete this directory and all of its contents?",
  );
  await expect(dialog.locator("#directory-entry-delete-description")).toContainText(
    /recursively deletes the directory/i,
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(
    (
      await page.request.get(
        `${origin}${mavenPath(seeded.repositorySlug, seeded.recursiveDeleteFilePath)}`,
      )
    ).status(),
  ).toBe(200);

  let interceptedDelete = false;
  await page.route("**/api/v1/repositories/*/directories**", async (route) => {
    if (route.request().method() === "DELETE") {
      interceptedDelete = true;
      await route.fulfill({
        status: 412,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "PRECONDITION_FAILED",
            message: "The current resource does not match If-Match",
            requestId: "req_browser_stale",
          },
        }),
      });
      return;
    }
    await route.continue();
  });
  await trigger.click();
  await dialog.getByRole("button", { name: "Confirm delete" }).click();
  await expect(dialog.locator("[data-directory-delete-dialog-status]")).toContainText(
    /changed after this page loaded/i,
  );
  expect(interceptedDelete).toBe(true);
  await expect(dialog).toBeVisible();
  await expect(row).toBeVisible();
  expect(
    (
      await page.request.get(
        `${origin}${mavenPath(seeded.repositorySlug, seeded.recursiveDeleteFilePath)}`,
      )
    ).status(),
  ).toBe(200);
  await page.unroute("**/api/v1/repositories/*/directories**");

  await dialog.getByRole("button", { name: "Confirm delete" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);
  await expect(page.locator("[data-directory-delete-status]")).toContainText(
    `Deleted directory ${seeded.recursiveDeleteDirectoryPath}.`,
  );
  await expect(page.locator("[data-directory-empty-row]")).toContainText("No visible entries");
  for (const path of [seeded.recursiveDeleteFilePath, seeded.recursiveDeleteSecondFilePath]) {
    expect(
      (await page.request.get(`${origin}${mavenPath(seeded.repositorySlug, path)}`)).status(),
    ).toBe(404);
  }
  await context.close();
});

test("read and deploy service tokens do not see directory delete controls", async ({ browser }) => {
  const admin = await contextWithState(browser, seeded.adminStorageState);
  await admin.page.goto(`${origin}/admin/repositories`);
  const serviceStorageState = await createFreshServiceStorageState(browser, admin.page);
  const service = await contextWithState(browser, serviceStorageState);
  await service.page.goto(`${origin}/browse/${seeded.repositorySlug}/com/acme/demo/1.0.0/`);
  await expect(
    service.page.locator("tr[data-directory-entry]").filter({ hasText: "demo-1.0.0.jar" }),
  ).toBeVisible();
  await expect(service.page.locator("[data-delete-entry]")).toHaveCount(0);
  await expect(service.page.locator("[data-delete-directory]")).toHaveCount(0);
  await expect(service.page.getByRole("columnheader", { name: "Actions" })).toHaveCount(0);
  await service.page.goto(`${origin}/browse/${seeded.repositorySlug}/com/acme/`);
  await expect(
    service.page.locator('tr[data-directory-entry][data-entry-path="com/acme/demo"]'),
  ).toBeVisible();
  await expect(service.page.locator("[data-delete-directory]")).toHaveCount(0);
  await expect(service.page.locator("[data-delete-entry]")).toHaveCount(0);
  await expect(service.page.getByRole("columnheader", { name: "Actions" })).toHaveCount(0);
  await service.context.close();
  await admin.context.close();
});

const WIDE_VIEWPORTS = [1_440, 1_920, 2_560, 3_440, 3_840] as const;

test("wide viewports fill the workspace without side gutters", async ({ browser }) => {
  for (const width of WIDE_VIEWPORTS) {
    const { context, page } = await contextWithState(browser, seeded.adminStorageState, {
      width,
      height: 1_000,
    });
    const paths = [
      "/",
      "/login",
      "/setup",
      `/browse/${seeded.repositorySlug}/`,
      `/browse/${seeded.repositorySlug}/com/acme/demo/1.0.0/`,
      browsePath(seeded.repositorySlug, seeded.filePath),
      "/upload",
      "/admin/repositories",
      "/admin/tokens",
    ];
    for (const path of paths) {
      await page.goto(`${origin}${path}`);
      const layout = await page.evaluate(() => {
        const main = document.querySelector("main");
        const header = document.querySelector("header.site-header");
        const footer = document.querySelector("footer.site-footer");
        const content = document.querySelector("[data-workspace-content]");
        if (
          !(main instanceof HTMLElement) ||
          !(header instanceof HTMLElement) ||
          !(content instanceof HTMLElement)
        ) {
          return null;
        }
        const root = document.documentElement;
        const mainRect = main.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        const contentRect = content.getBoundingClientRect();
        return {
          clientWidth: root.clientWidth,
          scrollWidth: root.scrollWidth,
          mainLeft: mainRect.left,
          mainWidth: mainRect.width,
          headerLeft: headerRect.left,
          headerWidth: headerRect.width,
          contentRight: contentRect.right,
          footerWidth: footer instanceof HTMLElement ? footer.getBoundingClientRect().width : null,
        };
      });
      expect(layout, `${width}px ${path}`).not.toBeNull();
      const message = `${width}px ${path}`;
      expect(layout?.scrollWidth, `${message} overflow`).toBeLessThanOrEqual(
        layout?.clientWidth ?? 0,
      );
      expect(Math.abs(layout?.mainLeft ?? -1), `${message} main left`).toBeLessThanOrEqual(1);
      expect(
        Math.abs((layout?.mainWidth ?? 0) - (layout?.clientWidth ?? 0)),
        `${message} main width`,
      ).toBeLessThanOrEqual(1);
      expect(Math.abs(layout?.headerLeft ?? -1), `${message} header left`).toBeLessThanOrEqual(1);
      expect(
        Math.abs((layout?.headerWidth ?? 0) - (layout?.clientWidth ?? 0)),
        `${message} header width`,
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs((layout?.contentRight ?? 0) - (layout?.clientWidth ?? 0)),
        `${message} content right`,
      ).toBeLessThanOrEqual(1);
      if (layout?.footerWidth !== null && layout?.footerWidth !== undefined) {
        expect(
          Math.abs(layout.footerWidth - (layout.clientWidth ?? 0)),
          `${message} footer width`,
        ).toBeLessThanOrEqual(1);
      }
    }
    await context.close();
  }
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
  await expect(publisher.page.locator(".site-header [data-session-sign-in]")).toBeVisible();
  await expect(publisher.page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  expect((await publisher.page.request.get(`${origin}/api/v1/session`)).status()).toBe(401);

  const administratorLogin = await createFreshAdminCredential(browser);
  await publisher.page.locator("#token-id").fill(administratorLogin.tokenId);
  await publisher.page.locator("#token-secret").fill(administratorLogin.secret);
  await publisher.page.locator("#login-dialog").getByRole("button", { name: "Sign in" }).click();
  await expect(publisher.page).toHaveURL(/\/admin\/repositories$/u);
  await expect(publisher.page.getByRole("button", { name: "Sign out" })).toBeVisible();
});

test("Finder toolbar keeps the brand, theme control, and collapsible navigation", async ({
  browser,
}) => {
  const anonymous = trackContext(await browser.newContext({ baseURL: origin }));
  const page = await anonymous.newPage();
  await page.goto(`${origin}/`);

  const header = page.locator("header.site-header");
  await expect(header.getByRole("link", { name: /maven-serverless/u })).toBeVisible();
  const signIn = header.getByRole("button", { name: "Sign in" });
  await expect(signIn).toBeVisible();
  const homeUrl = page.url();
  await signIn.click();
  await expect(page.locator("#login-dialog")).toBeVisible();
  await expect(page).toHaveURL(homeUrl);
  await page.keyboard.press("Escape");
  await expect(page.locator("#login-dialog")).toBeHidden();
  await expect(signIn).toBeFocused();
  await signIn.click();
  const loginDialogBounds = await page.locator("#login-dialog").boundingBox();
  expect(loginDialogBounds).not.toBeNull();
  await page.mouse.click(
    Math.max(1, (loginDialogBounds?.x ?? 1) - 8),
    Math.max(1, (loginDialogBounds?.y ?? 1) - 8),
  );
  await expect(page.locator("#login-dialog")).toBeHidden();
  await expect(page).toHaveURL(homeUrl);
  await expect(header.getByRole("navigation")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible();
  const sidebarToggle = header.locator("[data-sidebar-toggle]");
  await expect(sidebarToggle).toHaveAttribute("aria-expanded", "true");
  await sidebarToggle.click();
  await expect(sidebarToggle).toHaveAttribute("aria-label", "Show sidebar");
  await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeHidden();
  await sidebarToggle.click();
  await expect(sidebarToggle).toHaveAttribute("aria-label", "Hide sidebar");
  await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible();
  const toggle = header.locator("[data-theme-toggle]");
  await expect(toggle).toBeVisible();
  await expect(toggle.locator("svg")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-label", /Switch to (dark|light) theme/u);
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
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
    const signIn = header?.querySelector("[data-session-sign-in]");
    const icon = document.querySelector(".site-identity-icon");
    const repository = document.querySelector(".sidebar-repository-link");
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
      headerPosition: getComputedStyle(header).position,
      headerBackdrop: getComputedStyle(header).getPropertyValue("backdrop-filter"),
      headerBackdropSupported: CSS.supports("backdrop-filter", "blur(1rem)"),
      reducedTransparency: window.matchMedia("(prefers-reduced-transparency: reduce)").matches,
      signInRadius: getComputedStyle(signIn).borderRadius,
      iconRadius: getComputedStyle(icon).borderRadius,
      iconWidth: icon.getBoundingClientRect().width,
      repositoryBackground: getComputedStyle(repository).backgroundColor,
      repositoryRadius: getComputedStyle(repository).borderRadius,
    };
  });
  expect(design).not.toBeNull();
  expect(design?.headerBackground).not.toBe("rgba(0, 0, 0, 0)");
  expect(design?.headerPosition).toBe("sticky");
  if (design?.headerBackdropSupported && !design.reducedTransparency) {
    expect(design.headerBackdrop).toContain("blur(");
  } else {
    expect(design?.headerBackdrop).toBe("none");
  }
  expect(design?.signInRadius).toBe("6px");
  expect(design?.iconRadius).toBe("5px");
  expect(design?.iconWidth).toBe(22);
  expect(design?.repositoryRadius).toBe("6px");
  await expect(page.locator("section.tab-shell > nav.workspace-navigation")).toBeVisible();
  expect(
    await page
      .locator(".tab-content")
      .evaluate((element) => getComputedStyle(element).paddingBlockStart),
  ).toBe("12px");
  expect(
    await page
      .locator(".tab-content")
      .evaluate((element) => getComputedStyle(element).paddingBlockEnd),
  ).toBe("16px");
  await expect(page.locator(".quickstart-panel")).toHaveCount(0);
  const workspaceBeforeSelection = await page.locator(".home-workspace").evaluate((element) => ({
    columns: getComputedStyle(element).gridTemplateColumns,
    browserWidth: element.querySelector(".repository-browser")?.getBoundingClientRect().width,
  }));

  const selectedRepository = page.locator(".sidebar-repository-link").first();
  const selectedRepositoryHref = await selectedRepository.getAttribute("href");
  expect(selectedRepositoryHref).toMatch(/^\/browse\/[a-z0-9-]+\/$/u);
  const selectedRepositoryPath = selectedRepositoryHref ?? "";
  await selectedRepository.click();
  await expect(page).toHaveURL(`${origin}${selectedRepositoryPath}`);
  await expect(page.locator(".repository-list")).toHaveCount(0);
  await expect(page.locator("section.repository-directory")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  const directoryRowHeight = await page
    .locator(".repository-directory .table-scroll tbody tr")
    .first()
    .evaluate((element) => element.getBoundingClientRect().height);
  expect(directoryRowHeight).toBeGreaterThanOrEqual(33);
  expect(directoryRowHeight).toBeLessThanOrEqual(36);
  await expect(page.locator(".quickstart-panel")).toBeVisible();
  const workspaceAfterSelection = await page.locator(".home-workspace").evaluate((element) => ({
    columns: getComputedStyle(element).gridTemplateColumns,
    browserWidth: element.querySelector(".repository-browser")?.getBoundingClientRect().width,
    inspectorWidth: element.querySelector(".quickstart-panel")?.getBoundingClientRect().width,
  }));
  expect(workspaceBeforeSelection.columns.split(" ")).toHaveLength(1);
  expect(workspaceAfterSelection.columns.split(" ")).toHaveLength(2);
  expect(workspaceAfterSelection.inspectorWidth).toBe(384);
  expect(workspaceAfterSelection.browserWidth).toBeLessThan(
    workspaceBeforeSelection.browserWidth ?? Number.POSITIVE_INFINITY,
  );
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
  await expect(page.locator(".sidebar-repository-list")).toBeVisible();
  await expect(page.locator("section.repository-directory")).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, "__contentNavigationMarker"))).toBe("kept");
  await page.getByRole("link", { name: "Tokens", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/admin/tokens`);
  await page.getByRole("button", { name: "Issue token" }).click();
  await expect(page.locator("[data-token-form]")).toBeVisible();
  await expect(page.getByRole("link", { name: "Tokens", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(await page.evaluate(() => Reflect.get(window, "__contentNavigationMarker"))).toBe("kept");
  await context.close();
});

test("Finder file selection updates the inspector before opening file details", async ({
  browser,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}/admin/repositories`);

  const repositoryLink = page.locator(`[data-sidebar-repository="${seeded.repositorySlug}"]`);
  for (let pageIndex = 0; pageIndex < 100 && (await repositoryLink.count()) === 0; pageIndex += 1) {
    const nextSidebarPage = page.getByRole("link", { name: "More repositories", exact: true });
    if ((await nextSidebarPage.count()) === 0) break;
    const nextPageHref = await nextSidebarPage.getAttribute("href");
    if (nextPageHref === null) break;
    await page.goto(`${origin}${nextPageHref}`);
  }
  await expect(repositoryLink).toHaveCount(1);
  await repositoryLink.click();
  for (const directory of ["com", "acme", "demo", "1.0.0"]) {
    await page.getByRole("link", { name: directory, exact: true }).click();
  }
  await expect(page).toHaveURL(`${origin}/browse/${seeded.repositorySlug}/com/acme/demo/1.0.0/`);
  await page.screenshot({ path: `${runDirectory}/a2-directory-desktop.png` });
  const selection = page.getByRole("button", {
    name: "Show information for demo-1.0.0.jar",
  });
  await selection.click();
  await expect(selection).toHaveAttribute("aria-pressed", "true");
  await expect(selection.locator("xpath=ancestor::tr")).toHaveAttribute("data-selected", "");
  await expect(page.locator("[data-inspector-file-info]")).toBeVisible();
  await expect(page.locator("[data-inspector-file-name]")).toHaveText("demo-1.0.0.jar");
  await expect(page.locator("#maven-import-code")).toContainText("<groupId>com.acme</groupId>");
  await expect(page.locator("#groovy-import-code")).toContainText("MAVEN_REPO_SECRET");
  await expect(page.locator("#kotlin-import-code")).toContainText("MAVEN_REPO_SECRET");
  const credentialsDisclosure = page.locator(".snippet-details");
  await expect(credentialsDisclosure.locator("summary")).toHaveText(
    "Maven credentials (settings.xml)",
  );
  await expect(page.locator("#maven-settings-code")).toBeHidden();
  await credentialsDisclosure.locator("summary").click();
  await expect(page.locator("#maven-settings-code")).toBeVisible();
  await page.screenshot({ path: `${runDirectory}/a2-inspector-desktop.png`, fullPage: true });

  const inspectorToggle = page.locator("[data-workspace-inspector-toggle]");
  await expect(inspectorToggle).toBeVisible();
  await inspectorToggle.click();
  await expect(page.locator("[data-workspace-inspector]")).toBeHidden();
  await expect(inspectorToggle).toHaveAttribute("aria-expanded", "false");
  await inspectorToggle.click();
  await expect(page.locator("[data-workspace-inspector]")).toBeVisible();

  await page.getByRole("link", { name: "Open file details" }).click();
  await expect(page).toHaveURL(
    `${origin}/browse/${seeded.repositorySlug}/com/acme/demo/1.0.0/demo-1.0.0.jar`,
  );
  await expect(page.getByRole("heading", { level: 1, name: "demo-1.0.0.jar" })).toBeVisible();
  await context.close();

  const mobile = await contextWithState(browser, seeded.adminStorageState, {
    width: 390,
    height: 844,
  });
  await mobile.page.goto(`${origin}/browse/${seeded.repositorySlug}/com/acme/demo/1.0.0/`);
  await expect(
    mobile.page.getByRole("button", { name: "Show information for demo-1.0.0.jar" }),
  ).toBeVisible();
  const mobileInspector = mobile.page.locator("[data-workspace-inspector]");
  await expect(mobileInspector).toBeHidden();
  await mobile.page.getByRole("button", { name: "Show information for demo-1.0.0.jar" }).click();
  await expect(mobileInspector).toBeVisible();
  const mobileOverflow = await mobile.page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(mobileOverflow.scrollWidth).toBeLessThanOrEqual(mobileOverflow.clientWidth);
  await mobile.page.screenshot({ path: `${runDirectory}/a2-directory-mobile.png`, fullPage: true });
  await mobile.context.close();
});

test("management cards and rows use the compact shared layout", async ({ browser }) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  await page.goto(`${origin}/admin/repositories`);

  await expect(page.locator("#repository-create-dialog .dialog-heading")).toHaveCount(1);
  await expect(page.locator("section.panel .card-heading")).toHaveCount(1);
  await page.getByRole("button", { name: "Create repository" }).click();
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
  await expect(tokenRow.locator("td").nth(3)).toHaveText(/^(active|revoked|expired)$/u);
  await expect(tokenRow.locator("th code")).toBeVisible();
  await expect(tokenRow.locator("td").nth(1)).toHaveText(/^(admin|service)$/u);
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
      anonymousPage.getByRole("link", { name: "All repositories", exact: true }),
    ).toBeVisible();
    await expect(anonymousPage.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(anonymousPage.getByRole("link", { name: "Upload" })).toHaveCount(0);
    await expect(anonymousPage.getByRole("button", { name: "Sign out" })).toHaveCount(0);
    await expectNavigationTargets(anonymousPage, viewport.width <= 768 ? 44 : 24);

    const admin = await contextWithState(browser, seeded.adminStorageState, viewport);
    await admin.page.goto(`${origin}/admin/repositories`);
    const serviceStorageState = await createFreshServiceStorageState(browser, admin.page);
    const service = await contextWithState(browser, serviceStorageState, viewport);
    await service.page.goto(`${origin}/browse/${seeded.repositorySlug}/`);
    await expect(service.page.getByRole("button", { name: "Sign out" })).toBeVisible();
    await expect(
      service.page
        .getByRole("navigation", { name: "Primary navigation" })
        .getByRole("link", { name: "All repositories", exact: true }),
    ).toBeVisible();
    const directoryContents = service.page.locator(".repository-directory > .table-scroll");
    await expect(directoryContents).toHaveAttribute("tabindex", "0");
    await expect(directoryContents).toHaveAttribute(
      "aria-labelledby",
      "directory-contents-caption",
    );
    await expectKeyboardScrollableRegion(service.page, directoryContents);
    const directoryOverflow = await service.page.evaluate(() => ({
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(
      directoryOverflow.scrollWidth,
      `${viewport.width}px directory document overflow`,
    ).toBeLessThanOrEqual(directoryOverflow.clientWidth);
    await expect(service.page.getByRole("link", { name: "Upload" })).toHaveCount(0);
    await expect(service.page.getByRole("button", { name: "Sign in" })).toHaveCount(0);
    for (const inaccessible of ["Manage repositories", "Tokens", "Audit"]) {
      await expect(service.page.getByRole("link", { name: inaccessible })).toHaveCount(0);
    }
    await expectNavigationTargets(service.page, viewport.width <= 768 ? 44 : 24);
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
    for (const accessible of ["All repositories", "Manage repositories", "Tokens", "Audit"]) {
      await expect(admin.page.getByRole("link", { name: accessible, exact: true })).toBeVisible();
    }
    await expect(admin.page.getByRole("link", { name: "Upload", exact: true })).toHaveCount(0);
    await expect(admin.page.getByRole("button", { name: "Sign in" })).toHaveCount(0);
    await expectNavigationTargets(admin.page, viewport.width <= 768 ? 44 : 24);

    await expectKeyboardScrollableRegion(
      admin.page,
      admin.page.getByRole("region", { name: "Repository settings table" }),
    );
    const save = admin.page.getByRole("button", { name: "Save changes" }).first();
    await expectStickyActionReachable(save);

    await admin.page.goto(`${origin}/admin/tokens`);
    await expectKeyboardScrollableRegion(
      admin.page,
      admin.page.getByRole("region", { name: "Issued token settings table" }),
    );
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

test("keyboard operation creates a repository without pointer input", async ({
  browser,
  browserName,
}) => {
  const { context, page } = await contextWithState(browser, seeded.adminStorageState);
  const slug = `keyboard-${nonce}`;
  await page.goto(`${origin}/admin/repositories`);
  const createButton = page.getByRole("button", { name: "Create repository" });
  await createButton.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#repository-create-dialog")).toBeVisible();
  await page.locator("#repository-slug").focus();
  await page.keyboard.type(slug);
  await page.keyboard.press("Tab");
  await expect(page.locator("#repository-display-name")).toBeFocused();
  await page.keyboard.type(`Keyboard ${nonce}`);
  await page.keyboard.press("Tab");
  await expect(page.locator("#repository-visibility")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#repository-version-policy")).toBeFocused();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(page.locator('#repository-create-dialog [name="allowRedeploy"]')).toBeFocused();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const submit = page.locator("#repository-create-dialog").getByRole("button", {
    name: "Create repository",
  });
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-repository-create-status]")).toContainText(/created/i);
  await page.reload();
  const createdRepositoryRow = repositoryRow(page, slug);
  for (
    let pageIndex = 0;
    pageIndex < 100 && (await createdRepositoryRow.count()) === 0;
    pageIndex += 1
  ) {
    const nextAdminPage = page.getByRole("link", { name: "Next repositories", exact: true });
    if ((await nextAdminPage.count()) === 0) break;
    await nextAdminPage.click();
  }
  await expect(createdRepositoryRow).toBeVisible();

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
