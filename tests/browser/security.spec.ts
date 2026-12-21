import { expect, test } from "@playwright/test";

import {
  crossOriginImagePath,
  mavenPath,
  origin,
  type SeededState,
  seedBrowserState,
} from "./support";

let seeded: SeededState;

test.beforeAll(async ({ browser, browserName, request }) => {
  seeded = await seedBrowserState(browser, request, browserName);
});

test("SEC-SR-04 applies CORP to real same-origin and cross-origin image loads", async ({
  browser,
}) => {
  const context = await browser.newContext({ storageState: seeded.adminStorageState });
  try {
    const page = await context.newPage();
    const privateImageUrl = `${origin}${mavenPath(seeded.repositorySlug, crossOriginImagePath)}`;
    const delivered = await page.request.get(privateImageUrl);
    expect(delivered.status()).toBe(200);
    expect(delivered.headers()["cross-origin-resource-policy"]).toBe("same-origin");

    await page.goto(`${origin}/`);
    const sameOrigin = await page.evaluate(
      async (url) =>
        new Promise<{
          readonly loaded: boolean;
          readonly width: number;
          readonly height: number;
        }>((resolve) => {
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
              resolve({
                loaded: false,
                width: image.naturalWidth,
                height: image.naturalHeight,
              }),
            { once: true },
          );
          image.src = url;
        }),
      privateImageUrl,
    );
    expect(sameOrigin).toEqual({ loaded: true, width: 1, height: 1 });

    const serviceUrl = new URL(origin);
    const servicePort = Number(serviceUrl.port);
    const attackPort = servicePort === 65_535 ? 65_534 : servicePort + 1;
    const attackOrigin = `${serviceUrl.protocol}//${serviceUrl.hostname}:${attackPort}`;
    await page.route(`${attackOrigin}/security-corp`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<!doctype html><img id="private-probe" src="${privateImageUrl}">`,
      }),
    );
    await page.goto(`${attackOrigin}/security-corp`);
    const crossOrigin = await page.locator("#private-probe").evaluate(async (element) => {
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
    expect(crossOrigin).toEqual({ loaded: false, width: 0, height: 0 });
  } finally {
    await context.close();
  }
});

test("CORS lets an allowlisted browser origin read public APIs and blocks other origins and writes", async ({
  browser,
}) => {
  const serviceUrl = new URL(origin);
  const servicePort = Number(serviceUrl.port);
  const allowedOrigin = `http://localhost:${servicePort}`;
  const blockedPort = servicePort === 65_535 ? 65_534 : servicePort + 1;
  const blockedOrigin = `${serviceUrl.protocol}//${serviceUrl.hostname}:${blockedPort}`;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const pageBody = "<!doctype html><html><body>CORS probe</body></html>";
    await page.route(`${blockedOrigin}/cors-probe`, (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: pageBody }),
    );

    await page.goto(`${allowedOrigin}/assets/baseline.txt`);
    const allowed = await page.evaluate(async (apiOrigin) => {
      try {
        const response = await fetch(`${apiOrigin}/api/v1/repositories`, {
          mode: "cors",
          credentials: "omit",
          cache: "no-store",
          headers: { "X-Request-ID": "cors-browser-probe" },
        });
        const body = (await response.json()) as { readonly items?: readonly unknown[] };
        return {
          type: response.type,
          status: response.status,
          requestId: response.headers.get("x-request-id"),
          itemsIsArray: Array.isArray(body.items),
        };
      } catch (error) {
        return {
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        };
      }
    }, origin);
    if ("error" in allowed) {
      throw new Error(`Allowed CORS browser fetch failed: ${allowed.error}`);
    }
    expect(allowed).toEqual({
      type: "cors",
      status: 200,
      requestId: expect.stringMatching(/^req_/u),
      itemsIsArray: true,
    });

    const write = await page.evaluate(async (apiOrigin) => {
      try {
        await fetch(`${apiOrigin}/api/v1/session`, {
          method: "POST",
          mode: "cors",
          credentials: "omit",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tokenId: "invalid", secret: "invalid" }),
        });
        return "allowed";
      } catch {
        return "blocked";
      }
    }, origin);
    expect(write).toBe("blocked");

    await page.goto(`${blockedOrigin}/cors-probe`);
    const blocked = await page.evaluate(async (apiOrigin) => {
      try {
        await fetch(`${apiOrigin}/healthz`, { mode: "cors", credentials: "omit" });
        return "allowed";
      } catch {
        return "blocked";
      }
    }, origin);
    expect(blocked).toBe("blocked");
  } finally {
    await context.close();
  }
});
