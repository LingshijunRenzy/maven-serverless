const PUBLIC_READ_METHODS = new Set(["GET", "HEAD"]);
const PREFLIGHT_ALLOW_METHODS = "GET, HEAD, OPTIONS";
const PREFLIGHT_ALLOW_HEADERS =
  "Authorization, Content-Type, If-Match, If-Modified-Since, If-None-Match, If-Range, If-Unmodified-Since, Range, X-Request-ID";
const EXPOSE_HEADERS =
  "Accept-Ranges, Content-Disposition, Content-Length, Content-Range, Content-Type, ETag, Last-Modified, X-Request-ID";
const MAX_AGE_SECONDS = "600";

const MAVEN_PUBLIC_PATH = /^\/maven\/[a-z0-9][a-z0-9-]{0,62}\/.+$/u;
const REPOSITORY_ID = "[A-Za-z0-9-]{1,128}";
const REPOSITORIES_COLLECTION_PATH = /^\/api\/v1\/repositories\/?$/u;
const REPOSITORY_READ_PATH = new RegExp(
  `^/api/v1/repositories/${REPOSITORY_ID}(?:/(?:entries|files))?/?$`,
  "u",
);

export type PublicCorsRoute = "healthz" | "maven" | "repository-read";

export type CorsEvaluation =
  | { readonly kind: "none" }
  | { readonly kind: "actual"; readonly origin: string }
  | { readonly kind: "preflight"; readonly origin: string }
  | { readonly kind: "reject-preflight" };

export function classifyPublicCorsPath(pathname: string): PublicCorsRoute | null {
  if (pathname === "/healthz") {
    return "healthz";
  }
  if (MAVEN_PUBLIC_PATH.test(pathname)) {
    return "maven";
  }
  if (REPOSITORIES_COLLECTION_PATH.test(pathname) || REPOSITORY_READ_PATH.test(pathname)) {
    return "repository-read";
  }
  return null;
}

export function evaluateCorsRequest(
  request: Request,
  allowedOrigins: readonly string[],
): CorsEvaluation {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    return { kind: "none" };
  }
  const route = classifyPublicCorsPath(new URL(request.url).pathname);
  if (route === null) {
    return { kind: "none" };
  }
  const origin = request.headers.get("Origin");
  if (origin === null || allowedOrigins.length === 0) {
    return { kind: "none" };
  }

  if (method === "OPTIONS") {
    const requestedMethod = (
      request.headers.get("Access-Control-Request-Method") ?? ""
    ).toUpperCase();
    if (!allowedOrigins.includes(origin) || !PUBLIC_READ_METHODS.has(requestedMethod)) {
      return { kind: "reject-preflight" };
    }
    return { kind: "preflight", origin };
  }
  if (!allowedOrigins.includes(origin)) {
    return { kind: "none" };
  }
  return { kind: "actual", origin };
}

function appendVary(headers: Headers, value: string): void {
  const existing = headers.get("Vary");
  if (existing === null || existing.trim() === "") {
    headers.set("Vary", value);
    return;
  }
  const tokens = existing
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.some((token) => token.toLowerCase() === value.toLowerCase())) {
    return;
  }
  headers.set("Vary", `${tokens.join(", ")}, ${value}`);
}

export function applyCorsActualHeaders(headers: Headers, origin: string): void {
  headers.set("Access-Control-Allow-Origin", origin);
  appendVary(headers, "Origin");
  headers.set("Access-Control-Expose-Headers", EXPOSE_HEADERS);
}

export function applyCorsPreflightHeaders(headers: Headers, origin: string): void {
  headers.set("Access-Control-Allow-Origin", origin);
  appendVary(headers, "Origin");
  appendVary(headers, "Access-Control-Request-Method");
  appendVary(headers, "Access-Control-Request-Headers");
  headers.set("Access-Control-Allow-Methods", PREFLIGHT_ALLOW_METHODS);
  headers.set("Access-Control-Allow-Headers", PREFLIGHT_ALLOW_HEADERS);
  headers.set("Access-Control-Max-Age", MAX_AGE_SECONDS);
}

export { appendVary as mergeVaryHeader };
