import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApplication } from "../../../src/index";
import {
  authorization,
  cleanupMaven,
  mavenRequest,
  mavenRepositoryUrl,
  oversizedOpenStream,
  readResponseBytes,
  requestUrl,
  seedMaven,
  uploadBytes,
} from "./helpers";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

describe("Maven upload and download vertical slice", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(cleanupMaven);

  it("publishes, retries, conflicts, and serves the current pointer with Maven headers", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/demo/1.0.0/demo-1.0.0.jar";
    const bytes = new TextEncoder().encode("first jar bytes");

    const created = await uploadBytes(app, fixture, path, bytes);
    expect(created.status).toBe(201);
    expect(await created.text()).toBe("");
    const pointerBeforeRetry = await env.DB.prepare(`
      SELECT upload_id, committed_at FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ upload_id: string; committed_at: number }>();

    const identical = await uploadBytes(app, fixture, path, bytes);
    expect(identical.status).toBe(204);
    expect(
      await env.DB.prepare(`
        SELECT upload_id, committed_at FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, path)
        .first<{ upload_id: string; committed_at: number }>(),
    ).toEqual(pointerBeforeRetry);

    const conflict = await uploadBytes(
      app,
      fixture,
      path,
      new TextEncoder().encode("different jar bytes"),
    );
    expect(conflict.status).toBe(409);

    const response = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(response.status).toBe(200);
    expect(await readResponseBytes(response)).toEqual(bytes);
    expect(response.headers.get("ETag")).toBe(`"${await sha256Hex(bytes)}"`);
    expect(response.headers.get("Content-Length")).toBe(String(bytes.byteLength));
    const lastModified = response.headers.get("Last-Modified") ?? "";
    expect(lastModified).toMatch(/GMT$/);
    expect(new Date(lastModified).getTime() % 1_000).toBe(0);
    expect(new Date(lastModified).getTime()).toBe(
      Math.floor((pointerBeforeRetry?.committed_at ?? 0) / 1_000) * 1_000,
    );
    expect(response.headers.get("Content-Type")).toBe("application/java-archive");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="demo-1\.0\.0\.jar"; filename\*=UTF-8''/,
    );
    expect(response.headers.get("X-Request-ID")).toMatch(/^req_/);

    const head = await mavenRequest(app, fixture, path, {
      method: "HEAD",
      headers: { Authorization: authorization(fixture) },
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("Content-Length")).toBe(String(bytes.byteLength));
    expect(head.headers.get("ETag")).toBe(`"${await sha256Hex(bytes)}"`);
  });

  it("stores exact metadata bytes and replaces exact metadata even when redeploy is disabled", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: false });
    const app = createApplication();
    const path = "com/acme/demo/maven-metadata.xml";
    const firstText =
      "﻿<metadata>\r\n  <groupId>com.acme</groupId>\r\n  <artifactId>demo</artifactId>\r\n  <versioning><versions><version>1.0</version></versions></versioning>\r\n</metadata>\r\n";
    const secondText =
      "﻿<metadata>\n  <groupId>com.acme</groupId>\n  <artifactId>demo</artifactId>\n  <custom keep='yes'>raw</custom>\n  <versioning><versions><version>1.1</version></versions></versioning>\n</metadata>";
    const first = new TextEncoder().encode(firstText);
    const second = new TextEncoder().encode(secondText);

    expect((await uploadBytes(app, fixture, path, first)).status).toBe(201);
    expect((await uploadBytes(app, fixture, path, second)).status).toBe(204);

    const response = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(response.status).toBe(200);
    expect(await readResponseBytes(response)).toEqual(second);
    expect(response.headers.get("Content-Type")).toBe("application/xml");
    expect(response.headers.get("ETag")).toBe(`"${await sha256Hex(second)}"`);
  });

  it("rejects invalid metadata and snapshot paths in a release repository", async () => {
    const metadataFixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const invalid = await uploadBytes(
      app,
      metadataFixture,
      "com/acme/demo/maven-metadata.xml",
      new TextEncoder().encode("<not-metadata>"),
    );
    expect(invalid.status).toBe(422);

    await cleanupMaven();
    const release = await seedMaven({ versionPolicy: "release" });
    const rejected = await uploadBytes(
      app,
      release,
      "com/acme/demo/1.0-SNAPSHOT/demo-1.0-SNAPSHOT.jar",
      new TextEncoder().encode("snapshot"),
    );
    expect(rejected.status).toBe(422);
  });

  it("rejects ordinary artifacts that do not have a four-segment Maven layout", async () => {
    const fixture = await seedMaven({ versionPolicy: "snapshot" });
    const app = createApplication();

    for (const path of ["demo-1.0.jar", "demo/1.0/demo-1.0.jar"]) {
      const response = await uploadBytes(
        app,
        fixture,
        path,
        new TextEncoder().encode("invalid layout"),
      );
      expect(response.status, path).toBe(422);
      expect(await response.text(), path).toMatch(/^INVALID_MAVEN_LAYOUT:/);

      const read = await mavenRequest(app, fixture, path, {
        headers: { Authorization: authorization(fixture) },
      });
      expect(read.status, `${path} GET`).toBe(422);
      expect(await read.text(), `${path} GET`).toMatch(/^INVALID_MAVEN_LAYOUT:/);

      const deleted = await mavenRequest(app, fixture, path, { method: "DELETE" });
      expect(deleted.status, `${path} DELETE`).toBe(422);
      expect(await deleted.text(), `${path} DELETE`).toMatch(/^INVALID_MAVEN_LAYOUT:/);
    }

    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM files WHERE repository_id = ?")
        .bind(fixture.repositoryId)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it("serves single ranges, conditions, If-Range, and HEAD range semantics", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: false });
    const app = createApplication();
    const path = "com/acme/range/1.0/range-1.0.jar";
    const bytes = new TextEncoder().encode("0123456789");
    expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);
    const etag = `"${await sha256Hex(bytes)}"`;

    const range = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=2-5",
      },
    });
    expect(range.status).toBe(206);
    expect(new TextDecoder().decode(await readResponseBytes(range))).toBe("2345");
    expect(range.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(range.headers.get("Content-Length")).toBe("4");

    const suffix = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=-3",
      },
    });
    expect(suffix.status).toBe(206);
    expect(new TextDecoder().decode(await readResponseBytes(suffix))).toBe("789");

    const ignored = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=0-1,3-4",
      },
    });
    expect(ignored.status).toBe(200);
    expect(new TextDecoder().decode(await readResponseBytes(ignored))).toBe("0123456789");

    const reversed = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=5-3",
      },
    });
    expect(reversed.status).toBe(200);
    expect(new TextDecoder().decode(await readResponseBytes(reversed))).toBe("0123456789");

    for (const largeRange of [
      "bytes=0-999999999999999999999999",
      "bytes=-999999999999999999999999",
    ]) {
      const response = await mavenRequest(app, fixture, path, {
        headers: {
          Authorization: authorization(fixture),
          Range: largeRange,
        },
      });
      expect(response.status).toBe(206);
      expect(await readResponseBytes(response)).toEqual(bytes);
    }
    const hugeStart = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=999999999999999999999999-",
      },
    });
    expect(hugeStart.status).toBe(416);

    const unsatisfiable = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=99-",
      },
    });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("Content-Range")).toBe("bytes */10");

    const head = await mavenRequest(app, fixture, path, {
      method: "HEAD",
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=0-1",
      },
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("Content-Length")).toBe("10");

    const notModified = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        "If-None-Match": `"other", W/${etag}`,
      },
    });
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");

    const failed = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        "If-Match": `"${"f".repeat(64)}"`,
      },
    });
    expect(failed.status).toBe(412);

    const ifRangeMiss = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=0-1",
        "If-Range": `"${"f".repeat(64)}"`,
      },
    });
    expect(ifRangeMiss.status).toBe(200);
    expect(new TextDecoder().decode(await readResponseBytes(ifRangeMiss))).toBe("0123456789");

    const ifRangeHit = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=0-1",
        "If-Range": etag,
      },
    });
    expect(ifRangeHit.status).toBe(206);
    expect(new TextDecoder().decode(await readResponseBytes(ifRangeHit))).toBe("01");

    const ifRangeEarlyDate = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=0-1",
        "If-Range": new Date(
          Math.floor(new Date(range.headers.get("Last-Modified") ?? "").getTime() / 1_000) * 1_000 -
            1_000,
        ).toUTCString(),
      },
    });
    expect(ifRangeEarlyDate.status).toBe(200);

    const modifiedSince = new Date(
      Math.floor(new Date(range.headers.get("Last-Modified") ?? "").getTime() / 1_000) * 1_000,
    );
    const unmodifiedFailure = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        "If-Unmodified-Since": new Date(modifiedSince.getTime() - 1_000).toUTCString(),
      },
    });
    expect(unmodifiedFailure.status).toBe(412);
    expect(
      (
        await mavenRequest(app, fixture, path, {
          headers: {
            Authorization: authorization(fixture),
            "If-Match": etag,
            "If-Unmodified-Since": new Date(modifiedSince.getTime() - 1_000).toUTCString(),
          },
        })
      ).status,
    ).toBe(200);
  });

  it("fails closed for unauthenticated and missing Maven resources without HTML fallback", async () => {
    const privateFixture = await seedMaven({ visibility: "private" });
    const app = createApplication();

    const unauthorized = await mavenRequest(
      app,
      privateFixture,
      "com/acme/missing/1.0/missing-1.0.jar",
    );
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("WWW-Authenticate")).toContain("Basic");

    const missing = await mavenRequest(
      app,
      privateFixture,
      "com/acme/missing/1.0/missing-1.0.jar",
      { headers: { Authorization: authorization(privateFixture) } },
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Content-Type")).toMatch(/^text\/plain/);
    expect(await missing.text()).not.toMatch(/<html/i);
  });

  it("allows anonymous public reads while keeping each service capability independent", async () => {
    const publicFixture = await seedMaven({
      visibility: "public",
      versionPolicy: "mixed",
    });
    const app = createApplication();
    const publicPath = "com/acme/public/1.0/public-1.0.jar";
    expect(
      (await uploadBytes(app, publicFixture, publicPath, new TextEncoder().encode("public")))
        .status,
    ).toBe(201);
    const anonymous = await mavenRequest(app, publicFixture, publicPath);
    expect(anonymous.status).toBe(200);
    expect(new TextDecoder().decode(await readResponseBytes(anonymous))).toBe("public");

    await cleanupMaven();
    const deployOnly = await seedMaven({
      visibility: "private",
      versionPolicy: "mixed",
      tokenRole: "service",
      capabilities: ["deploy"],
    });
    const deployPath = "com/acme/deploy/1.0/deploy-1.0.jar";
    expect(
      (await uploadBytes(app, deployOnly, deployPath, new TextEncoder().encode("deploy"))).status,
    ).toBe(201);
    expect(
      (
        await mavenRequest(app, deployOnly, deployPath, {
          headers: { Authorization: authorization(deployOnly) },
        })
      ).status,
    ).toBe(403);

    await cleanupMaven();
    const readOnly = await seedMaven({
      visibility: "private",
      versionPolicy: "mixed",
      tokenRole: "service",
      capabilities: ["read"],
    });
    const readWrite = await uploadBytes(
      app,
      readOnly,
      "com/acme/read/1.0/read-1.0.jar",
      new TextEncoder().encode("read"),
    );
    expect(readWrite.status).toBe(403);
  });

  it("accepts unknown-length artifacts and enforces metadata and empty-file limits", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const unknownBytes = new TextEncoder().encode("unknown length artifact");
    const unknownBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(unknownBytes);
        controller.close();
      },
    });
    const unknown = await mavenRequest(app, fixture, "com/acme/stream/1.0/stream-1.0.jar", {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body: unknownBody,
    });
    expect(unknown.status).toBe(201);

    const declaredMismatch = await uploadBytes(
      app,
      fixture,
      "com/acme/stream/1.0/mismatch-1.0.jar",
      new TextEncoder().encode("short"),
      { "Content-Length": "99" },
    );
    expect(declaredMismatch.status).toBe(400);

    const metadataSource = oversizedOpenStream(new Uint8Array(1_048_577));
    const oversized = await mavenRequest(app, fixture, "com/acme/huge/maven-metadata.xml", {
      method: "PUT",
      headers: { Authorization: authorization(fixture) },
      body: metadataSource.stream,
    });
    expect(oversized.status).toBe(413);
    expect(metadataSource.cancelled).toBe(true);
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files
        WHERE repository_id = ? AND path = 'com/acme/huge/maven-metadata.xml'
      `)
        .bind(fixture.repositoryId)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });

    const emptyPath = "com/acme/empty/1.0/empty-1.0.jar";
    const empty = await uploadBytes(app, fixture, emptyPath, new Uint8Array());
    expect(empty.status).toBe(201);
    const emptyGet = await mavenRequest(app, fixture, emptyPath, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(emptyGet.status).toBe(200);
    expect(emptyGet.headers.get("Content-Length")).toBe("0");
    expect(await readResponseBytes(emptyGet)).toEqual(new Uint8Array());
    const emptyRange = await mavenRequest(app, fixture, emptyPath, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=-1",
      },
    });
    expect(emptyRange.status).toBe(416);
    expect(emptyRange.headers.get("Content-Range")).toBe("bytes */0");
    const malformedEmptyRange = await mavenRequest(app, fixture, emptyPath, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=5-3",
      },
    });
    expect(malformedEmptyRange.status).toBe(200);
    expect(malformedEmptyRange.headers.get("Content-Length")).toBe("0");
  });

  it("uses date conditions for immutable files and ignores them for mutable metadata", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: false });
    const app = createApplication();
    const jarPath = "com/acme/dates/1.0/dates-1.0.jar";
    const metadataPath = "com/acme/dates/maven-metadata.xml";
    expect(
      (await uploadBytes(app, fixture, jarPath, new TextEncoder().encode("date jar"))).status,
    ).toBe(201);
    expect(
      (
        await uploadBytes(
          app,
          fixture,
          metadataPath,
          new TextEncoder().encode(
            "<metadata><groupId>com.acme</groupId><artifactId>dates</artifactId><versioning><versions><version>1.0</version></versions></versioning></metadata>",
          ),
        )
      ).status,
    ).toBe(201);
    const jar = await mavenRequest(app, fixture, jarPath, {
      method: "HEAD",
      headers: { Authorization: authorization(fixture) },
    });
    const metadata = await mavenRequest(app, fixture, metadataPath, {
      method: "HEAD",
      headers: { Authorization: authorization(fixture) },
    });
    const lastModified = jar.headers.get("Last-Modified") ?? "";
    expect(
      (
        await mavenRequest(app, fixture, jarPath, {
          headers: {
            Authorization: authorization(fixture),
            "If-Modified-Since": lastModified,
          },
        })
      ).status,
    ).toBe(304);
    expect(
      (
        await mavenRequest(app, fixture, metadataPath, {
          headers: {
            Authorization: authorization(fixture),
            "If-Modified-Since": metadata.headers.get("Last-Modified") ?? "",
          },
        })
      ).status,
    ).toBe(200);
  });

  it("honors allowRedeploy and snapshot policy for ordinary replacement", async () => {
    const release = await seedMaven({
      versionPolicy: "release",
      allowRedeploy: true,
    });
    const app = createApplication();
    const releasePath = "com/acme/redeploy/1.0/redeploy-1.0.jar";
    expect(
      (await uploadBytes(app, release, releasePath, new TextEncoder().encode("one"))).status,
    ).toBe(201);
    expect(
      (await uploadBytes(app, release, releasePath, new TextEncoder().encode("two"))).status,
    ).toBe(204);

    await cleanupMaven();
    const snapshots = await seedMaven({
      versionPolicy: "snapshot",
      allowRedeploy: true,
    });
    const snapshotPath = "com/acme/snapshot/1.0-SNAPSHOT/snapshot-1.0-20261201.120000-1.jar";
    expect(
      (await uploadBytes(app, snapshots, snapshotPath, new TextEncoder().encode("first"))).status,
    ).toBe(201);
    expect(
      (await uploadBytes(app, snapshots, snapshotPath, new TextEncoder().encode("second"))).status,
    ).toBe(204);
  });

  it("safely encodes Unicode attachment names", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/tést/1.0/tést-1.0.jar";
    expect(
      (await uploadBytes(app, fixture, path, new TextEncoder().encode("unicode"))).status,
    ).toBe(201);

    const response = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });
    expect(response.status).toBe(200);
    const disposition = response.headers.get("Content-Disposition") ?? "";
    expect(disposition).toContain('filename="t_st-1.0.jar"');
    expect(disposition).toContain("filename*=UTF-8''t%C3%A9st-1.0.jar");
    expect(disposition).not.toMatch(/[\r\n]/);
  });

  it("returns 404 for repository and trailing-slash directory paths but 400 for encoded traversal", async () => {
    const publicFixture = await seedMaven({ visibility: "public" });
    const app = createApplication();
    for (const trailingSlash of [false, true]) {
      const response = await requestUrl(app, mavenRepositoryUrl(publicFixture, trailingSlash));
      expect(response.status, String(trailingSlash)).toBe(404);
      expect(response.headers.get("Content-Type")).toMatch(/^text\/plain/);
      expect(await response.text()).not.toMatch(/<html/i);
    }

    await cleanupMaven();
    const fixture = await seedMaven({ visibility: "private" });
    for (const trailingSlash of [false, true]) {
      expect((await requestUrl(app, mavenRepositoryUrl(fixture, trailingSlash))).status).toBe(401);
    }
    for (const path of ["", "com/acme/directory/"]) {
      const response = await mavenRequest(app, fixture, path, {
        headers: { Authorization: authorization(fixture) },
      });
      expect(response.status, path).toBe(404);
      expect(response.headers.get("Content-Type"), path).toMatch(/^text\/plain/);
      expect(await response.text(), path).not.toMatch(/<html/i);
    }

    const encodedTraversal = await mavenRequest(app, fixture, "com/acme%252fsecret.jar", {
      headers: { Authorization: authorization(fixture) },
    });
    expect(encodedTraversal.status).toBe(400);
  });

  it("returns 409 for a file-directory conflict and no published pointer", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/conflict/1.0/blocked.jar";
    const parent = "com/acme/conflict/1.0";
    await env.DB.prepare(`
      INSERT INTO directories (repository_id, path, parent_path, name, created_at)
      VALUES (?, ?, ?, 'blocked.jar', ?)
    `)
      .bind(fixture.repositoryId, path, parent, Date.now())
      .run();

    const response = await uploadBytes(app, fixture, path, new TextEncoder().encode("blocked"));
    expect(response.status).toBe(409);
    expect(
      await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, path)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it("sets no-store, request id, nosniff, and plain errors for HTTP status families", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: false });
    const app = createApplication();
    const path = "com/acme/headers/1.0/headers-1.0.jar";
    const bytes = new TextEncoder().encode("header bytes");
    expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);
    const etag = `"${await sha256Hex(bytes)}"`;

    const responses: Array<{ response: Response; plain: boolean }> = [];
    responses.push({
      response: await mavenRequest(app, fixture, path, {
        headers: {
          Authorization: authorization(fixture),
          "If-None-Match": etag,
        },
      }),
      plain: false,
    });
    responses.push({
      response: await mavenRequest(app, fixture, path, {
        headers: {
          Authorization: authorization(fixture),
          Range: "bytes=999-",
        },
      }),
      plain: true,
    });
    responses.push({
      response: await mavenRequest(app, fixture, path),
      plain: true,
    });
    responses.push({
      response: await mavenRequest(app, fixture, "com/acme/missing/1.0/missing.jar", {
        headers: { Authorization: authorization(fixture) },
      }),
      plain: true,
    });
    responses.push({
      response: await uploadBytes(app, fixture, path, new TextEncoder().encode("different")),
      plain: true,
    });
    const pointer = await env.DB.prepare(`
      SELECT object_key FROM files WHERE repository_id = ? AND path = ?
    `)
      .bind(fixture.repositoryId, path)
      .first<{ object_key: string }>();
    await env.R2_ARTIFACTS.delete(pointer?.object_key ?? "");
    responses.push({
      response: await mavenRequest(app, fixture, path, {
        headers: { Authorization: authorization(fixture) },
      }),
      plain: true,
    });

    expect(responses.map(({ response }) => response.status)).toEqual([
      304, 416, 401, 404, 409, 503,
    ]);
    for (const { response, plain } of responses) {
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Request-ID")).toMatch(/^req_/);
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      if (plain) {
        expect(response.headers.get("Content-Type")).toMatch(/^text\/plain/);
      }
    }
  });

  it("serves uploaded HTML only as an inert attachment", async () => {
    const fixture = await seedMaven({ visibility: "public", versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/malicious/1.0/malicious.html";
    const bytes = new TextEncoder().encode("<!doctype html><script>globalThis.pwned=true</script>");
    expect(
      (
        await uploadBytes(app, fixture, path, bytes, {
          "Content-Type": "text/html",
        })
      ).status,
    ).toBe(201);

    const response = await mavenRequest(app, fixture, path);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(response.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Location")).toBeNull();
    expect(await readResponseBytes(response)).toEqual(bytes);
  });

  it("keeps representation headers consistent across GET, HEAD, 206, 304, and checksums", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed", allowRedeploy: false });
    const app = createApplication();
    const path = "com/acme/matrix/1.0/matrix-1.0.jar";
    const bytes = new TextEncoder().encode("representation matrix");
    expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);

    const get = await mavenRequest(app, fixture, path, {
      headers: { Authorization: authorization(fixture) },
    });
    const head = await mavenRequest(app, fixture, path, {
      method: "HEAD",
      headers: { Authorization: authorization(fixture) },
    });
    expect(get.status).toBe(200);
    expect(head.status).toBe(200);
    for (const header of [
      "ETag",
      "Last-Modified",
      "Content-Type",
      "Content-Disposition",
      "Accept-Ranges",
      "Content-Length",
    ]) {
      expect(head.headers.get(header), header).toBe(get.headers.get(header));
    }
    expect(await head.text()).toBe("");
    expect((await readResponseBytes(get)).byteLength).toBe(bytes.byteLength);

    const etag = get.headers.get("ETag") ?? "";
    const range = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        Range: "bytes=1-4",
      },
    });
    expect(range.status).toBe(206);
    expect(range.headers.get("ETag")).toBe(etag);
    expect(range.headers.get("Last-Modified")).toBe(get.headers.get("Last-Modified"));
    expect(range.headers.get("Content-Type")).toBe(get.headers.get("Content-Type"));
    expect(range.headers.get("Content-Disposition")).toBe(get.headers.get("Content-Disposition"));
    expect(range.headers.get("Accept-Ranges")).toBe("bytes");
    expect(range.headers.get("Content-Length")).toBe("4");
    expect(range.headers.get("Content-Range")).toBe(`bytes 1-4/${bytes.byteLength}`);

    const notModified = await mavenRequest(app, fixture, path, {
      headers: {
        Authorization: authorization(fixture),
        "If-None-Match": etag,
      },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("ETag")).toBe(etag);
    expect(notModified.headers.get("Last-Modified")).toBe(get.headers.get("Last-Modified"));
    expect(notModified.headers.get("Content-Length")).toBeNull();
    expect(await notModified.text()).toBe("");

    const checksumGet = await mavenRequest(app, fixture, `${path}.sha1`, {
      headers: { Authorization: authorization(fixture) },
    });
    const checksumHead = await mavenRequest(app, fixture, `${path}.sha1`, {
      method: "HEAD",
      headers: { Authorization: authorization(fixture) },
    });
    for (const header of ["ETag", "Last-Modified", "Content-Type", "Content-Length"]) {
      expect(checksumHead.headers.get(header), header).toBe(checksumGet.headers.get(header));
    }
    expect(checksumHead.headers.get("Accept-Ranges")).toBeNull();
    expect(checksumHead.headers.get("Content-Disposition")).toBeNull();
    expect(await checksumHead.text()).toBe("");
    const checksumEtag = checksumGet.headers.get("ETag") ?? "";
    const checksumNotModified = await mavenRequest(app, fixture, `${path}.sha1`, {
      headers: {
        Authorization: authorization(fixture),
        "If-None-Match": checksumEtag,
      },
    });
    expect(checksumNotModified.status).toBe(304);
    expect(checksumNotModified.headers.get("ETag")).toBe(checksumEtag);
    expect(checksumNotModified.headers.get("Last-Modified")).toBe(
      checksumGet.headers.get("Last-Modified"),
    );
    expect(checksumNotModified.headers.get("Content-Length")).toBeNull();
  });

  it("uses the server MIME table and ignores an HTML upload Content-Type", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const files = [
      {
        path: "com/acme/mime/1.0/mime-1.0.pom",
        type: "application/xml",
      },
      {
        path: "com/acme/mime/1.0/mime-1.0.module",
        type: "application/vnd.gradle.module+json",
      },
      {
        path: "com/acme/mime/1.0/mime-1.0.jar.asc",
        type: "application/pgp-signature",
      },
      {
        path: "com/acme/mime/1.0/mime-1.0.unknown",
        type: "application/octet-stream",
      },
    ] as const;
    for (const file of files) {
      expect(
        (
          await uploadBytes(app, fixture, file.path, new TextEncoder().encode(file.path), {
            "Content-Type": "text/html",
          })
        ).status,
      ).toBe(201);
      const response = await mavenRequest(app, fixture, file.path, {
        headers: { Authorization: authorization(fixture) },
      });
      expect(response.headers.get("Content-Type")).toBe(file.type);
      expect(response.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    }
  });

  it("cancels over-limit known bodies before reserve while 1MiB+1 remains a valid artifact", async () => {
    const fixture = await seedMaven({ versionPolicy: "mixed" });
    const app = createApplication();
    const artifactPath = "com/acme/limits/1.0/too-large.jar";
    const artifactSource = oversizedOpenStream(new Uint8Array([1]));
    const artifact = await mavenRequest(app, fixture, artifactPath, {
      method: "PUT",
      headers: {
        Authorization: authorization(fixture),
        "Content-Length": "67108865",
      },
      body: artifactSource.stream,
    });
    expect(artifact.status).toBe(413);
    expect(artifactSource.cancelled).toBe(true);

    const metadataPath = "com/acme/limits/maven-metadata.xml";
    const metadataSource = oversizedOpenStream(new TextEncoder().encode("<metadata/>"));
    const metadata = await mavenRequest(app, fixture, metadataPath, {
      method: "PUT",
      headers: {
        Authorization: authorization(fixture),
        "Content-Length": "1048577",
      },
      body: metadataSource.stream,
    });
    expect(metadata.status).toBe(413);
    expect(metadataSource.cancelled).toBe(true);
    for (const path of [artifactPath, metadataPath]) {
      expect(
        await env.DB.prepare(`
          SELECT COUNT(*) AS count FROM upload_operations
          WHERE repository_id = ? AND path = ?
        `)
          .bind(fixture.repositoryId, path)
          .first<{ count: number }>(),
      ).toEqual({ count: 0 });
    }

    const justOverMetadataLimit = new Uint8Array(1_048_577);
    justOverMetadataLimit.set(new TextEncoder().encode("artifact"));
    const artifactPathOverMetadataLimit = "com/acme/limits/1.0/artifact-over-metadata.jar";
    expect(
      (await uploadBytes(app, fixture, artifactPathOverMetadataLimit, justOverMetadataLimit))
        .status,
    ).toBe(201);
  });
});
