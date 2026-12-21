import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
} from "@playwright/test";

export const origin = requiredEnvironment("BROWSER_TEST_ORIGIN");
export const bootstrapSecret = requiredEnvironment("BROWSER_TEST_BOOTSTRAP_SECRET");
export const runDirectory = requiredEnvironment("BROWSER_TEST_RUN_DIR");
export const nonce = randomBytes(6).toString("hex");
export const repositorySlug = `browser-${nonce}`;

export const filePath = "com/acme/demo/1.0.0/demo-1.0.0.jar";
export const deleteFilePath = "com/acme/delete-fixture/1.0.0/delete-fixture-1.0.0.jar";
export const directoryDeleteFilePath = "com/acme/directory-delete/1.0.0/directory-delete-1.0.0.jar";
export const directoryDeleteFileBody = Buffer.from(`maven-serverless directory delete ${nonce}`);
export const directoryDeleteFileSha256 = createHash("sha256")
  .update(directoryDeleteFileBody)
  .digest("hex");
export const recursiveDeleteDirectoryPath = "com/acme/recursive-only/child";
export const recursiveDeleteFilePath = `${recursiveDeleteDirectoryPath}/1.0.0/child-1.0.0.jar`;
export const recursiveDeleteSecondFilePath = `${recursiveDeleteDirectoryPath}/1.0.0/child-1.0.0-sources.jar`;
export const recursiveDeleteFileBody = Buffer.from(`maven-serverless recursive delete ${nonce}`);
export const fileBody = Buffer.from(
  `maven-serverless browser fixture ${nonce}\u0000${"artifact-byte,".repeat(128)}`,
);
export const deleteFileBody = Buffer.from(`maven-serverless delete fixture ${nonce}`);
export const deleteFileSha256 = createHash("sha256").update(deleteFileBody).digest("hex");
export const fileSha256 = createHash("sha256").update(fileBody).digest("hex");
export const siblingPath = "com/acmecorp/hidden/1.0.0/hidden-1.0.0.jar";
export const crossOriginImagePath = "com/acme/images/1.0.0/images-1.0.0.png";
export const crossOriginImageBody = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nDkAAAAASUVORK5CYII=",
  "base64",
);

export interface TokenCredential {
  readonly tokenId: string;
  readonly secret: string;
}

export interface SeededState {
  readonly admin: TokenCredential;
  readonly service: TokenCredential;
  readonly adminStorageState: Awaited<ReturnType<APIRequestContext.storageState>>;
  readonly serviceStorageState: Awaited<ReturnType<APIRequestContext.storageState>>;
  readonly repositoryId: string;
  readonly repositoryRevision: number;
  readonly repositorySlug: string;
  readonly filePath: string;
  readonly deleteFilePath: string;
  readonly deleteFileSha256: string;
  readonly directoryDeleteFilePath: string;
  readonly directoryDeleteFileSha256: string;
  readonly recursiveDeleteDirectoryPath: string;
  readonly recursiveDeleteFilePath: string;
  readonly recursiveDeleteSecondFilePath: string;
  readonly siblingPath: string;
  readonly crossOriginImagePath: string;
  readonly fileSha256: string;
  readonly fileBodyBase64: string;
}

export interface RepositoryDocument {
  readonly id: string;
  readonly slug: string;
  readonly revision: number;
  readonly etag: string;
}

export interface SessionDocument {
  readonly identity: {
    readonly tokenId: string;
    readonly role: "admin" | "service";
  } | null;
  readonly csrfToken: string | null;
  readonly expiresAt: number | null;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required; run node scripts/test-browser.mjs`);
  }
  return value;
}

async function expectStatus(response: APIResponse, expected: number): Promise<void> {
  if (response.status() !== expected) {
    const text = await response.text();
    throw new Error(
      `${new URL(response.url()).pathname} returned ${response.status()} instead of ${expected}: ${text.slice(0, 240)}`,
    );
  }
}

function writeHeaders(csrfToken: string | null): Record<string, string> {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    Origin: origin,
    ...(csrfToken === null ? {} : { "X-CSRF-Token": csrfToken }),
  };
}

async function createSession(
  browser: Browser,
  credential: TokenCredential,
): Promise<{
  readonly storageState: Awaited<ReturnType<APIRequestContext.storageState>>;
  readonly session: SessionDocument;
}> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${origin}/login`);
  const login = await page.request.post(`${origin}/api/v1/session`, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Origin: origin,
    },
    data: credential,
  });
  await expectStatus(login, 200);
  const sessionResponse = await page.request.get(`${origin}/api/v1/session`);
  await expectStatus(sessionResponse, 200);
  const session = (await sessionResponse.json()) as SessionDocument;
  const storageState = await page.request.storageState();
  await context.close();
  return { storageState, session };
}

export async function seedBrowserState(
  browser: Browser,
  request: APIRequestContext,
  browserName: string,
): Promise<SeededState> {
  const statePath = resolve(runDirectory, `browser-test-state-${browserName}.json`);
  if (existsSync(statePath)) {
    return JSON.parse(readFileSync(statePath, "utf8")) as SeededState;
  }

  const bootstrap = await request.post(`${origin}/api/v1/bootstrap`, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    data: { secret: bootstrapSecret },
  });
  let admin: TokenCredential;
  if (bootstrap.status() === 201) {
    const bootstrapPayload = (await bootstrap.json()) as {
      installed: boolean;
      token: TokenCredential & { role: string };
    };
    expect(bootstrapPayload.installed).toBe(true);
    expect(bootstrapPayload.token.role).toBe("admin");
    expect(bootstrapPayload.token.tokenId).toMatch(/^t_[A-Za-z0-9_-]{16}$/u);
    expect(bootstrapPayload.token.secret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    admin = {
      tokenId: bootstrapPayload.token.tokenId,
      secret: bootstrapPayload.token.secret,
    };
  } else if (bootstrap.status() === 409 && browserName !== "chromium") {
    const chromiumStatePath = resolve(runDirectory, "browser-test-state-chromium.json");
    if (!existsSync(chromiumStatePath)) {
      await expectStatus(bootstrap, 201);
      throw new Error("Chromium browser state is unavailable for this project seed");
    }
    const chromiumState = JSON.parse(readFileSync(chromiumStatePath, "utf8")) as SeededState;
    const issuerContext = await browser.newContext({
      storageState: chromiumState.adminStorageState,
    });
    try {
      const issuerPage = await issuerContext.newPage();
      await issuerPage.goto(`${origin}/admin/repositories`);
      const issued = await authenticatedFetch<{
        readonly token: { readonly tokenId: string };
        readonly secret: string;
      }>(issuerPage, "/api/v1/tokens", {
        method: "POST",
        body: {
          tag: `Browser ${browserName} admin`,
          role: "admin",
          expiresIn: 1,
          expiresUnit: "year",
          grants: [],
        },
      });
      expect(issued.status).toBe(201);
      admin = {
        tokenId: issued.body.token.tokenId,
        secret: issued.body.secret,
      };
    } finally {
      await issuerContext.close();
    }
  } else {
    await expectStatus(bootstrap, 201);
    throw new Error("Browser fixture bootstrap returned an unexpected response");
  }
  const adminSession = await createSession(browser, admin);
  expect(adminSession.session.identity?.role).toBe("admin");
  expect(adminSession.session.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);

  const adminContext = await browser.newContext({
    storageState: adminSession.storageState,
  });
  const adminPage = await adminContext.newPage();
  const repository = await adminPage.request.post(`${origin}/api/v1/repositories`, {
    headers: writeHeaders(adminSession.session.csrfToken),
    data: {
      slug: repositorySlug,
      displayName: `Browser ${nonce}`,
      visibility: "private",
      versionPolicy: "mixed",
      allowRedeploy: false,
    },
  });
  await expectStatus(repository, 201);
  const repositoryDocument = (await repository.json()) as RepositoryDocument;
  expect(repositoryDocument.slug).toBe(repositorySlug);

  const uploads = await Promise.all(
    [
      { path: filePath, body: fileBody, contentType: "application/octet-stream" },
      {
        path: siblingPath,
        body: Buffer.from(`hidden sibling ${nonce}`),
        contentType: "application/octet-stream",
      },
      {
        path: deleteFilePath,
        body: deleteFileBody,
        contentType: "application/octet-stream",
      },
      {
        path: directoryDeleteFilePath,
        body: directoryDeleteFileBody,
        contentType: "application/octet-stream",
      },
      {
        path: recursiveDeleteFilePath,
        body: recursiveDeleteFileBody,
        contentType: "application/octet-stream",
      },
      {
        path: recursiveDeleteSecondFilePath,
        body: recursiveDeleteFileBody,
        contentType: "application/octet-stream",
      },
      { path: crossOriginImagePath, body: crossOriginImageBody, contentType: "image/png" },
    ].map(({ path, body }) =>
      adminPage.request.put(`${origin}/maven/${repositorySlug}/${path}`, {
        headers: {
          "Content-Type": "application/octet-stream",
          Origin: origin,
          "X-CSRF-Token": adminSession.session.csrfToken ?? "",
        },
        data: body,
      }),
    ),
  );
  await Promise.all(uploads.map((response) => expectStatus(response, 201)));

  const tokenIssue = await adminPage.request.post(`${origin}/api/v1/tokens`, {
    headers: writeHeaders(adminSession.session.csrfToken),
    data: {
      tag: `browser service ${nonce}`,
      role: "service",
      expiresIn: 1,
      expiresUnit: "day",
      grants: [
        {
          repositoryId: repositoryDocument.id,
          prefix: "com/acme",
          capability: "read",
        },
        {
          repositoryId: repositoryDocument.id,
          prefix: "com/acme",
          capability: "deploy",
        },
        {
          repositoryId: repositoryDocument.id,
          prefix: "com/acme",
          capability: "delete",
        },
      ],
    },
  });
  await expectStatus(tokenIssue, 201);
  const tokenPayload = (await tokenIssue.json()) as {
    token: { tokenId: string };
    secret: string;
  };
  const service = {
    tokenId: tokenPayload.token.tokenId,
    secret: tokenPayload.secret,
  };
  const serviceSession = await createSession(browser, service);
  expect(serviceSession.session.identity?.role).toBe("service");

  await adminContext.close();
  const state: SeededState = {
    admin,
    service,
    adminStorageState: adminSession.storageState,
    serviceStorageState: serviceSession.storageState,
    repositoryId: repositoryDocument.id,
    repositoryRevision: repositoryDocument.revision,
    repositorySlug,
    filePath,
    deleteFilePath,
    deleteFileSha256,
    directoryDeleteFilePath,
    directoryDeleteFileSha256,
    recursiveDeleteDirectoryPath,
    recursiveDeleteFilePath,
    recursiveDeleteSecondFilePath,
    siblingPath,
    crossOriginImagePath,
    fileSha256,
    fileBodyBase64: fileBody.toString("base64"),
  };
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(statePath, 0o600);
  return state;
}

export async function openContext(
  browser: Browser,
  storageState: SeededState["adminStorageState"],
  viewport = { width: 1_440, height: 1_000 },
): Promise<{ readonly context: BrowserContext; readonly page: Page }> {
  const context = await browser.newContext({
    acceptDownloads: true,
    baseURL: origin,
    viewport,
  });
  await context.addCookies(storageState.cookies);
  const page = await context.newPage();
  return { context, page };
}

export async function authenticatedFetch<T>(
  page: Page,
  path: string,
  init: {
    readonly method?: "GET" | "POST" | "PATCH" | "DELETE";
    readonly body?: unknown;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): Promise<{ readonly status: number; readonly body: T }> {
  return page.evaluate(
    async ({ apiPath, requestInit }) => {
      const method = requestInit.method ?? "GET";
      const sessionResponse = await fetch("/api/v1/session", {
        credentials: "same-origin",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const session = sessionResponse.ok ? await sessionResponse.json() : { csrfToken: null };
      const headers: Record<string, string> = {
        Accept: "application/json",
        ...requestInit.headers,
      };
      if (requestInit.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      if (typeof session?.csrfToken === "string") {
        headers["X-CSRF-Token"] = session.csrfToken;
      }
      const response = await fetch(apiPath, {
        method,
        cache: "no-store",
        credentials: "same-origin",
        headers,
        ...(requestInit.body === undefined ? {} : { body: JSON.stringify(requestInit.body) }),
      });
      let body = null;
      if (response.status !== 204) {
        body = await response.json().catch(() => null);
      }
      return { status: response.status, body };
    },
    { apiPath: path, requestInit: init },
  );
}

export async function assertNoCredentialPersistence(
  page: Page,
  secrets: readonly string[],
  navigatedUrls: readonly string[],
): Promise<void> {
  const leakSources = await page.evaluate(async (candidateSecrets) => {
    const values: Array<{ readonly source: string; readonly value: string }> = [
      { source: "URL", value: window.location.href },
      { source: "referrer", value: document.referrer },
      { source: "document.cookie", value: document.cookie },
    ];
    for (const [key, value] of Object.entries(window.localStorage)) {
      values.push({ source: `localStorage:${key}`, value });
    }
    for (const [key, value] of Object.entries(window.sessionStorage)) {
      values.push({ source: `sessionStorage:${key}`, value });
    }

    if (typeof indexedDB.databases === "function") {
      for (const databaseInfo of await indexedDB.databases()) {
        if (databaseInfo.name === undefined) {
          continue;
        }
        const database = await new Promise<IDBDatabase | null>((resolveDatabase) => {
          const request = indexedDB.open(databaseInfo.name ?? "");
          request.onsuccess = () => resolveDatabase(request.result);
          request.onerror = () => resolveDatabase(null);
          request.onblocked = () => resolveDatabase(null);
        });
        if (database === null) {
          continue;
        }
        for (const storeName of database.objectStoreNames) {
          const records = await new Promise<unknown[]>((resolveRecords) => {
            const transaction = database.transaction(storeName, "readonly");
            const request = transaction.objectStore(storeName).getAll();
            request.onsuccess = () => resolveRecords(request.result as unknown[]);
            request.onerror = () => resolveRecords([]);
          });
          values.push({
            source: `indexedDB:${databaseInfo.name}/${storeName}`,
            value: JSON.stringify(records),
          });
        }
        database.close();
      }
    }

    return values
      .filter(({ value }) => candidateSecrets.some((secret) => value.includes(secret)))
      .map(({ source }) => source);
  }, secrets);

  const leakedUrls = navigatedUrls.filter((url) => secrets.some((secret) => url.includes(secret)));
  expect([...leakSources, ...leakedUrls.map(() => "browser navigation URL")]).toEqual([]);
}

export async function expectPlainHttpError(
  response: APIResponse,
  expectedStatuses: readonly number[],
): Promise<void> {
  expect(expectedStatuses).toContain(response.status());
  const contentType = response.headers()["content-type"] ?? "";
  expect(contentType).toContain("text/plain");
  const body = await response.text();
  expect(body).not.toContain("<!doctype html>");
  expect(body).not.toContain("<html");
}

export function mavenPath(slug: string, path: string): string {
  return `/maven/${slug}/${path}`;
}

export function browsePath(slug: string, path = ""): string {
  return `/browse/${slug}/${path}`;
}
