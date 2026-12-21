import { describe, expect, it } from "vitest";

import {
  gcCompletionCapacityPerWindow,
  isTrustedHttpsRequest,
  parseRuntimeConfig,
} from "../../src/env";

type EnvironmentName = "local" | "staging" | "production";

/**
 * Expected CP00 API:
 * - parseRuntimeConfig(input: unknown) validates a Wrangler-style vars object.
 * - Successful values use the camel-cased shape below with an origin string
 *   suitable for exact comparison with the request Origin header.
 * - Invalid input throws an Error whose stable code is INVALID_RUNTIME_CONFIG.
 *   The message may identify the field but must not echo arbitrary values.
 */
interface ExpectedRuntimeConfig {
  readonly runtimeConfigVersion: 1;
  readonly environment: EnvironmentName;
  readonly appOrigin: string;
  readonly site: {
    readonly title: string;
    readonly subtitle: string;
    readonly link: string;
    readonly icon: string;
    readonly brandColor: string;
    readonly footer: string;
  };
  readonly maxArtifactBytes: number;
  readonly maxMetadataBytes: number;
  readonly sessionTtlSeconds: number;
  readonly maxActiveSessionsPerToken: number;
  readonly maxNewSessionsPerTokenWindow: number;
  readonly sessionCreateWindowSeconds: number;
  readonly maxRequestBodiesPerIsolate: number;
  readonly maxMetadataPreprocessingPerIsolate: number;
  readonly requestBodyReadDeadlineMs: number;
  readonly uploadBytesPerRepositoryWindow: number;
  readonly uploadBytesPerTokenWindow: number;
  readonly uploadWritesPerRepositoryWindow: number;
  readonly uploadWritesPerTokenWindow: number;
  readonly uploadBudgetWindowSeconds: number;
  readonly gcScheduleSeconds: number;
  readonly gcBatchLimit: number;
  readonly gcConcurrency: number;
  readonly gcBacklogLimit: number;
  readonly cleanupBatchLimit: number;
  readonly corsAllowedOrigins: readonly string[];
  readonly hstsMaxAgeSeconds: number | null;
}

type RuntimeConfigError = Error & {
  readonly code: "INVALID_RUNTIME_CONFIG";
};

const INVALID_CONFIG_CODE = "INVALID_RUNTIME_CONFIG";

const VALID_VARS = {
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
} as const;

const NUMERIC_FIELDS = [
  "MAX_ARTIFACT_BYTES",
  "MAX_METADATA_BYTES",
  "SESSION_TTL_SECONDS",
  "MAX_ACTIVE_SESSIONS_PER_TOKEN",
  "MAX_NEW_SESSIONS_PER_TOKEN_WINDOW",
  "SESSION_CREATE_WINDOW_SECONDS",
  "MAX_REQUEST_BODIES_PER_ISOLATE",
  "MAX_METADATA_PREPROCESSING_PER_ISOLATE",
  "REQUEST_BODY_READ_DEADLINE_MS",
  "UPLOAD_BYTES_PER_REPOSITORY_WINDOW",
  "UPLOAD_BYTES_PER_TOKEN_WINDOW",
  "UPLOAD_WRITES_PER_REPOSITORY_WINDOW",
  "UPLOAD_WRITES_PER_TOKEN_WINDOW",
  "UPLOAD_BUDGET_WINDOW_SECONDS",
  "GC_SCHEDULE_SECONDS",
  "GC_BATCH_LIMIT",
  "GC_CONCURRENCY",
  "GC_BACKLOG_LIMIT",
  "CLEANUP_BATCH_LIMIT",
] as const;

type NumericField = (typeof NUMERIC_FIELDS)[number];

const NON_POSITIVE_CASES = NUMERIC_FIELDS.flatMap((field) => [
  [field, "0"] as const,
  [field, "-1"] as const,
]);

const ABOVE_LIMIT_CASES = [
  ["MAX_ARTIFACT_BYTES", "67108865"],
  ["MAX_METADATA_BYTES", "1048577"],
  ["SESSION_TTL_SECONDS", "28801"],
  ["MAX_ACTIVE_SESSIONS_PER_TOKEN", "21"],
  ["MAX_NEW_SESSIONS_PER_TOKEN_WINDOW", "101"],
  ["SESSION_CREATE_WINDOW_SECONDS", "86401"],
  ["MAX_REQUEST_BODIES_PER_ISOLATE", "33"],
  ["MAX_METADATA_PREPROCESSING_PER_ISOLATE", "9"],
  ["REQUEST_BODY_READ_DEADLINE_MS", "60001"],
  ["UPLOAD_BYTES_PER_REPOSITORY_WINDOW", "1099511627777"],
  ["UPLOAD_BYTES_PER_TOKEN_WINDOW", "1099511627777"],
  ["UPLOAD_WRITES_PER_REPOSITORY_WINDOW", "1000001"],
  ["UPLOAD_WRITES_PER_TOKEN_WINDOW", "1000001"],
  ["UPLOAD_BUDGET_WINDOW_SECONDS", "86401"],
  ["GC_SCHEDULE_SECONDS", "86401"],
  ["GC_BATCH_LIMIT", "50"],
  ["GC_CONCURRENCY", "5"],
  ["GC_BACKLOG_LIMIT", "10001"],
  ["CLEANUP_BATCH_LIMIT", "101"],
] as const satisfies ReadonlyArray<readonly [NumericField, string]>;

const INVALID_ORIGIN_CASES: ReadonlyArray<
  readonly [label: string, environment: EnvironmentName, appOrigin: string]
> = [
  ["unsafe HTTP origin for local", "local", "http://public.example:8787"],
  ["HTTP origin for staging", "staging", "http://maven.example.com"],
  ["HTTP origin for production", "production", "http://maven.example.com"],
  ["malformed origin", "production", "not a valid absolute origin"],
  ["origin containing credentials", "production", "https://user:pass@maven.example.com"],
  ["origin containing a path", "production", "https://maven.example.com/files"],
  ["origin containing a query", "production", "https://maven.example.com?mode=unsafe"],
  ["origin containing a fragment", "production", "https://maven.example.com#unsafe"],
];

function withVariable(name: string, value: string): unknown {
  return { ...VALID_VARS, [name]: value };
}

function withoutVariable(name: string): unknown {
  const vars: Record<string, string> = { ...VALID_VARS };
  delete vars[name];
  return vars;
}

function expectInvalidConfig(run: () => unknown): RuntimeConfigError {
  let caught: unknown;
  let didThrow = false;

  try {
    run();
  } catch (error: unknown) {
    caught = error;
    didThrow = true;
  }

  expect(didThrow, "parseRuntimeConfig should reject invalid configuration").toBe(true);
  if (!(caught instanceof Error)) {
    throw new Error("parseRuntimeConfig should throw an Error");
  }

  expect(caught).toMatchObject({ code: INVALID_CONFIG_CODE });
  return caught as RuntimeConfigError;
}

describe("parseRuntimeConfig", () => {
  it("parses Wrangler string vars and accepts the configured local loopback origin", () => {
    const vars: unknown = VALID_VARS;
    const config: ExpectedRuntimeConfig = parseRuntimeConfig(vars);

    expect(config.environment).toBe("local");
    expect(config.runtimeConfigVersion).toBe(1);
    expect(config.appOrigin).toBe("http://127.0.0.1:8787");
    expect(config.site).toEqual({
      title: "maven-serverless",
      subtitle: "A private Maven repository with D1 metadata and R2 artifact storage.",
      link: "https://developers.cloudflare.com/workers/",
      icon: "",
      brandColor: "#2563eb",
      footer: "Private by default. Maven compatible by design.",
    });
    expect(typeof config.maxArtifactBytes).toBe("number");
    expect(typeof config.maxMetadataBytes).toBe("number");
    expect(typeof config.sessionTtlSeconds).toBe("number");
    expect(config.maxArtifactBytes).toBe(67108864);
    expect(config.maxMetadataBytes).toBe(1048576);
    expect(config.sessionTtlSeconds).toBe(28800);
    expect(config.maxActiveSessionsPerToken).toBe(5);
    expect(config.maxNewSessionsPerTokenWindow).toBe(10);
    expect(config.sessionCreateWindowSeconds).toBe(600);
    expect(config.maxRequestBodiesPerIsolate).toBe(8);
    expect(config.maxMetadataPreprocessingPerIsolate).toBe(2);
    expect(config.requestBodyReadDeadlineMs).toBe(15_000);
    expect(config.uploadBytesPerRepositoryWindow).toBe(1_073_741_824);
    expect(config.uploadBytesPerTokenWindow).toBe(536_870_912);
    expect(config.uploadWritesPerRepositoryWindow).toBe(200);
    expect(config.uploadWritesPerTokenWindow).toBe(200);
    expect(config.uploadBudgetWindowSeconds).toBe(3_600);
    expect(config.gcScheduleSeconds).toBe(300);
    expect(config.gcBatchLimit).toBe(40);
    expect(config.gcConcurrency).toBe(4);
    expect(config.gcBacklogLimit).toBe(1_000);
    expect(config.cleanupBatchLimit).toBe(50);
    expect(config.corsAllowedOrigins).toEqual([]);
    expect(config.hstsMaxAgeSeconds).toBeNull();
  });

  it.each([undefined, "", "   "])("disables CORS when CORS_ALLOWED_ORIGINS is %j", (value) => {
    const vars: Record<string, unknown> = { ...VALID_VARS };
    if (value === undefined) {
      delete vars.CORS_ALLOWED_ORIGINS;
    } else {
      vars.CORS_ALLOWED_ORIGINS = value;
    }
    const config: ExpectedRuntimeConfig = parseRuntimeConfig(vars);

    expect(config.corsAllowedOrigins).toEqual([]);
  });

  it("parses exact HTTPS and loopback HTTP CORS origins in any environment", () => {
    for (const environment of ["local", "production"] as const) {
      const config: ExpectedRuntimeConfig = parseRuntimeConfig({
        ...VALID_VARS,
        ENVIRONMENT: environment,
        APP_ORIGIN: environment === "local" ? "http://127.0.0.1:8787" : "https://maven.example.com",
        ...(environment === "local" ? {} : { HSTS_MAX_AGE_SECONDS: "31536000" }),
        CORS_ALLOWED_ORIGINS:
          " https://www.kycraft.cn , HTTPS://KYCRAFT.CN/, http://localhost:5173 , http://127.0.0.1:5173 ",
      });

      expect(config.corsAllowedOrigins).toEqual([
        "https://www.kycraft.cn",
        "https://kycraft.cn",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
      ]);
    }
  });

  it("rejects invalid CORS_ALLOWED_ORIGINS entries with a clear error", () => {
    const invalidValues = [
      "not an origin",
      "ftp://example.com",
      "https://user:password@example.com",
      "https://example.com/path",
      "https://example.com?mode=unsafe",
      "https://example.com#unsafe",
      "http://www.kycraft.cn",
      "https://www.kycraft.cn,,https://kycraft.cn",
      "https://www.kycraft.cn,",
      "https://www.kycraft.cn,http://localhost:5173,https://a.example,https://b.example,https://c.example,https://d.example,https://e.example,https://f.example,https://g.example,https://h.example,https://i.example,https://j.example,https://k.example,https://l.example,https://m.example,https://n.example,https://o.example,https://p.example,https://q.example,https://r.example,https://s.example,https://t.example,https://u.example,https://v.example,https://w.example,https://x.example,https://y.example,https://z.example,https://aa.example,https://ab.example,https://ac.example,https://ad.example,https://ae.example",
      `https://www.kycraft.cn/${"a".repeat(4_100)}`,
      "https://www.kycraft.cn\nhttps://kycraft.cn",
    ];

    for (const value of invalidValues) {
      const error = expectInvalidConfig(() =>
        parseRuntimeConfig(withVariable("CORS_ALLOWED_ORIGINS", value)),
      );
      expect(error.message).toContain("CORS_ALLOWED_ORIGINS");
      expect(error.message).not.toContain("password");
      expect(error.message).not.toContain("a".repeat(20));
    }
  });

  it("rejects a non-string CORS_ALLOWED_ORIGINS value", () => {
    expectInvalidConfig(() => parseRuntimeConfig({ ...VALID_VARS, CORS_ALLOWED_ORIGINS: 123 }));
  });

  it.each(["http://localhost:8787", "http://[::1]:8787"])(
    "accepts the local loopback origin %s",
    (appOrigin) => {
      const config: ExpectedRuntimeConfig = parseRuntimeConfig(
        withVariable("APP_ORIGIN", appOrigin),
      );

      expect(config.appOrigin).toBe(appOrigin);
    },
  );

  it("parses and normalizes custom title, subtitle, link, and icon settings", () => {
    const config: ExpectedRuntimeConfig = parseRuntimeConfig({
      ...VALID_VARS,
      SITE_TITLE: "Acme Maven",
      SITE_SUBTITLE: "Internal artifacts\nfor platform teams",
      SITE_LINK: "https://docs.example.com/portal",
      SITE_ICON: "logo.png",
      SITE_BRAND_COLOR: "#AABBCC",
      SITE_FOOTER: "Acme Maven registry",
    });

    expect(config.site).toEqual({
      title: "Acme Maven",
      subtitle: "Internal artifacts\nfor platform teams",
      link: "https://docs.example.com/portal",
      icon: "http://127.0.0.1:8787/logo.png",
      brandColor: "#aabbcc",
      footer: "Acme Maven registry",
    });
  });

  it.each([
    ["empty title", { SITE_TITLE: "" }],
    ["oversized title", { SITE_TITLE: "x".repeat(101) }],
    ["oversized subtitle", { SITE_SUBTITLE: "x".repeat(501) }],
    ["oversized footer", { SITE_FOOTER: "x".repeat(501) }],
    ["unsafe footer", { SITE_FOOTER: "unsafe\u0000footer" }],
    ["relative link", { SITE_LINK: "/portal" }],
    ["unsafe link scheme", { SITE_LINK: "javascript:alert(1)" }],
    ["link credentials", { SITE_LINK: "https://user:pass@example.com" }],
    ["unsafe icon traversal", { SITE_ICON: "../secret.svg" }],
    ["protocol-relative icon", { SITE_ICON: "//example.com/icon.svg" }],
    ["control character", { SITE_SUBTITLE: "unsafe\u0000subtitle" }],
    ["missing color hash", { SITE_BRAND_COLOR: "2563eb" }],
    ["short color", { SITE_BRAND_COLOR: "#abc" }],
    ["alpha color", { SITE_BRAND_COLOR: "#2563ebff" }],
    ["named color", { SITE_BRAND_COLOR: "blue" }],
    ["invalid color digits", { SITE_BRAND_COLOR: "#gggggg" }],
  ] as const)("rejects an invalid site setting: %s", (_label, overrides) => {
    expectInvalidConfig(() => parseRuntimeConfig({ ...VALID_VARS, ...overrides }));
  });

  it.each(["staging", "production"] as const)("accepts an HTTPS origin for %s", (environment) => {
    const config: ExpectedRuntimeConfig = parseRuntimeConfig({
      ...VALID_VARS,
      ENVIRONMENT: environment,
      APP_ORIGIN: "https://maven.example.com",
      HSTS_MAX_AGE_SECONDS: "31536000",
    });

    expect(config.environment).toBe(environment);
    expect(config.appOrigin).toBe("https://maven.example.com");
    expect(config.hstsMaxAgeSeconds).toBe(31536000);
  });

  it.each(["staging", "production"] as const)(
    "requires the reviewed HSTS policy for %s",
    (environment) => {
      for (const hstsMaxAgeSeconds of [undefined, "", "0", "86400", "63072000"]) {
        const vars: Record<string, string | undefined> = {
          ...VALID_VARS,
          ENVIRONMENT: environment,
          APP_ORIGIN: "https://maven.example.com",
        };
        if (hstsMaxAgeSeconds === undefined) {
          delete vars.HSTS_MAX_AGE_SECONDS;
        } else {
          vars.HSTS_MAX_AGE_SECONDS = hstsMaxAgeSeconds;
        }
        expectInvalidConfig(() => parseRuntimeConfig(vars));
      }
    },
  );

  it("keeps token and repository writes within conservative two-phase GC capacity", () => {
    expect(
      gcCompletionCapacityPerWindow({
        uploadBudgetWindowSeconds: 3_600,
        gcScheduleSeconds: 300,
        gcBatchLimit: 40,
      }),
    ).toBe(240);

    expect(
      parseRuntimeConfig({
        ...VALID_VARS,
        UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "240",
        UPLOAD_WRITES_PER_TOKEN_WINDOW: "240",
      }),
    ).toMatchObject({
      uploadWritesPerRepositoryWindow: 240,
      uploadWritesPerTokenWindow: 240,
    });

    for (const invalid of [
      { UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "241" },
      { UPLOAD_WRITES_PER_TOKEN_WINDOW: "241" },
      { UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "121", GC_SCHEDULE_SECONDS: "600" },
      { UPLOAD_BUDGET_WINDOW_SECONDS: "300" },
    ] as const) {
      expectInvalidConfig(() => parseRuntimeConfig({ ...VALID_VARS, ...invalid }));
    }
  });

  it.each(INVALID_ORIGIN_CASES)(
    "rejects %s with environment %s",
    (_label, environment, appOrigin) => {
      expectInvalidConfig(() =>
        parseRuntimeConfig({
          ...VALID_VARS,
          ENVIRONMENT: environment,
          APP_ORIGIN: appOrigin,
        }),
      );
    },
  );

  it.each(Object.keys(VALID_VARS))("rejects a missing %s variable", (name) => {
    expectInvalidConfig(() => parseRuntimeConfig(withoutVariable(name)));
  });

  it("rejects an unknown environment name", () => {
    expectInvalidConfig(() => parseRuntimeConfig(withVariable("ENVIRONMENT", "qa")));
  });

  it("rejects an unsupported runtime budget version", () => {
    expectInvalidConfig(() => parseRuntimeConfig(withVariable("RUNTIME_CONFIG_VERSION", "2")));
  });

  it.each(Object.keys(VALID_VARS))("rejects an empty %s variable", (name) => {
    expectInvalidConfig(() => parseRuntimeConfig(withVariable(name, "")));
  });

  it.each(NUMERIC_FIELDS)("rejects a non-integer %s value", (field) => {
    expectInvalidConfig(() => parseRuntimeConfig(withVariable(field, "1.5")));
  });

  it.each(NON_POSITIVE_CASES)("rejects the non-positive %s value %s", (field, value) => {
    expectInvalidConfig(() => parseRuntimeConfig(withVariable(field, value)));
  });

  it.each(ABOVE_LIMIT_CASES)("rejects the above-limit %s value %s", (field, value) => {
    expectInvalidConfig(() => parseRuntimeConfig(withVariable(field, value)));
  });

  it("does not echo secret-like origin credentials in the validation error", () => {
    const secret = "do-not-reflect-this-origin-secret";
    const error = expectInvalidConfig(() =>
      parseRuntimeConfig(
        withVariable("APP_ORIGIN", `https://publisher:${secret}@maven.example.com`),
      ),
    );

    expect(error.message).not.toContain(secret);
  });

  it("uses the Worker raw request body type", () => {
    const workerRawBody = null as Request["body"] satisfies ReadableStream<Uint8Array> | null;

    expect(workerRawBody).toBeNull();
  });
});

describe("isTrustedHttpsRequest", () => {
  it("uses the request URL and Cloudflare TLS metadata instead of forwarding headers", () => {
    const request = (url: string, cf?: unknown) =>
      ({ url, cf }) as unknown as Pick<Request, "url" | "cf">;

    expect(
      isTrustedHttpsRequest(request("https://maven.example.com", { tlsVersion: "TLSv1.3" })),
    ).toBe(true);
    expect(
      isTrustedHttpsRequest(request("https://maven.example.com", { tlsVersion: "TLSv1.1" })),
    ).toBe(false);
    expect(
      isTrustedHttpsRequest(request("http://maven.example.com", { tlsVersion: "TLSv1.3" })),
    ).toBe(false);
  });
});
