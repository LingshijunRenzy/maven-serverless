import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ApplicationBindings } from "../../../src/application/tokens";
import { createApplication } from "../../../src/index";
import {
  authorization,
  cleanupMaven,
  mavenRequest,
  readResponseBytes,
  seedMaven,
  uploadBytes,
} from "../maven/helpers";

const HSTS_POLICY = "max-age=31536000; includeSubDomains";
const CORP = "same-origin";

function deploymentBindings(environment: "staging" | "production"): ApplicationBindings {
  return {
    ...env,
    ENVIRONMENT: environment,
    APP_ORIGIN: "https://security.test",
    HSTS_MAX_AGE_SECONDS: "31536000",
  } as unknown as ApplicationBindings;
}

describe("deployment transport guard", { concurrent: false }, () => {
  beforeEach(cleanupMaven);
  afterEach(cleanupMaven);

  it.each(["staging", "production"] as const)(
    "rejects spoofed plaintext %s requests before Maven routing or body reads",
    async (environment) => {
      let mavenRouterInvoked = false;
      let bodyPulls = 0;
      const probe = new Hono<{ Bindings: ApplicationBindings }>();
      probe.all("*", (context) => {
        mavenRouterInvoked = true;
        return context.text("route reached");
      });
      const app = createApplication({ mavenRouter: probe });
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyPulls += 1;
            controller.enqueue(new Uint8Array([0x63, 0x61, 0x6e, 0x61, 0x72, 0x79]));
          },
        },
        { highWaterMark: 0 },
      );

      const response = await app.request(
        "http://security.test/maven/private/com/acme/private/1.0/private-1.0.jar",
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer invalid.invalid",
            "X-Forwarded-Proto": "https",
          },
          body,
        },
        deploymentBindings(environment),
      );

      expect(response.status).toBe(400);
      expect(await response.text()).toMatch(/^HTTPS_REQUIRED:/u);
      expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe(CORP);
      expect(response.headers.get("Strict-Transport-Security")).toBeNull();
      expect(mavenRouterInvoked).toBe(false);
      expect(bodyPulls).toBe(0);
    },
  );

  it("does not expose authenticated private bytes over plaintext", async () => {
    const fixture = await seedMaven({ visibility: "private", versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/transport/1.0/transport-1.0.jar";
    const bytes = new TextEncoder().encode("private transport canary");
    expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);

    const plaintext = await app.request(
      `http://security.test/maven/${fixture.slug}/${path}`,
      {
        headers: {
          Authorization: authorization(fixture),
          "X-Forwarded-Proto": "https",
        },
      },
      deploymentBindings("production"),
    );

    expect(plaintext.status).toBe(400);
    expect(await plaintext.text()).not.toContain("private transport canary");
    expect(plaintext.headers.get("Strict-Transport-Security")).toBeNull();
    expect(plaintext.headers.get("Cross-Origin-Resource-Policy")).toBe(CORP);
  });

  it.each(["staging", "production"] as const)(
    "sets the reviewed HSTS and CORP headers on HTTPS %s responses",
    async (environment) => {
      const fixture = await seedMaven({ visibility: "private", versionPolicy: "mixed" });
      const app = createApplication();
      const path = "com/acme/hsts/1.0/hsts-1.0.jar";
      const bytes = new TextEncoder().encode("secure response");
      expect((await uploadBytes(app, fixture, path, bytes)).status).toBe(201);
      const bindings = deploymentBindings(environment);

      const get = await app.request(
        `https://security.test/maven/${fixture.slug}/${path}`,
        { headers: { Authorization: authorization(fixture) } },
        bindings,
      );
      expect(get.status).toBe(200);
      expect(await readResponseBytes(get)).toEqual(bytes);
      expect(get.headers.get("Strict-Transport-Security")).toBe(HSTS_POLICY);
      expect(get.headers.get("Cross-Origin-Resource-Policy")).toBe(CORP);

      const range = await app.request(
        `https://security.test/maven/${fixture.slug}/${path}`,
        {
          headers: {
            Authorization: authorization(fixture),
            Range: "bytes=0-3",
          },
        },
        bindings,
      );
      expect(range.status).toBe(206);
      expect(range.headers.get("Strict-Transport-Security")).toBe(HSTS_POLICY);
      expect(range.headers.get("Cross-Origin-Resource-Policy")).toBe(CORP);

      const notModified = await app.request(
        `https://security.test/maven/${fixture.slug}/${path}`,
        {
          headers: {
            Authorization: authorization(fixture),
            "If-None-Match": get.headers.get("ETag") ?? "",
          },
        },
        bindings,
      );
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get("Strict-Transport-Security")).toBe(HSTS_POLICY);
      expect(notModified.headers.get("Cross-Origin-Resource-Policy")).toBe(CORP);

      const missing = await app.request(
        `https://security.test/maven/${fixture.slug}/com/acme/hsts/1.0/missing.jar`,
        { headers: { Authorization: authorization(fixture) } },
        bindings,
      );
      expect(missing.status).toBe(404);
      expect(missing.headers.get("Strict-Transport-Security")).toBe(HSTS_POLICY);
      expect(missing.headers.get("Cross-Origin-Resource-Policy")).toBe(CORP);
    },
  );

  it("keeps local HTTP usable without HSTS while still applying CORP", async () => {
    const response = await mavenRequest(createApplication(), await seedMaven(), "missing.jar");

    expect(response.headers.get("Strict-Transport-Security")).toBeNull();
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe(CORP);
  });
});
