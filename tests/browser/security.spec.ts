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
