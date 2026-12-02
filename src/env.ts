export type RuntimeEnvironment = "local" | "staging" | "production";

export interface RuntimeConfig {
  environment: RuntimeEnvironment;
  appOrigin: string;
  maxArtifactBytes: number;
  maxMetadataBytes: number;
  sessionTtlSeconds: number;
}

export class RuntimeConfigError extends Error {
  readonly code = "INVALID_RUNTIME_CONFIG";

  constructor() {
    super("Invalid runtime configuration");
    this.name = "RuntimeConfigError";
  }
}

const MAX_ARTIFACT_BYTES = 67_108_864;
const MAX_METADATA_BYTES = 1_048_576;
const MAX_SESSION_TTL_SECONDS = 28_800;

const environments = new Set<RuntimeEnvironment>(["local", "staging", "production"]);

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
    const loopbackHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
    if (url.protocol !== "http:" || !loopbackHosts.has(url.hostname)) {
      throw new RuntimeConfigError();
    }
  } else if (url.protocol !== "https:") {
    throw new RuntimeConfigError();
  }

  return url.origin;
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

  return {
    environment,
    appOrigin: parseOrigin(requireString(values, "APP_ORIGIN"), environment),
    maxArtifactBytes: requireInteger(values, "MAX_ARTIFACT_BYTES", MAX_ARTIFACT_BYTES),
    maxMetadataBytes: requireInteger(values, "MAX_METADATA_BYTES", MAX_METADATA_BYTES),
    sessionTtlSeconds: requireInteger(values, "SESSION_TTL_SECONDS", MAX_SESSION_TTL_SECONDS),
  };
}
