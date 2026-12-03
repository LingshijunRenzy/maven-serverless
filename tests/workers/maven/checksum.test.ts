import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApplication } from "../../../src/index";
import {
  addMavenToken,
  authorization,
  cleanupMaven,
  mavenRequest,
  oversizedOpenStream,
  seedMaven,
  uploadBytes,
} from "./helpers";

async function digestHex(algorithm: "MD5" | "SHA-1" | "SHA-256" | "SHA-512", bytes: Uint8Array) {
  return Array.from(new Uint8Array(await crypto.subtle.digest(algorithm, bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return digestHex("SHA-256", bytes);
}

describe("Maven virtual checksum resources", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(cleanupMaven);

  it("serves all four checksum representations and accepts matching client checksum PUTs", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/checksum/1.0/checksum-1.0.jar";
    const bytes = new TextEncoder().encode("checksum source bytes");
    expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);

    const algorithms = [
      { suffix: "md5", digest: await digestHex("MD5", bytes) },
      { suffix: "sha1", digest: await digestHex("SHA-1", bytes) },
      { suffix: "sha256", digest: await digestHex("SHA-256", bytes) },
      { suffix: "sha512", digest: await digestHex("SHA-512", bytes) },
    ] as const;

    for (const algorithm of algorithms) {
      const checksumPath = `${path}.${algorithm.suffix}`;
      const expectedBody = new TextEncoder().encode(`${algorithm.digest}\n`);
      const response = await mavenRequest(app, fixture, checksumPath, {
        headers: { Authorization: authorization(fixture) },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(`${algorithm.digest}\n`);
      expect(response.headers.get("Content-Length")).toBe(String(expectedBody.byteLength));
      expect(response.headers.get("ETag")).toBe(`"${await sha256Hex(expectedBody)}"`);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Accept-Ranges")).toBeNull();

      const ignoredRange = await mavenRequest(app, fixture, checksumPath, {
        headers: {
          Authorization: authorization(fixture),
          Range: "bytes=0-1",
        },
      });
      expect(ignoredRange.status).toBe(200);
      expect(await ignoredRange.text()).toBe(`${algorithm.digest}\n`);

      const head = await mavenRequest(app, fixture, checksumPath, {
        method: "HEAD",
        headers: {
          Authorization: authorization(fixture),
          Range: "bytes=0-1",
        },
      });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      expect(head.headers.get("Content-Length")).toBe(String(expectedBody.byteLength));

      const accepted = await mavenRequest(app, fixture, checksumPath, {
        method: "PUT",
        headers: {
          Authorization: authorization(fixture),
          "Content-Type": "text/plain",
        },
        body: new TextEncoder().encode(`${algorithm.digest.toUpperCase()}  checksum-1.0.jar`),
      });
      expect(accepted.status).toBe(204);
    }

    const sidecarEtag = (
      await mavenRequest(app, fixture, `${path}.sha256`, {
        headers: { Authorization: authorization(fixture) },
      })
    ).headers.get("ETag");
    const conditional = await mavenRequest(app, fixture, `${path}.sha256`, {
      headers: {
        Authorization: authorization(fixture),
        "If-None-Match": sidecarEtag ?? "",
      },
    });
    expect(conditional.status).toBe(304);
  });

  it("accepts GNU binary-marker format and checksums of signature attachments", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const signaturePath = "com/acme/signed/1.0/signed-1.0.jar.asc";
    const signature = new TextEncoder().encode("signature bytes");
    expect((await uploadBytes(app, fixture, signaturePath, signature)).status).toBe(201);
    const sha1 = await digestHex("SHA-1", signature);

    const verify = await mavenRequest(app, fixture, `${signaturePath}.sha1`, {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body: new TextEncoder().encode(`${sha1} *signed-1.0.jar.asc`),
    });
    expect(verify.status).toBe(204);

    const sidecar = await mavenRequest(app, fixture, `${signaturePath}.sha1`, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(sidecar.status).toBe(200);
    expect(await sidecar.text()).toBe(`${sha1}\n`);
  });

  it("rejects malformed, stale, oversized, and checksum-of-checksum requests", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/checks/1.0/checks-1.0.jar";
    const bytes = new TextEncoder().encode("checks");
    expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);
    const sha1 = await digestHex("SHA-1", bytes);

    const wrongLength = await mavenRequest(app, fixture, `${path}.sha1`, {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body: new TextEncoder().encode("abc"),
    });
    expect(wrongLength.status).toBe(400);

    const wrongFilename = await mavenRequest(app, fixture, `${path}.sha1`, {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body: new TextEncoder().encode(`${sha1} other.jar`),
    });
    expect(wrongFilename.status).toBe(400);

    const mismatch = await mavenRequest(app, fixture, `${path}.sha1`, {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body: new TextEncoder().encode("0".repeat(40)),
    });
    expect(mismatch.status).toBe(409);
    const unchanged = await mavenRequest(app, fixture, `${path}.sha1`, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(await unchanged.text()).toBe(`${sha1}\n`);

    const oversizedSource = oversizedOpenStream(new Uint8Array(4_097));
    const oversized = await mavenRequest(app, fixture, `${path}.sha1`, {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body: oversizedSource.stream,
    });
    expect(oversized.status).toBe(413);
    expect(oversizedSource.cancelled).toBe(true);
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files
        WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, `${path}.sha1`)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });

    const checksumOfChecksum = await mavenRequest(app, fixture, `${path}.sha1.sha1`, {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body: new TextEncoder().encode(sha1),
    });
    expect(checksumOfChecksum.status).toBe(400);

    const missingParent = await mavenRequest(
      app,
      fixture,
      "com/acme/missing/1.0/missing-1.0.jar.sha1",
      {
        method: "PUT",
        headers: { Authorization: authorization(fixture) },
        body: new TextEncoder().encode("0".repeat(40)),
      },
    );
    expect(missingParent.status).toBe(404);
  });

  it("authenticates unsupported methods before returning Allow", async () => {
    const fixture = await seedMaven({ visibility: "private" });
    const app = createApplication();
    const path = "com/acme/method/1.0/method-1.0.jar";
    const anonymous = await mavenRequest(app, fixture, path, { method: "POST" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("Allow")).toBeNull();

    const authenticated = await mavenRequest(app, fixture, path, {
      method: "POST",
      headers: { Authorization: authorization(fixture) },
    });
    expect(authenticated.status).toBe(405);
    expect(authenticated.headers.get("Allow")).toBe("GET, HEAD, PUT, DELETE");

    const checksumDelete = await mavenRequest(app, fixture, `${path}.sha1`, {
      method: "DELETE",
      headers: { Authorization: authorization(fixture) },
    });
    expect(checksumDelete.status).toBe(405);
    expect(checksumDelete.headers.get("Allow")).toBe("GET, HEAD, PUT");
  });

  it("uses the parent path for deploy verification and read checksum authorization", async () => {
    const fixture = await seedMaven({
      visibility: "private",
      versionPolicy: "mixed",
    });
    const app = createApplication();
    const path = "com/acme/parent/1.0/parent-1.0.jar";
    const bytes = new TextEncoder().encode("parent");
    expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);
    const sha256 = await digestHex("SHA-256", bytes);
    const readToken = await addMavenToken(fixture.repositoryId, {
      tokenRole: "service",
      capabilities: ["read"],
      grantPrefix: path,
    });
    const deployToken = await addMavenToken(fixture.repositoryId, {
      tokenRole: "service",
      capabilities: ["deploy"],
      grantPrefix: path,
    });
    const readFixture = { ...fixture, token: readToken };
    const deployFixture = { ...fixture, token: deployToken };

    const allowedRead = await mavenRequest(app, readFixture, `${path}.sha256`, {
      headers: { Authorization: authorization(readFixture) },
    });
    expect(allowedRead.status).toBe(200);

    const deniedDeploy = await mavenRequest(app, readFixture, `${path}.sha256`, {
      method: "PUT",
      headers: { Authorization: authorization(readFixture) },
      body: new TextEncoder().encode(sha256),
    });
    expect(deniedDeploy.status).toBe(403);

    const deployVerified = await mavenRequest(app, deployFixture, `${path}.sha256`, {
      method: "PUT",
      headers: { Authorization: authorization(deployFixture) },
      body: new TextEncoder().encode(sha256),
    });
    expect(deployVerified.status).toBe(204);

    const deniedRead = await mavenRequest(app, deployFixture, `${path}.sha256`, {
      headers: { Authorization: authorization(deployFixture) },
    });
    expect(deniedRead.status).toBe(403);
  });

  it("switches checksum ETag after metadata replacement and rejects the old INM", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/switch/maven-metadata.xml";
    const first = new TextEncoder().encode(
      "<metadata><groupId>com.acme</groupId><artifactId>switch</artifactId><versioning><versions><version>1.0</version></versions></versioning></metadata>",
    );
    const second = new TextEncoder().encode(
      "<metadata><groupId>com.acme</groupId><artifactId>switch</artifactId><versioning><versions><version>2.0</version></versions></versioning></metadata>",
    );
    expect((await uploadBytes(app, fixture, path, first)).status).toBe(201);
    const firstSidecar = await mavenRequest(app, fixture, `${path}.sha1`, {
      headers: { Authorization: authorization(fixture) },
    });
    const firstEtag = firstSidecar.headers.get("ETag") ?? "";
    expect(await firstSidecar.text()).toBe(`${await digestHex("SHA-1", first)}\n`);

    expect((await uploadBytes(app, fixture, path, second)).status).toBe(204);
    const secondSidecar = await mavenRequest(app, fixture, `${path}.sha1`, {
      headers: { Authorization: authorization(fixture) },
    });
    const secondEtag = secondSidecar.headers.get("ETag") ?? "";
    expect(await secondSidecar.text()).toBe(`${await digestHex("SHA-1", second)}\n`);
    expect(secondEtag).not.toBe(firstEtag);

    const oldConditional = await mavenRequest(app, fixture, `${path}.sha1`, {
      headers: {
        Authorization: authorization(fixture),
        "If-None-Match": firstEtag,
      },
    });
    expect(oldConditional.status).toBe(200);
    expect(await oldConditional.text()).toBe(`${await digestHex("SHA-1", second)}\n`);
  });
});
