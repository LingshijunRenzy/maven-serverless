import { describe, expect, it } from "vitest";

import {
  applyCorsActualHeaders,
  applyCorsPreflightHeaders,
  classifyPublicCorsPath,
  evaluateCorsRequest,
  mergeVaryHeader,
} from "../../src/http/middleware/cors";

const ALLOWED_ORIGIN = "https://www.kycraft.cn";
const ALLOWED = [ALLOWED_ORIGIN, "https://kycraft.cn"] as const;

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`https://maven.example.com${path}`, init);
}

describe("CORS public path classification", () => {
  it.each([
    ["/healthz", "healthz"],
    ["/maven/releases/com/acme/demo/1.0/demo-1.0.jar", "maven"],
    ["/maven/releases/com/acme/demo/maven-metadata.xml", "maven"],
    ["/api/v1/repositories", "repository-read"],
    ["/api/v1/repositories/", "repository-read"],
    ["/api/v1/repositories/repo-123", "repository-read"],
    ["/api/v1/repositories/repo-123/entries", "repository-read"],
    ["/api/v1/repositories/repo-123/files", "repository-read"],
  ])("classifies public read path %s as %s", (pathname, expected) => {
    expect(classifyPublicCorsPath(pathname)).toBe(expected);
  });

  it.each([
    "/",
    "/browse/releases",
    "/maven/releases",
    "/maven/releases/",
    "/api/v1/tokens",
    "/api/v1/tokens/t_123/revoke",
    "/api/v1/audit",
    "/api/v1/session",
    "/api/v1/bootstrap",
    "/api/v1/repositories/repo-123/files/extra",
    "/api/v1/repositories/repo-123/directories",
    "/assets/app.js",
  ])("does not classify %s as a public CORS read path", (pathname) => {
    expect(classifyPublicCorsPath(pathname)).toBeNull();
  });
});

describe("CORS request evaluation", () => {
  it("allows an allowed Origin on public GET and HEAD requests", () => {
    for (const method of ["GET", "HEAD"]) {
      expect(
        evaluateCorsRequest(
          request("/api/v1/repositories", {
            method,
            headers: { Origin: ALLOWED_ORIGIN },
          }),
          ALLOWED,
        ),
      ).toEqual({ kind: "actual", origin: ALLOWED_ORIGIN });
    }
  });

  it("does not emit CORS headers for missing, disallowed, or unconfigured origins", () => {
    expect(evaluateCorsRequest(request("/api/v1/repositories"), ALLOWED)).toEqual({
      kind: "none",
    });
    expect(
      evaluateCorsRequest(
        request("/api/v1/repositories", { headers: { Origin: "https://evil.example" } }),
        ALLOWED,
      ),
    ).toEqual({ kind: "none" });
    expect(
      evaluateCorsRequest(
        request("/api/v1/repositories", { headers: { Origin: ALLOWED_ORIGIN } }),
        [],
      ),
    ).toEqual({ kind: "none" });
  });

  it("never emits CORS headers for write methods or non-read endpoints", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(
        evaluateCorsRequest(
          request("/api/v1/repositories", {
            method,
            headers: { Origin: ALLOWED_ORIGIN },
          }),
          ALLOWED,
        ),
      ).toEqual({ kind: "none" });
      expect(
        evaluateCorsRequest(
          request("/maven/releases/com/acme/demo/1.0/demo-1.0.jar", {
            method,
            headers: { Origin: ALLOWED_ORIGIN },
          }),
          ALLOWED,
        ),
      ).toEqual({ kind: "none" });
    }

    for (const path of ["/api/v1/tokens", "/api/v1/audit", "/api/v1/session", "/browse/releases"]) {
      expect(
        evaluateCorsRequest(request(path, { headers: { Origin: ALLOWED_ORIGIN } }), ALLOWED),
      ).toEqual({ kind: "none" });
    }
  });

  it("allows read-only preflights and rejects write or unknown preflights", () => {
    const preflight = (origin: string | null, requestedMethod?: string) =>
      evaluateCorsRequest(
        request("/maven/releases/com/acme/demo/1.0/demo-1.0.jar", {
          method: "OPTIONS",
          headers: {
            ...(origin === null ? {} : { Origin: origin }),
            ...(requestedMethod === undefined
              ? {}
              : { "Access-Control-Request-Method": requestedMethod }),
          },
        }),
        ALLOWED,
      );

    expect(preflight(ALLOWED_ORIGIN, "GET")).toEqual({
      kind: "preflight",
      origin: ALLOWED_ORIGIN,
    });
    expect(preflight(ALLOWED_ORIGIN, "HEAD")).toEqual({
      kind: "preflight",
      origin: ALLOWED_ORIGIN,
    });
    expect(preflight(ALLOWED_ORIGIN, "PUT")).toEqual({ kind: "reject-preflight" });
    expect(preflight(ALLOWED_ORIGIN, "DELETE")).toEqual({ kind: "reject-preflight" });
    expect(preflight(ALLOWED_ORIGIN)).toEqual({ kind: "reject-preflight" });
    expect(preflight("https://evil.example", "GET")).toEqual({ kind: "reject-preflight" });
    expect(preflight(null, "GET")).toEqual({ kind: "none" });
    expect(
      evaluateCorsRequest(
        request("/api/v1/repositories", {
          method: "OPTIONS",
          headers: { Origin: ALLOWED_ORIGIN, "Access-Control-Request-Method": "POST" },
        }),
        ALLOWED,
      ),
    ).toEqual({ kind: "reject-preflight" });
  });

  it("leaves preflight behavior unchanged when CORS is not configured", () => {
    expect(
      evaluateCorsRequest(
        request("/maven/releases/com/acme/demo/1.0/demo-1.0.jar", {
          method: "OPTIONS",
          headers: {
            Origin: ALLOWED_ORIGIN,
            "Access-Control-Request-Method": "GET",
          },
        }),
        [],
      ),
    ).toEqual({ kind: "none" });
  });
});

describe("CORS response headers", () => {
  it("merges Vary values without duplicates", () => {
    const headers = new Headers({ Vary: "Accept-Encoding" });
    mergeVaryHeader(headers, "Origin");
    mergeVaryHeader(headers, "origin");
    expect(headers.get("Vary")).toBe("Accept-Encoding, Origin");

    const empty = new Headers();
    mergeVaryHeader(empty, "Origin");
    expect(empty.get("Vary")).toBe("Origin");
  });

  it("sets actual response headers without credentials", () => {
    const headers = new Headers({ Vary: "Accept-Encoding" });
    applyCorsActualHeaders(headers, ALLOWED_ORIGIN);

    expect(headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED_ORIGIN);
    expect(headers.get("Vary")).toBe("Accept-Encoding, Origin");
    expect(headers.get("Access-Control-Expose-Headers")).toContain("ETag");
    expect(headers.get("Access-Control-Expose-Headers")).toContain("Content-Disposition");
    expect(headers.get("Access-Control-Expose-Headers")).toContain("X-Request-ID");
    expect(headers.has("Access-Control-Allow-Credentials")).toBe(false);
  });

  it("sets preflight headers for the allowed read methods and headers", () => {
    const headers = new Headers();
    applyCorsPreflightHeaders(headers, ALLOWED_ORIGIN);

    expect(headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED_ORIGIN);
    expect(headers.get("Access-Control-Allow-Methods")).toBe("GET, HEAD, OPTIONS");
    expect(headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    expect(headers.get("Access-Control-Allow-Headers")).toContain("If-None-Match");
    expect(headers.get("Access-Control-Allow-Headers")).toContain("Content-Type");
    expect(headers.get("Access-Control-Max-Age")).toBe("600");
    expect(headers.get("Vary")).toContain("Origin");
    expect(headers.get("Vary")).toContain("Access-Control-Request-Method");
    expect(headers.get("Vary")).toContain("Access-Control-Request-Headers");
    expect(headers.has("Access-Control-Allow-Credentials")).toBe(false);
  });
});
