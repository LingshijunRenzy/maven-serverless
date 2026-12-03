import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApplication } from "../../../src/index";
import {
  authorization,
  cleanupMaven,
  mavenRequest,
  readResponseBytes,
  seedMaven,
  uploadBytes,
} from "../maven/helpers";

const CROSS_ORIGIN_RESOURCE_POLICY = "same-origin";

function expectCorp(response: Response, label: string): void {
  expect(response.headers.get("Cross-Origin-Resource-Policy"), label).toBe(
    CROSS_ORIGIN_RESOURCE_POLICY,
  );
}

describe("Maven cross-origin resource policy", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(cleanupMaven);

  it("marks public and private artifacts, ranges, conditionals, checksums, and errors", async () => {
    const app = createApplication();
    const path = "com/acme/corp/1.0/corp-1.0.jar";
    const bytes = new TextEncoder().encode("cross-origin resource policy");

    for (const visibility of ["public", "private"] as const) {
      const fixture = await seedMaven({ visibility, versionPolicy: "mixed" });
      expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);
      const headers =
        visibility === "private" ? { Authorization: authorization(fixture) } : undefined;

      const get = await mavenRequest(app, fixture, path, headers === undefined ? {} : { headers });
      expect(get.status, visibility).toBe(200);
      expect(await readResponseBytes(get)).toEqual(bytes);
      expectCorp(get, `${visibility} GET`);

      const head = await mavenRequest(app, fixture, path, {
        method: "HEAD",
        ...(headers === undefined ? {} : { headers }),
      });
      expect(head.status, visibility).toBe(200);
      expectCorp(head, `${visibility} HEAD`);

      const range = await mavenRequest(app, fixture, path, {
        headers: { ...headers, Range: "bytes=0-3" },
      });
      expect(range.status, visibility).toBe(206);
      expect(await readResponseBytes(range)).toEqual(bytes.slice(0, 4));
      expectCorp(range, `${visibility} range`);

      const etag = get.headers.get("ETag") ?? "";
      const notModified = await mavenRequest(app, fixture, path, {
        headers: { ...headers, "If-None-Match": etag },
      });
      expect(notModified.status, visibility).toBe(304);
      expectCorp(notModified, `${visibility} conditional`);

      const checksum = await mavenRequest(app, fixture, `${path}.sha256`, {
        ...(headers === undefined ? {} : { headers }),
      });
      expect(checksum.status, visibility).toBe(200);
      expectCorp(checksum, `${visibility} checksum`);

      const checksumEtag = checksum.headers.get("ETag") ?? "";
      const checksumNotModified = await mavenRequest(app, fixture, `${path}.sha256`, {
        headers: { ...headers, "If-None-Match": checksumEtag },
      });
      expect(checksumNotModified.status, visibility).toBe(304);
      expectCorp(checksumNotModified, `${visibility} checksum conditional`);
    }

    const privateFixture = await seedMaven({ visibility: "private", versionPolicy: "mixed" });
    const unauthorized = await mavenRequest(app, privateFixture, path);
    expect(unauthorized.status).toBe(401);
    expectCorp(unauthorized, "authentication error");
    expect((await uploadBytes(app, privateFixture, path, bytes)).status).toBe(201);

    const missing = await mavenRequest(app, privateFixture, "com/acme/corp/1.0/missing.jar", {
      headers: { Authorization: authorization(privateFixture) },
    });
    expect(missing.status).toBe(404);
    expectCorp(missing, "missing artifact");

    const rangeError = await mavenRequest(app, privateFixture, path, {
      headers: {
        Authorization: authorization(privateFixture),
        Range: "bytes=9999-",
      },
    });
    expect(rangeError.status).toBe(416);
    expectCorp(rangeError, "range error");

    const missingChecksum = await mavenRequest(
      app,
      privateFixture,
      "com/acme/corp/1.0/missing.jar.sha256",
      { headers: { Authorization: authorization(privateFixture) } },
    );
    expect(missingChecksum.status).toBe(404);
    expectCorp(missingChecksum, "missing checksum");

    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files").first<{ count: number }>(),
    ).toEqual({ count: 3 });
  });
});
