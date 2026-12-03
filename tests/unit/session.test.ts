import { describe, expect, it } from "vitest";

import {
  AuthFailureLimiter,
  type AuthFailureStore,
  createSessionValue,
  deriveCsrfToken,
  hashCsrfToken,
  hashSessionValue,
  serializeSessionCookie,
} from "../../src/application/session";
import { parseRuntimeConfig, type RuntimeConfig } from "../../src/env";
import {
  authFailureSource,
  trustedClientAddress,
  validateRequestOrigin,
} from "../../src/http/middleware/api-auth";

function sequentialBytes(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => index);
}

describe("session cryptographic material", () => {
  it("creates a canonical opaque 32-byte session value and hashes it", async () => {
    const sessionValue = await createSessionValue(sequentialBytes);

    expect(sessionValue).toBe("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
    expect(sessionValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await hashSessionValue(sessionValue)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashSessionValue(sessionValue)).not.toBe(sessionValue);
    await expect(createSessionValue(() => new Uint8Array(31))).rejects.toThrow();
  });

  it("derives the versioned deterministic CSRF token and stores only its hash", async () => {
    const sessionValue = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const csrfToken = await deriveCsrfToken(sessionValue);

    expect(csrfToken).toBe("DofgN4FuBVm4z47MqStg4G6DltBELpAZJdT0zBOgbN8");
    expect(await deriveCsrfToken(sessionValue)).toBe(csrfToken);
    expect(await hashCsrfToken(csrfToken)).toBe(
      "e7ceb89756cc46092cb4f4b8265f65dccc72fe7e176e47007e246f2a66801873",
    );
    expect(await hashCsrfToken(csrfToken)).not.toBe(csrfToken);
  });
});

describe("session cookies", () => {
  it("uses a host-only Secure production cookie with no Domain attribute", () => {
    expect(
      serializeSessionCookie({
        environment: "production",
        value: "opaque",
        maxAgeSeconds: 28_800,
      }),
    ).toBe("__Host-maven_session=opaque; Path=/; HttpOnly; SameSite=Lax; Max-Age=28800; Secure");
  });

  it("uses the explicit development cookie only for local configuration", () => {
    expect(
      serializeSessionCookie({
        environment: "local",
        value: "opaque",
        maxAgeSeconds: 60,
      }),
    ).toBe("maven_session_dev=opaque; Path=/; HttpOnly; SameSite=Lax; Max-Age=60");
    expect(
      serializeSessionCookie({
        environment: "local",
        value: "",
        maxAgeSeconds: 0,
      }),
    ).toBe("maven_session_dev=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  });
});

describe("request source and write-origin policy", () => {
  it("accepts only the Cloudflare client address and ignores X-Forwarded-For", () => {
    const forwardedOnly = new Request("https://maven.test/api/v1/session", {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    expect(trustedClientAddress(forwardedOnly)).toBeNull();

    const cloudflare = new Request("https://maven.test/api/v1/session", {
      headers: {
        "CF-Connecting-IP": "203.0.113.10",
        "X-Forwarded-For": "198.51.100.20",
      },
    });
    expect(trustedClientAddress(cloudflare)).toBe("203.0.113.10");
  });

  it("uses a stable local fallback but fails closed without a trusted address in production", () => {
    const request = new Request("https://maven.test/api/v1/session", {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    const commonConfig = parseRuntimeConfig({
      RUNTIME_CONFIG_VERSION: "1",
      ENVIRONMENT: "local",
      APP_ORIGIN: "http://127.0.0.1:8787",
      MAX_ARTIFACT_BYTES: "67108864",
      MAX_METADATA_BYTES: "1048576",
      SESSION_TTL_SECONDS: "28800",
      MAX_ACTIVE_SESSIONS_PER_TOKEN: "5",
      MAX_NEW_SESSIONS_PER_TOKEN_WINDOW: "10",
      SESSION_CREATE_WINDOW_SECONDS: "600",
      MAX_REQUEST_BODIES_PER_ISOLATE: "8",
      MAX_METADATA_PREPROCESSING_PER_ISOLATE: "2",
      REQUEST_BODY_READ_DEADLINE_MS: "15000",
      UPLOAD_BYTES_PER_REPOSITORY_WINDOW: "1073741824",
      UPLOAD_BYTES_PER_TOKEN_WINDOW: "536870912",
      UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "200",
      UPLOAD_WRITES_PER_TOKEN_WINDOW: "200",
      UPLOAD_BUDGET_WINDOW_SECONDS: "3600",
      GC_SCHEDULE_SECONDS: "300",
      GC_BATCH_LIMIT: "40",
      GC_CONCURRENCY: "4",
      GC_BACKLOG_LIMIT: "1000",
      CLEANUP_BATCH_LIMIT: "50",
    });
    const localConfig: RuntimeConfig = {
      ...commonConfig,
      environment: "local",
      appOrigin: "http://127.0.0.1:8787",
      hstsMaxAgeSeconds: null,
    };
    const productionConfig: RuntimeConfig = {
      ...commonConfig,
      environment: "production",
      appOrigin: "https://maven.example",
      hstsMaxAgeSeconds: 31_536_000,
    };
    expect(authFailureSource(request, localConfig)).toBe("local-loopback");
    expect(authFailureSource(request, productionConfig)).toBeNull();
  });

  it("requires exact Origin and CSRF protection for unsafe cookie requests", () => {
    const appOrigin = "https://maven.example";
    const headers = new Headers({ Origin: appOrigin, "Sec-Fetch-Site": "same-origin" });

    expect(validateRequestOrigin("PUT", "session", headers, appOrigin)).toBeNull();
    expect(validateRequestOrigin("GET", "session", new Headers(), appOrigin)).toBeNull();
    expect(validateRequestOrigin("PUT", "session", new Headers(), appOrigin)).toBe(
      "origin_required",
    );
    expect(
      validateRequestOrigin(
        "PUT",
        "session",
        new Headers({ Origin: "https://evil.example" }),
        appOrigin,
      ),
    ).toBe("origin_mismatch");
    expect(
      validateRequestOrigin(
        "PUT",
        "session",
        new Headers({ Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }),
        appOrigin,
      ),
    ).toBe("cross_site");
  });

  it("permits CLI Basic/Bearer writes without Origin but rejects mismatched origins", () => {
    const appOrigin = "https://maven.example";

    expect(validateRequestOrigin("PUT", "authorization", new Headers(), appOrigin)).toBeNull();
    expect(
      validateRequestOrigin("PUT", "authorization", new Headers({ Origin: appOrigin }), appOrigin),
    ).toBeNull();
    expect(
      validateRequestOrigin(
        "PUT",
        "authorization",
        new Headers({ Origin: "https://evil.example" }),
        appOrigin,
      ),
    ).toBe("origin_mismatch");
    expect(
      validateRequestOrigin(
        "PUT",
        "authorization",
        new Headers({ "Sec-Fetch-Site": "cross-site" }),
        appOrigin,
      ),
    ).toBe("cross_site");
  });
});

describe("authentication failure limiter", () => {
  it("fails closed when its backing store is unavailable", async () => {
    const unavailable: AuthFailureStore = {
      recordFailure: async () => {
        throw new Error("D1 unavailable");
      },
    };
    const limiter = new AuthFailureLimiter(unavailable, { now: () => 1_000 });

    await expect(limiter.recordFailure("203.0.113.10")).resolves.toEqual({
      kind: "unavailable",
    });
  });
});
