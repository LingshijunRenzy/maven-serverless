import { DEFAULT_BRAND_COLOR, normalizeBrandColor } from "./theme";

export type RuntimeEnvironment = "local" | "staging" | "production";

export interface SiteSettings {
  readonly title: string;
  readonly subtitle: string;
  readonly link: string;
  readonly icon: string;
  readonly brandColor: string;
  readonly footer: string;
}

interface RuntimeConfigBase {
  runtimeConfigVersion: 1;
  appOrigin: string;
  site: SiteSettings;
  maxArtifactBytes: number;
  maxMetadataBytes: number;
  sessionTtlSeconds: number;
  maxActiveSessionsPerToken: number;
  maxNewSessionsPerTokenWindow: number;
  sessionCreateWindowSeconds: number;
  maxRequestBodiesPerIsolate: number;
  maxMetadataPreprocessingPerIsolate: number;
  requestBodyReadDeadlineMs: number;
  uploadBytesPerRepositoryWindow: number;
  uploadBytesPerTokenWindow: number;
  uploadWritesPerRepositoryWindow: number;
  uploadWritesPerTokenWindow: number;
  uploadBudgetWindowSeconds: number;
  gcScheduleSeconds: number;
  gcBatchLimit: number;
  gcConcurrency: number;
  gcBacklogLimit: number;
  cleanupBatchLimit: number;
  corsAllowedOrigins: readonly string[];
}

export interface LocalRuntimeConfig extends RuntimeConfigBase {
  environment: "local";
  hstsMaxAgeSeconds: null;
}

export interface DeploymentRuntimeConfig extends RuntimeConfigBase {
  environment: "staging" | "production";
  hstsMaxAgeSeconds: number;
}

export type RuntimeConfig = LocalRuntimeConfig | DeploymentRuntimeConfig;

export class RuntimeConfigError extends Error {
  readonly code = "INVALID_RUNTIME_CONFIG";

  constructor(detail?: string) {
    super(
      detail === undefined
        ? "Invalid runtime configuration"
        : `Invalid runtime configuration: ${detail}`,
    );
    this.name = "RuntimeConfigError";
  }
}

const MAX_ARTIFACT_BYTES = 67_108_864;
const MAX_METADATA_BYTES = 1_048_576;
const MAX_SESSION_TTL_SECONDS = 28_800;
const MAX_ACTIVE_SESSIONS_PER_TOKEN = 20;
const MAX_NEW_SESSIONS_PER_TOKEN_WINDOW = 100;
const MAX_SESSION_CREATE_WINDOW_SECONDS = 86_400;
const MAX_REQUEST_BODIES_PER_ISOLATE = 32;
const MAX_METADATA_PREPROCESSING_PER_ISOLATE = 8;
const MAX_REQUEST_BODY_READ_DEADLINE_MS = 60_000;
const MAX_UPLOAD_BYTES_PER_WINDOW = 1_099_511_627_776;
const MAX_UPLOAD_WRITES_PER_WINDOW = 1_000_000;
const MAX_UPLOAD_BUDGET_WINDOW_SECONDS = 86_400;
const MAX_GC_SCHEDULE_SECONDS = 86_400;
const MAX_GC_BATCH_LIMIT = 49;
const MAX_GC_CONCURRENCY = 4;
const MAX_GC_BACKLOG_LIMIT = 10_000;
const MAX_CLEANUP_BATCH_LIMIT = 100;
const MAX_CORS_ALLOWED_ORIGINS_BYTES = 4_096;
const MAX_CORS_ALLOWED_ORIGIN_ENTRIES = 32;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const MAX_SITE_TITLE_BYTES = 100;
const MAX_SITE_SUBTITLE_BYTES = 500;
const MAX_SITE_FOOTER_BYTES = 500;
const MAX_SITE_URL_BYTES = 2_048;
const DEFAULT_SITE_TITLE = "maven-serverless";
const DEFAULT_SITE_SUBTITLE =
  "A private Maven repository with D1 metadata and R2 artifact storage.";
const DEFAULT_SITE_LINK = "https://developers.cloudflare.com/workers/";
const DEFAULT_SITE_FOOTER = "Private by default. Maven compatible by design.";
export const HSTS_MAX_AGE_SECONDS = 31_536_000;

const environments = new Set<RuntimeEnvironment>(["local", "staging", "production"]);

export function gcCompletionCapacityPerWindow(input: {
  readonly uploadBudgetWindowSeconds: number;
  readonly gcScheduleSeconds: number;
  readonly gcBatchLimit: number;
}): number {
  const schedulesPerWindow = Math.floor(input.uploadBudgetWindowSeconds / input.gcScheduleSeconds);
  return Math.floor(schedulesPerWindow / 2) * input.gcBatchLimit;
}

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new RuntimeConfigError();
  }
  return value;
}

function requireInteger(input: Record<string, unknown>, key: string, maximum: number): number {
  const value = requireString(input, key);
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new RuntimeConfigError();
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new RuntimeConfigError();
  }
  return parsed;
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function hasUnsafeControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (
      (codePoint >= 0 && codePoint <= 8) ||
      codePoint === 11 ||
      codePoint === 12 ||
      (codePoint >= 14 && codePoint <= 31) ||
      (codePoint >= 127 && codePoint <= 159)
    );
  });
}

function optionalBoundedText(
  input: Record<string, unknown>,
  key: string,
  defaultValue: string,
  maximumBytes: number,
  allowEmpty: boolean,
): string {
  const raw = input[key];
  if (raw === undefined) {
    return defaultValue;
  }
  if (
    typeof raw !== "string" ||
    utf8Length(raw) > maximumBytes ||
    hasUnsafeControlCharacter(raw) ||
    (!allowEmpty && raw.length === 0)
  ) {
    throw new RuntimeConfigError();
  }
  return raw;
}

function parseAbsoluteHttpUrl(value: string, environment: RuntimeEnvironment): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RuntimeConfigError();
  }
  if (
    (url.protocol !== "https:" && !(environment === "local" && url.protocol === "http:")) ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new RuntimeConfigError();
  }
  return url.href;
}

function parseSiteLink(value: string, environment: RuntimeEnvironment): string {
  if (value === "") {
    return "";
  }
  if (value.includes("\\")) {
    throw new RuntimeConfigError();
  }
  return parseAbsoluteHttpUrl(value, environment);
}

function normalizeSiteIcon(
  value: string,
  appOrigin: string,
  environment: RuntimeEnvironment,
): string {
  if (value === "") {
    return "";
  }
  if (value.includes("\\")) {
    throw new RuntimeConfigError();
  }
  if (!value.includes("://") && !value.startsWith("//")) {
    const segments = value.split("/");
    if (segments.includes("..")) {
      throw new RuntimeConfigError();
    }
    return new URL(value.startsWith("/") ? value : `/${value}`, appOrigin).href;
  }
  return parseAbsoluteHttpUrl(value, environment);
}

function parseSiteSettings(
  input: Record<string, unknown>,
  appOrigin: string,
  environment: RuntimeEnvironment,
): SiteSettings {
  const title = optionalBoundedText(
    input,
    "SITE_TITLE",
    DEFAULT_SITE_TITLE,
    MAX_SITE_TITLE_BYTES,
    false,
  );
  const subtitle = optionalBoundedText(
    input,
    "SITE_SUBTITLE",
    DEFAULT_SITE_SUBTITLE,
    MAX_SITE_SUBTITLE_BYTES,
    true,
  );
  const rawLink = optionalBoundedText(
    input,
    "SITE_LINK",
    DEFAULT_SITE_LINK,
    MAX_SITE_URL_BYTES,
    true,
  );
  const rawIcon = optionalBoundedText(input, "SITE_ICON", "", MAX_SITE_URL_BYTES, true);
  const footer = optionalBoundedText(
    input,
    "SITE_FOOTER",
    DEFAULT_SITE_FOOTER,
    MAX_SITE_FOOTER_BYTES,
    true,
  );
  const rawBrandColor = optionalBoundedText(
    input,
    "SITE_BRAND_COLOR",
    DEFAULT_BRAND_COLOR,
    7,
    false,
  );
  let brandColor: string;
  try {
    brandColor = normalizeBrandColor(rawBrandColor);
  } catch {
    throw new RuntimeConfigError();
  }
  return Object.freeze({
    title,
    subtitle,
    link: parseSiteLink(rawLink, environment),
    icon: normalizeSiteIcon(rawIcon, appOrigin, environment),
    brandColor,
    footer,
  });
}

function parseOrigin(value: string, environment: RuntimeEnvironment): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RuntimeConfigError();
  }

  if (
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new RuntimeConfigError();
  }

  if (environment === "local") {
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
      throw new RuntimeConfigError();
    }
  } else if (url.protocol !== "https:") {
    throw new RuntimeConfigError();
  }

  return url.origin;
}

function parseCorsOrigin(value: string, position: number): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RuntimeConfigError(
      `CORS_ALLOWED_ORIGINS entry ${position} is not a valid absolute origin`,
    );
  }

  if (
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new RuntimeConfigError(
      `CORS_ALLOWED_ORIGINS entry ${position} must be an origin without credentials, path, query, or fragment`,
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new RuntimeConfigError(
      `CORS_ALLOWED_ORIGINS entry ${position} must use an HTTP or HTTPS origin`,
    );
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new RuntimeConfigError(
      `CORS_ALLOWED_ORIGINS entry ${position} must use HTTPS unless it is a loopback origin`,
    );
  }
  return url.origin;
}

export function parseCorsAllowedOrigins(input: Record<string, unknown>): readonly string[] {
  const raw = input.CORS_ALLOWED_ORIGINS;
  if (raw === undefined) {
    return Object.freeze([]);
  }
  if (
    typeof raw !== "string" ||
    utf8Length(raw) > MAX_CORS_ALLOWED_ORIGINS_BYTES ||
    hasUnsafeControlCharacter(raw)
  ) {
    throw new RuntimeConfigError(
      "CORS_ALLOWED_ORIGINS must be a bounded comma-separated list of exact origins",
    );
  }
  if (raw.trim() === "") {
    return Object.freeze([]);
  }

  const entries = raw.split(",").map((entry) => entry.trim());
  if (entries.length > MAX_CORS_ALLOWED_ORIGIN_ENTRIES) {
    throw new RuntimeConfigError(
      `CORS_ALLOWED_ORIGINS must contain at most ${MAX_CORS_ALLOWED_ORIGIN_ENTRIES} origins`,
    );
  }
  const origins: string[] = [];
  for (const [index, entry] of entries.entries()) {
    if (entry === "") {
      throw new RuntimeConfigError(`CORS_ALLOWED_ORIGINS entry ${index + 1} must not be empty`);
    }
    const origin = parseCorsOrigin(entry, index + 1);
    if (!origins.includes(origin)) {
      origins.push(origin);
    }
  }
  return Object.freeze(origins);
}

export function isTrustedHttpsRequest(request: Pick<Request, "url" | "cf">): boolean {
  let protocol: string;
  try {
    protocol = new URL(request.url).protocol;
  } catch {
    return false;
  }
  if (protocol !== "https:") {
    return false;
  }

  if (
    request.cf !== null &&
    typeof request.cf === "object" &&
    "tlsVersion" in request.cf &&
    request.cf.tlsVersion !== undefined
  ) {
    return request.cf.tlsVersion === "TLSv1.2" || request.cf.tlsVersion === "TLSv1.3";
  }
  return true;
}

export function parseRuntimeConfig(input: unknown): RuntimeConfig {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new RuntimeConfigError();
  }

  const values = input as Record<string, unknown>;
  const environmentValue = requireString(values, "ENVIRONMENT");
  if (!environments.has(environmentValue as RuntimeEnvironment)) {
    throw new RuntimeConfigError();
  }
  const environment = environmentValue as RuntimeEnvironment;
  if (requireString(values, "RUNTIME_CONFIG_VERSION") !== "1") {
    throw new RuntimeConfigError();
  }

  const appOrigin = parseOrigin(requireString(values, "APP_ORIGIN"), environment);
  const common = {
    runtimeConfigVersion: 1 as const,
    appOrigin,
    site: parseSiteSettings(values, appOrigin, environment),
    maxArtifactBytes: requireInteger(values, "MAX_ARTIFACT_BYTES", MAX_ARTIFACT_BYTES),
    maxMetadataBytes: requireInteger(values, "MAX_METADATA_BYTES", MAX_METADATA_BYTES),
    sessionTtlSeconds: requireInteger(values, "SESSION_TTL_SECONDS", MAX_SESSION_TTL_SECONDS),
    maxActiveSessionsPerToken: requireInteger(
      values,
      "MAX_ACTIVE_SESSIONS_PER_TOKEN",
      MAX_ACTIVE_SESSIONS_PER_TOKEN,
    ),
    maxNewSessionsPerTokenWindow: requireInteger(
      values,
      "MAX_NEW_SESSIONS_PER_TOKEN_WINDOW",
      MAX_NEW_SESSIONS_PER_TOKEN_WINDOW,
    ),
    sessionCreateWindowSeconds: requireInteger(
      values,
      "SESSION_CREATE_WINDOW_SECONDS",
      MAX_SESSION_CREATE_WINDOW_SECONDS,
    ),
    maxRequestBodiesPerIsolate: requireInteger(
      values,
      "MAX_REQUEST_BODIES_PER_ISOLATE",
      MAX_REQUEST_BODIES_PER_ISOLATE,
    ),
    maxMetadataPreprocessingPerIsolate: requireInteger(
      values,
      "MAX_METADATA_PREPROCESSING_PER_ISOLATE",
      MAX_METADATA_PREPROCESSING_PER_ISOLATE,
    ),
    requestBodyReadDeadlineMs: requireInteger(
      values,
      "REQUEST_BODY_READ_DEADLINE_MS",
      MAX_REQUEST_BODY_READ_DEADLINE_MS,
    ),
    uploadBytesPerRepositoryWindow: requireInteger(
      values,
      "UPLOAD_BYTES_PER_REPOSITORY_WINDOW",
      MAX_UPLOAD_BYTES_PER_WINDOW,
    ),
    uploadBytesPerTokenWindow: requireInteger(
      values,
      "UPLOAD_BYTES_PER_TOKEN_WINDOW",
      MAX_UPLOAD_BYTES_PER_WINDOW,
    ),
    uploadWritesPerRepositoryWindow: requireInteger(
      values,
      "UPLOAD_WRITES_PER_REPOSITORY_WINDOW",
      MAX_UPLOAD_WRITES_PER_WINDOW,
    ),
    uploadWritesPerTokenWindow: requireInteger(
      values,
      "UPLOAD_WRITES_PER_TOKEN_WINDOW",
      MAX_UPLOAD_WRITES_PER_WINDOW,
    ),
    uploadBudgetWindowSeconds: requireInteger(
      values,
      "UPLOAD_BUDGET_WINDOW_SECONDS",
      MAX_UPLOAD_BUDGET_WINDOW_SECONDS,
    ),
    gcScheduleSeconds: requireInteger(values, "GC_SCHEDULE_SECONDS", MAX_GC_SCHEDULE_SECONDS),
    gcBatchLimit: requireInteger(values, "GC_BATCH_LIMIT", MAX_GC_BATCH_LIMIT),
    gcConcurrency: requireInteger(values, "GC_CONCURRENCY", MAX_GC_CONCURRENCY),
    gcBacklogLimit: requireInteger(values, "GC_BACKLOG_LIMIT", MAX_GC_BACKLOG_LIMIT),
    cleanupBatchLimit: requireInteger(values, "CLEANUP_BATCH_LIMIT", MAX_CLEANUP_BATCH_LIMIT),
    corsAllowedOrigins: parseCorsAllowedOrigins(values),
  };
  const writeCapacity = gcCompletionCapacityPerWindow(common);
  if (
    common.uploadWritesPerRepositoryWindow > writeCapacity ||
    common.uploadWritesPerTokenWindow > writeCapacity
  ) {
    throw new RuntimeConfigError();
  }
  if (environment === "local") {
    return { ...common, environment, hstsMaxAgeSeconds: null };
  }
  if (values.HSTS_MAX_AGE_SECONDS !== String(HSTS_MAX_AGE_SECONDS)) {
    throw new RuntimeConfigError();
  }
  return { ...common, environment, hstsMaxAgeSeconds: HSTS_MAX_AGE_SECONDS };
}
