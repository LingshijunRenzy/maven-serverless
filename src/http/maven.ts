import { type Context, Hono } from "hono";

import { D1Catalog } from "../adapters/d1/catalog";
import { isCatalogError } from "../adapters/d1/errors";
import { D1SessionRepository } from "../adapters/d1/sessions";
import { D1TokenRepository } from "../adapters/d1/tokens";
import { D1UploadBudget } from "../adapters/d1/upload-budgets";
import { isArtifactStoreError } from "../adapters/r2/errors";
import { R2ArtifactStore } from "../adapters/r2/store";
import { getIsolateAdmission } from "../application/admission";
import {
  type ApplicationDiagnosticEvent,
  emitApplicationDiagnostic,
} from "../application/diagnostics";
import { DownloadService, DownloadServiceError } from "../application/download";
import type { AuthFailureDecision } from "../application/session";
import {
  constantTimeStringEqual,
  readSessionCookie,
  SESSION_MAX_TTL_SECONDS,
  type SessionEnvironment,
  SessionService,
  serializeSessionCookie,
} from "../application/session";
import {
  type ApplicationBindings,
  AuthorizationService,
  parseAuthorization,
  type RepositoryAccessRecord,
} from "../application/tokens";
import { UploadService, UploadServiceError } from "../application/upload";
import { UploadBudgetRejectedError } from "../application/upload-budget";
import { DomainError } from "../domain/errors";
import { parseRuntimeConfig } from "../env";
import {
  evaluateReadPreconditions,
  HttpConditionError,
  parseMavenContentLength,
  parseSingleRange,
  parseUploadConditions,
  type RangeSelection,
  shouldApplyRange,
} from "../domain/http-conditions";
import {
  classifyMavenPath,
  type MavenChecksumAlgorithm,
  type MavenPathClassification,
  type MavenStoredPathClassification,
} from "../domain/maven-path";
import { parseEncodedLogicalPath, rootCanonicalPath } from "../domain/path";
import type {
  ArtifactStore,
  AuthorizedUpload,
  PublishedFile,
  PublishOutcome,
  StoredObject,
  UploadOperation,
  WriteConditions,
} from "../domain/publication";
import type { CanonicalPath } from "../domain/types";
import {
  type AuthFailureGuard,
  createAuthFailureGuard,
  validateRequestOrigin,
} from "./middleware/api-auth";
import { requestId } from "./middleware/authenticate";
import { BoundedBodyError, boundedBodySource, readBoundedBody } from "./bounded-body";

const REPOSITORY_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CHECKSUM_BODY_MAX_BYTES = 4 * 1_024;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const textEncoder = new TextEncoder();

interface MavenTarget {
  readonly repositorySlug: string;
  readonly path: CanonicalPath;
  readonly classification: MavenPathClassification;
  readonly authorizationPath: CanonicalPath;
  readonly directoryRequest: boolean;
}

interface MavenCatalogPort {
  reserve(input: AuthorizedUpload, signal?: AbortSignal): Promise<UploadOperation>;
  markUploading(id: string, multipartId: string | null): Promise<void>;
  renewUploadLease(id: string): Promise<void>;
  recordMultipartId(id: string, multipartId: string): Promise<void>;
  markObjectReady(id: string, object: StoredObject): Promise<void>;
  markFailed(id: string): Promise<void>;
  publish(id: string, conditions: WriteConditions): Promise<PublishOutcome>;
  findOperation(id: string): Promise<UploadOperation | null>;
  findFile(repositoryId: string, path: CanonicalPath): Promise<PublishedFile | null>;
}

export interface MavenRouterOptions {
  readonly catalog?: (env: ApplicationBindings) => MavenCatalogPort;
  readonly store?: (env: ApplicationBindings) => ArtifactStore;
  readonly authorization?: (env: ApplicationBindings) => AuthorizationService;
  readonly authFailure?: (env: ApplicationBindings) => AuthFailureGuard;
}

type MavenContext = Context<{ Bindings: ApplicationBindings }>;
interface MavenDiagnosticContext {
  readonly repositoryId: string | null;
  readonly repositorySlug: string;
  readonly path: CanonicalPath;
}
type MavenIdentity = Extract<
  Awaited<ReturnType<AuthorizationService["authorize"]>>,
  { readonly kind: "authorized" }
>["identity"];

function parseTarget(url: string): MavenTarget {
  const pathname = new URL(url).pathname;
  const prefix = "/maven/";
  if (!pathname.startsWith(prefix)) {
    throw new DomainError("INVALID_PATH");
  }
  const remainder = pathname.slice(prefix.length);
  const separator = remainder.indexOf("/");
  if (remainder === "" || separator === 0) {
    throw new DomainError("INVALID_PATH");
  }
  const repositorySlug = separator < 0 ? remainder : remainder.slice(0, separator);
  if (!REPOSITORY_SLUG_PATTERN.test(repositorySlug)) {
    throw new DomainError("INVALID_PATH");
  }
  const encodedLogicalPath = separator < 0 ? "" : remainder.slice(separator + 1);
  if (encodedLogicalPath === "" || encodedLogicalPath.endsWith("/")) {
    const directoryPath =
      encodedLogicalPath === ""
        ? rootCanonicalPath()
        : parseEncodedLogicalPath(encodedLogicalPath.slice(0, -1));
    return {
      repositorySlug,
      path: directoryPath,
      classification: classifyMavenPath(directoryPath),
      authorizationPath: directoryPath,
      directoryRequest: true,
    };
  }
  const path = parseEncodedLogicalPath(encodedLogicalPath);
  const classification = classifyMavenPath(path);
  return {
    repositorySlug,
    path,
    classification,
    authorizationPath: classification.kind === "checksum" ? classification.parentPath : path,
    directoryRequest: false,
  };
}

function mavenError(
  _context: MavenContext,
  status: 400 | 401 | 403 | 404 | 405 | 408 | 409 | 412 | 413 | 416 | 422 | 428 | 429 | 500 | 503,
  code: string,
  message: string,
  id = requestId(),
  allow?: string,
  retryAfterSeconds?: number,
  setCookie?: string,
): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Request-ID": id,
  });
  if (status === 401) {
    headers.set("WWW-Authenticate", 'Basic realm="maven-serverless", charset="UTF-8"');
  }
  if (allow !== undefined) {
    headers.set("Allow", allow);
  }
  if (status === 429) {
    headers.set("Retry-After", String(retryAfterSeconds ?? 1));
  }
  if (setCookie !== undefined) {
    headers.set("Set-Cookie", setCookie);
  }
  return new Response(`${code}: ${message} request=${id}\n`, { status, headers });
}

function expiredSessionCookie(environment: SessionEnvironment): string {
  return serializeSessionCookie({
    environment,
    value: "",
    maxAgeSeconds: 0,
  });
}

function authorizationTarget(target: MavenTarget, capability: "read" | "deploy") {
  return {
    repositorySlug: target.repositorySlug,
    path: target.authorizationPath,
    capability,
  };
}

async function authenticate(
  context: MavenContext,
  service: AuthorizationService,
  failureGuard: AuthFailureGuard,
  target: MavenTarget,
  capability: "read" | "deploy",
  id: string,
  diagnosticContext: MavenDiagnosticContext,
): Promise<MavenIdentity | Response> {
  const parsed = parseAuthorization(context.req.header("Authorization") ?? null);
  if (parsed.kind === "invalid") {
    return recordMavenAuthenticationFailure(
      context,
      failureGuard,
      id,
      "INVALID_AUTHENTICATION",
      "Invalid Authorization header",
      undefined,
      diagnosticContext,
    );
  }
  const authorization = authorizationTarget(target, capability);
  if (parsed.kind === "valid") {
    const decision = await service.authorize(parsed.credential, authorization);
    if (decision.kind === "unauthenticated") {
      return resolveAuthorizationDecision(context, failureGuard, decision, id, diagnosticContext);
    }
    const originFailure = validateRequestOrigin(
      context.req.method,
      "authorization",
      context.req.raw.headers,
      failureGuard.config.appOrigin,
    );
    if (originFailure !== null) {
      return mavenError(context, 403, "FORBIDDEN", "The request Origin is not allowed", id);
    }
    return resolveAuthorizationDecision(context, failureGuard, decision, id, diagnosticContext);
  }

  const cookie = readSessionCookie(
    context.req.header("Cookie") ?? null,
    failureGuard.config.environment as SessionEnvironment,
  );
  const usesSession = cookie.kind !== "absent";
  const originFailure = validateRequestOrigin(
    context.req.method,
    usesSession ? "session" : "authorization",
    context.req.raw.headers,
    failureGuard.config.appOrigin,
  );
  if (originFailure !== null) {
    return mavenError(context, 403, "FORBIDDEN", "The request Origin is not allowed", id);
  }

  if (cookie.kind === "invalid") {
    return recordMavenAuthenticationFailure(
      context,
      failureGuard,
      id,
      "INVALID_AUTHENTICATION",
      "Session cookie is invalid",
      expiredSessionCookie(failureGuard.config.environment as SessionEnvironment),
      diagnosticContext,
    );
  }
  let decision: Awaited<ReturnType<AuthorizationService["authorize"]>>;
  if (cookie.kind === "present") {
    const sessions = new SessionService(new D1SessionRepository(context.env.DB), {
      sessionTtlSeconds: Math.min(failureGuard.config.sessionTtlSeconds, SESSION_MAX_TTL_SECONDS),
      maxActiveSessionsPerToken: failureGuard.config.maxActiveSessionsPerToken,
      maxNewSessionsPerTokenWindow: failureGuard.config.maxNewSessionsPerTokenWindow,
      sessionCreateWindowSeconds: failureGuard.config.sessionCreateWindowSeconds,
    });
    const verification = await sessions.verify(cookie.value);
    if (verification.kind === "invalid") {
      return recordMavenAuthenticationFailure(
        context,
        failureGuard,
        id,
        "INVALID_AUTHENTICATION",
        "Browser session is invalid",
        expiredSessionCookie(failureGuard.config.environment as SessionEnvironment),
        diagnosticContext,
      );
    }
    if (verification.kind !== "authenticated") {
      emitMavenDiagnostic(
        verification.kind === "integrity_error" ? "maven.unknown.failure" : "maven.storage.failure",
        verification.kind === "integrity_error" ? "SESSION_INTEGRITY_ERROR" : "SESSION_UNAVAILABLE",
        id,
        diagnosticContext,
      );
      return mavenError(
        context,
        verification.kind === "integrity_error" ? 500 : 503,
        verification.kind === "integrity_error" ? "SESSION_INTEGRITY_ERROR" : "SESSION_UNAVAILABLE",
        "Browser session authentication is unavailable",
        id,
      );
    }

    if (
      !["GET", "HEAD", "OPTIONS"].includes(context.req.method.toUpperCase()) &&
      !constantTimeStringEqual(context.req.header("X-CSRF-Token") ?? "", verification.csrfToken)
    ) {
      return mavenError(context, 403, "FORBIDDEN", "CSRF validation failed", id);
    }
    decision = await service.authorizePrincipal(
      {
        kind: verification.identity.role,
        role: verification.identity.role,
        tokenId: verification.identity.tokenId,
      },
      authorization,
    );
  } else {
    decision = await service.authorize(null, authorization);
  }
  return resolveAuthorizationDecision(context, failureGuard, decision, id, diagnosticContext);
}

async function resolveAuthorizationDecision(
  context: MavenContext,
  failureGuard: AuthFailureGuard,
  decision: Awaited<ReturnType<AuthorizationService["authorize"]>>,
  id: string,
  diagnosticContext: MavenDiagnosticContext,
): Promise<MavenIdentity | Response> {
  switch (decision.kind) {
    case "authorized":
      return decision.identity;
    case "unauthenticated":
      return recordMavenAuthenticationFailure(
        context,
        failureGuard,
        id,
        "AUTHENTICATION_REQUIRED",
        "Valid credentials are required",
        undefined,
        diagnosticContext,
      );
    case "forbidden":
      return mavenError(context, 403, "FORBIDDEN", "The token does not grant this operation", id);
    case "not_found":
      return mavenError(context, 404, "NOT_FOUND", "Repository is unavailable", id);
    case "integrity_error":
      emitMavenDiagnostic(
        "maven.unknown.failure",
        "AUTHORIZATION_INTEGRITY_ERROR",
        id,
        diagnosticContext,
      );
      return mavenError(
        context,
        500,
        "AUTHORIZATION_INTEGRITY_ERROR",
        "Authorization is invalid",
        id,
      );
    case "unavailable":
      emitMavenDiagnostic(
        "maven.storage.failure",
        "AUTHORIZATION_UNAVAILABLE",
        id,
        diagnosticContext,
      );
      return mavenError(
        context,
        503,
        "AUTHORIZATION_UNAVAILABLE",
        "Authorization storage is unavailable",
        id,
      );
  }
}

async function recordMavenAuthenticationFailure(
  context: MavenContext,
  failureGuard: AuthFailureGuard,
  id: string,
  code: string,
  message: string,
  setCookie?: string,
  diagnosticContext?: MavenDiagnosticContext,
): Promise<Response> {
  let decision: AuthFailureDecision;
  try {
    decision = await failureGuard.record(context.req.raw);
  } catch {
    emitMavenDiagnostic(
      "maven.storage.failure",
      "AUTHENTICATION_UNAVAILABLE",
      id,
      diagnosticContext,
    );
    return mavenError(
      context,
      503,
      "AUTHENTICATION_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
      id,
      undefined,
      undefined,
      setCookie,
    );
  }
  switch (decision.kind) {
    case "allowed":
      return mavenError(context, 401, code, message, id, undefined, undefined, setCookie);
    case "limited":
      return mavenError(
        context,
        429,
        "AUTHENTICATION_RATE_LIMITED",
        "Too many authentication failures",
        id,
        undefined,
        decision.retryAfterSeconds,
        setCookie,
      );
    case "unavailable":
      emitMavenDiagnostic(
        "maven.storage.failure",
        "AUTHENTICATION_UNAVAILABLE",
        id,
        diagnosticContext,
      );
      return mavenError(
        context,
        503,
        "AUTHENTICATION_UNAVAILABLE",
        "Authentication rate limiting is unavailable",
        id,
        undefined,
        undefined,
        setCookie,
      );
  }
}

function quotedSha256(value: string): string {
  return `"${value}"`;
}

function lastModified(committedAt: number): string {
  return new Date(Math.floor(committedAt / 1_000) * 1_000).toUTCString();
}

function representationMetadata(file: PublishedFile, repository: RepositoryAccessRecord) {
  const classification = classifyMavenPath(file.path);
  const mutable = classification.kind !== "artifact" || repository.allowRedeploy;
  return {
    etag: quotedSha256(file.digests.sha256),
    committedAt: file.committedAt,
    dateConditionsAllowed: !mutable,
  };
}

function contentDisposition(name: string): string {
  const fallback = name
    .replace(/[^\x20-\x7e]/g, "_")
    .replaceAll("\\", "_")
    .replaceAll('"', "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseChecksumBody(
  bytes: Uint8Array,
  algorithm: MavenChecksumAlgorithm,
  parentName: string,
): string {
  const expectedLength = { md5: 32, sha1: 40, sha256: 64, sha512: 128 }[algorithm];
  let value: string;
  try {
    value = textDecoder.decode(bytes).trim();
  } catch {
    throw new HttpConditionError();
  }
  if (
    value.length === 0 ||
    Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return (
        (code <= 31 && character !== "\t" && character !== "\n" && character !== "\r") ||
        code === 127
      );
    })
  ) {
    throw new HttpConditionError();
  }
  if (new RegExp(`^[0-9A-Fa-f]{${expectedLength}}$`).test(value)) {
    return value.toLowerCase();
  }
  const match = new RegExp(`^([0-9A-Fa-f]{${expectedLength}})[ \\t]+(\\*?)([^\\r\\n]+)$`).exec(
    value,
  );
  const digest = match?.[1];
  const filename = match?.[3];
  if (digest === undefined || filename === undefined || filename !== parentName) {
    throw new HttpConditionError();
  }
  return digest.toLowerCase();
}

function rangeNotSatisfiable(_context: MavenContext, file: PublishedFile, id: string): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Range": `bytes */${file.size}`,
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Request-ID": id,
  });
  return new Response("RANGE_NOT_SATISFIABLE: Requested range is unavailable\n", {
    status: 416,
    headers,
  });
}

function emitMavenDiagnostic(
  event: ApplicationDiagnosticEvent,
  errorCode: string,
  id: string,
  diagnosticContext?: MavenDiagnosticContext,
): void {
  emitApplicationDiagnostic({
    event,
    errorCode,
    requestId: id,
    repositoryId: diagnosticContext?.repositoryId ?? null,
    repositorySlug: diagnosticContext?.repositorySlug ?? null,
    canonicalPath: diagnosticContext?.path ?? null,
    operationId: null,
  });
}

function mapThrownError(
  context: MavenContext,
  error: unknown,
  id: string,
  diagnosticContext?: MavenDiagnosticContext,
): Response {
  if (isCatalogError(error)) {
    switch (error.code) {
      case "INVALID_ARGUMENT":
      case "CHECKSUM_IS_VIRTUAL":
        return mavenError(context, 400, error.code, error.message, id);
      case "TOKEN_INVALID":
        return mavenError(context, 401, error.code, error.message, id);
      case "GRANT_MISSING":
        return mavenError(context, 403, error.code, error.message, id);
      case "REPOSITORY_UNAVAILABLE":
        return mavenError(context, 404, error.code, error.message, id);
      case "INVALID_STATE":
      case "OPERATION_EXPIRED":
      case "WRITE_CONFLICT":
      case "PATH_KIND_CONFLICT":
        return mavenError(context, 409, error.code, error.message, id);
      case "PRECONDITION_FAILED":
      case "REPOSITORY_REVISION_MISMATCH":
        return mavenError(context, 412, error.code, error.message, id);
      case "VERSION_POLICY_VIOLATION":
        return mavenError(context, 422, error.code, error.message, id);
      case "GC_BACKLOG_LIMIT_EXCEEDED":
        emitMavenDiagnostic("resource_budget.rejection", error.code, id, diagnosticContext);
        return mavenError(context, 429, error.code, error.message, id, undefined, 1);
      case "DATABASE_ERROR":
      case "OBJECT_KEY_MISMATCH":
      case "OPERATION_NOT_FOUND":
        emitMavenDiagnostic("maven.storage.failure", error.code, id, diagnosticContext);
        return mavenError(context, 503, error.code, error.message, id);
      case "INVALID_CURSOR":
        return mavenError(context, 400, error.code, error.message, id);
    }
  }
  if (error instanceof HttpConditionError) {
    return mavenError(context, 400, "INVALID_HEADER", error.message, id);
  }
  if (error instanceof BoundedBodyError) {
    const status =
      error.code === "BODY_TOO_LARGE"
        ? 413
        : error.code === "BODY_READ_TIMEOUT"
          ? 408
          : error.code === "BODY_ADMISSION_EXCEEDED"
            ? 429
            : 400;
    if (status === 408 || status === 429) {
      emitMavenDiagnostic("resource_budget.rejection", error.code, id, diagnosticContext);
    }
    return mavenError(
      context,
      status,
      error.code,
      error.message,
      id,
      undefined,
      status === 429 ? 1 : undefined,
    );
  }
  if (error instanceof UploadServiceError) {
    const status =
      error.code === "BODY_TOO_LARGE"
        ? 413
        : error.code === "BODY_TIMEOUT"
          ? 408
          : error.code === "METADATA_ADMISSION_EXCEEDED"
            ? 429
            : error.code === "STORAGE_UNAVAILABLE"
              ? 503
              : 400;
    if (status === 503) {
      emitMavenDiagnostic("maven.storage.failure", error.code, id, diagnosticContext);
    }
    if (status === 408 || status === 429) {
      emitMavenDiagnostic("resource_budget.rejection", error.code, id, diagnosticContext);
    }
    return mavenError(
      context,
      status,
      error.code,
      error.message,
      id,
      undefined,
      status === 429 ? 1 : undefined,
    );
  }
  if (error instanceof UploadBudgetRejectedError) {
    emitMavenDiagnostic("resource_budget.rejection", error.code, id, diagnosticContext);
    return mavenError(
      context,
      429,
      error.code,
      error.message,
      id,
      undefined,
      error.retryAfterSeconds,
    );
  }
  if (isArtifactStoreError(error)) {
    if (error.code === "ADMISSION_EXCEEDED") {
      return mavenError(context, 429, error.code, error.message, id);
    }
    if (error.code === "BODY_TOO_LARGE") {
      return mavenError(context, 413, error.code, error.message, id);
    }
    if (
      error.code === "INVALID_ARGUMENT" ||
      error.code === "LENGTH_MISMATCH" ||
      error.code === "READER_ERROR" ||
      error.code === "ABORTED"
    ) {
      return mavenError(context, 400, error.code, error.message, id);
    }
    emitMavenDiagnostic("maven.storage.failure", error.code, id, diagnosticContext);
    return mavenError(context, 503, error.code, error.message, id);
  }
  if (error instanceof DownloadServiceError) {
    emitMavenDiagnostic(
      error.code === "R2_OBJECT_MISSING"
        ? "maven.published_object.missing"
        : error.code === "R2_OBJECT_INCONSISTENT"
          ? "maven.published_object.inconsistent"
          : "maven.storage.failure",
      error.code,
      id,
      diagnosticContext,
    );
    return mavenError(context, 503, error.code, error.message, id);
  }
  if (error instanceof DomainError) {
    if (error.code === "METADATA_TOO_LARGE") {
      return mavenError(context, 413, error.code, error.message, id);
    }
    if (error.code === "INVALID_METADATA") {
      return mavenError(context, 422, error.code, error.message, id);
    }
    return mavenError(context, 400, error.code, error.message, id);
  }
  emitMavenDiagnostic("maven.unknown.failure", "INTERNAL_ERROR", id, diagnosticContext);
  return mavenError(context, 500, "INTERNAL_ERROR", "Internal server error", id);
}

function principalForWrite(identity: MavenIdentity): {
  readonly tokenId: string;
  readonly role: "admin" | "service";
} {
  if (identity.principal.kind === "anonymous") {
    throw new Error("Anonymous identity cannot write");
  }
  return {
    tokenId: identity.principal.tokenId,
    role: identity.principal.role,
  };
}

async function handleChecksumGet(
  context: MavenContext,
  identity: MavenIdentity,
  target: MavenTarget & {
    readonly classification: Extract<MavenPathClassification, { kind: "checksum" }>;
  },
  download: DownloadService,
  id: string,
): Promise<Response> {
  const parent = await download.findFile(identity.repository.id, target.classification.parentPath);
  if (parent === null) {
    return mavenError(context, 404, "NOT_FOUND", "File not found", id);
  }
  const body = textEncoder.encode(`${parent.digests[target.classification.algorithm]}\n`);
  const sidecarEtag = quotedSha256(await sha256Hex(body));
  const representation = {
    etag: sidecarEtag,
    committedAt: parent.committedAt,
    dateConditionsAllowed: false,
  };
  const precondition = evaluateReadPreconditions(representation, {
    ifMatch: context.req.header("If-Match") ?? null,
    ifUnmodifiedSince: context.req.header("If-Unmodified-Since") ?? null,
    ifNoneMatch: context.req.header("If-None-Match") ?? null,
    ifModifiedSince: context.req.header("If-Modified-Since") ?? null,
  });
  if (precondition === "precondition_failed") {
    return mavenError(context, 412, "PRECONDITION_FAILED", "If-Match did not match", id);
  }
  if (precondition === "not_modified") {
    await download.verifyHead(parent);
    const headers = commonRepresentationHeaders(parent, id, undefined, false);
    headers.set("ETag", sidecarEtag);
    return new Response(null, {
      status: 304,
      headers,
    });
  }
  await download.verifyHead(parent);
  const headers = commonRepresentationHeaders(parent, id, body.byteLength, false);
  headers.set("ETag", sidecarEtag);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response(context.req.method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}

function commonRepresentationHeaders(
  file: PublishedFile,
  id: string,
  contentLength: number | undefined,
  mainArtifact: boolean,
): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    ETag: quotedSha256(file.digests.sha256),
    "Last-Modified": lastModified(file.committedAt),
    "X-Content-Type-Options": "nosniff",
    "X-Request-ID": id,
  });
  if (contentLength !== undefined) {
    headers.set("Content-Length", String(contentLength));
  }
  if (mainArtifact) {
    headers.set("Accept-Ranges", "bytes");
    headers.set("Content-Disposition", contentDisposition(file.name));
    headers.set("Content-Type", file.contentType);
  }
  return headers;
}

async function handleChecksumPut(
  context: MavenContext,
  identity: MavenIdentity,
  target: MavenTarget & {
    readonly classification: Extract<MavenPathClassification, { kind: "checksum" }>;
  },
  download: DownloadService,
  id: string,
): Promise<Response> {
  parseMavenContentLength(context.req.raw.headers);
  const config = parseRuntimeConfig(context.env);
  const bytes = await readBoundedBody(boundedBodySource(context.req.raw), {
    maxBytes: CHECKSUM_BODY_MAX_BYTES,
    deadlineMs: config.requestBodyReadDeadlineMs,
    admission: getIsolateAdmission("bounded-request-body", config.maxRequestBodiesPerIsolate),
  });
  const supplied = parseChecksumBody(
    bytes,
    target.classification.algorithm,
    target.classification.parent.name,
  );
  const checkedParent = await download.findFile(
    identity.repository.id,
    target.classification.parentPath,
  );
  if (checkedParent === null) {
    return mavenError(context, 404, "NOT_FOUND", "Checksum parent is missing", id);
  }
  const current = await download.findFile(identity.repository.id, target.classification.parentPath);
  if (current === null) {
    return mavenError(context, 404, "NOT_FOUND", "Checksum parent is missing", id);
  }
  if (current.digests[target.classification.algorithm] !== supplied) {
    return mavenError(
      context,
      409,
      "CHECKSUM_MISMATCH",
      "Checksum does not match the current file",
      id,
    );
  }
  return new Response(null, {
    status: 204,
    headers: {
      "Cache-Control": "no-store",
      "X-Request-ID": id,
    },
  });
}

async function handleDownload(
  context: MavenContext,
  identity: MavenIdentity,
  target: MavenTarget,
  download: DownloadService,
  id: string,
): Promise<Response> {
  const file = await download.findFile(identity.repository.id, target.path);
  if (file === null) {
    return mavenError(context, 404, "NOT_FOUND", "File not found", id);
  }
  const representation = representationMetadata(file, identity.repository);
  const precondition = evaluateReadPreconditions(representation, {
    ifMatch: context.req.header("If-Match") ?? null,
    ifUnmodifiedSince: context.req.header("If-Unmodified-Since") ?? null,
    ifNoneMatch: context.req.header("If-None-Match") ?? null,
    ifModifiedSince: context.req.header("If-Modified-Since") ?? null,
  });
  if (precondition === "precondition_failed") {
    return mavenError(context, 412, "PRECONDITION_FAILED", "If-Match did not match", id);
  }
  if (precondition === "not_modified") {
    await download.verifyHead(file);
    return new Response(null, {
      status: 304,
      headers: commonRepresentationHeaders(file, id, undefined, true),
    });
  }

  if (context.req.method === "HEAD") {
    await download.verifyHead(file);
    return new Response(null, {
      status: 200,
      headers: commonRepresentationHeaders(file, id, file.size, true),
    });
  }

  let selection: RangeSelection = { kind: "ignore" };
  if (
    context.req.method === "GET" &&
    shouldApplyRange(representation, context.req.header("If-Range") ?? null)
  ) {
    selection = parseSingleRange(context.req.header("Range") ?? null, file.size);
  }
  if (selection.kind === "unsatisfiable") {
    await download.verifyHead(file);
    return rangeNotSatisfiable(context, file, id);
  }
  if (selection.kind === "range") {
    await download.verifyHead(file);
  }
  const object = await download.read(
    file,
    selection.kind === "range" ? { offset: selection.offset, length: selection.length } : undefined,
  );
  const headers = commonRepresentationHeaders(
    file,
    id,
    selection.kind === "range" ? selection.length : file.size,
    true,
  );
  if (selection.kind === "range") {
    headers.set(
      "Content-Range",
      `bytes ${selection.offset}-${selection.offset + selection.length - 1}/${file.size}`,
    );
  }
  return new Response(object.body, {
    status: selection.kind === "range" ? 206 : 200,
    headers,
  });
}

async function handleUpload(
  context: MavenContext,
  identity: MavenIdentity,
  target: MavenTarget & { readonly classification: MavenStoredPathClassification },
  catalog: MavenCatalogPort,
  store: ArtifactStore,
  config: AuthFailureGuard["config"],
  maximumBytes: number,
  id: string,
): Promise<Response> {
  const contentLength = parseMavenContentLength(context.req.raw.headers);
  if (contentLength !== null && contentLength > maximumBytes) {
    await context.req.raw.body
      ?.cancel("Request body exceeds the configured byte limit")
      .catch(() => undefined);
    return mavenError(context, 413, "BODY_TOO_LARGE", "Request body exceeds the byte limit", id);
  }
  const conditions = parseUploadConditions(context.req.raw.headers);
  const principal = principalForWrite(identity);
  const upload = new UploadService({
    catalog,
    store,
    budget: new D1UploadBudget(context.env.DB, {
      windowSeconds: config.uploadBudgetWindowSeconds,
      repositoryByteLimit: config.uploadBytesPerRepositoryWindow,
      tokenByteLimit: config.uploadBytesPerTokenWindow,
      repositoryWriteLimit: config.uploadWritesPerRepositoryWindow,
      tokenWriteLimit: config.uploadWritesPerTokenWindow,
    }),
    metadataAdmission: getIsolateAdmission(
      "metadata-preprocessing",
      config.maxMetadataPreprocessingPerIsolate,
    ),
    requestBodyReadDeadlineMs: config.requestBodyReadDeadlineMs,
  });
  const result = await upload.upload({
    repository: identity.repository,
    actorTokenId: principal.tokenId,
    actorRole: principal.role,
    path: target.path,
    classification: target.classification,
    body: context.req.raw.body,
    contentLength,
    maxBytes: maximumBytes,
    signal: context.req.raw.signal,
    ifMatch: conditions.ifMatch,
    createOnly: conditions.createOnly,
    gcBacklogLimit: config.gcBacklogLimit,
  });
  return new Response(null, {
    status: result.status,
    headers: {
      "Cache-Control": "no-store",
      "X-Request-ID": id,
    },
  });
}

export function createMavenRouter(options: MavenRouterOptions = {}): Hono<{
  Bindings: ApplicationBindings;
}> {
  const router = new Hono<{ Bindings: ApplicationBindings }>();
  router.all("*", async (context) => {
    const id = requestId();
    let target: MavenTarget;
    try {
      target = parseTarget(context.req.raw.url);
    } catch (error) {
      return mapThrownError(context, error, id);
    }
    let repositoryId: string | null = null;
    const diagnosticContext = (): MavenDiagnosticContext => ({
      repositoryId,
      repositorySlug: target.repositorySlug,
      path: target.authorizationPath,
    });
    if (
      !target.directoryRequest &&
      target.classification.kind === "invalid" &&
      target.classification.reason === "checksum-of-checksum"
    ) {
      return mavenError(
        context,
        400,
        "INVALID_PATH",
        "Checksum resources cannot be checksummed",
        id,
      );
    }
    if (
      !target.directoryRequest &&
      target.classification.kind === "invalid" &&
      (target.classification.reason === "invalid-artifact-layout" ||
        target.classification.reason === "invalid-checksum-parent")
    ) {
      return mavenError(
        context,
        422,
        "INVALID_MAVEN_LAYOUT",
        "Maven artifacts require group/artifact/version/file",
        id,
      );
    }
    if (!target.directoryRequest && target.classification.kind === "invalid") {
      return mavenError(context, 400, "INVALID_PATH", "Maven path is invalid", id);
    }

    const method = context.req.method;
    let failureGuard: AuthFailureGuard;
    try {
      failureGuard = options.authFailure?.(context.env) ?? createAuthFailureGuard(context.env);
    } catch {
      emitMavenDiagnostic(
        "http.configuration.failure",
        "CONFIGURATION_UNAVAILABLE",
        id,
        diagnosticContext(),
      );
      return mavenError(
        context,
        503,
        "CONFIGURATION_UNAVAILABLE",
        "Service configuration is unavailable",
        id,
      );
    }
    const catalog = options.catalog?.(context.env) ?? new D1Catalog(context.env.DB);
    const store = options.store?.(context.env) ?? new R2ArtifactStore(context.env.R2_ARTIFACTS);
    const authorization =
      options.authorization?.(context.env) ??
      new AuthorizationService(new D1TokenRepository(context.env.DB));
    const download = new DownloadService({ catalog, store });
    const capability = method === "PUT" ? "deploy" : "read";

    try {
      const identity = await authenticate(
        context,
        authorization,
        failureGuard,
        target,
        capability,
        id,
        diagnosticContext(),
      );
      if (identity instanceof Response) {
        return identity;
      }
      repositoryId = identity.repository.id;
      if (target.directoryRequest) {
        return mavenError(context, 404, "NOT_FOUND", "Maven directories use /browse", id);
      }
      const allow =
        target.classification.kind === "checksum" ? "GET, HEAD, PUT" : "GET, HEAD, PUT, DELETE";
      if (!["GET", "HEAD", "PUT"].includes(method)) {
        return mavenError(context, 405, "METHOD_NOT_ALLOWED", "Method is not supported", id, allow);
      }
      if (target.classification.kind === "checksum") {
        if (method === "PUT") {
          return await handleChecksumPut(
            context,
            identity,
            { ...target, classification: target.classification },
            download,
            id,
          );
        }
        return await handleChecksumGet(
          context,
          identity,
          { ...target, classification: target.classification },
          download,
          id,
        );
      }
      if (target.classification.kind === "invalid") {
        if (
          target.classification.reason === "invalid-artifact-layout" ||
          target.classification.reason === "invalid-checksum-parent"
        ) {
          return mavenError(
            context,
            422,
            "INVALID_MAVEN_LAYOUT",
            "Maven artifacts require group/artifact/version/file",
            id,
          );
        }
        return mavenError(context, 400, "INVALID_PATH", "Maven path is invalid", id);
      }
      if (method === "PUT") {
        const maximumBytes =
          target.classification.kind === "metadata"
            ? failureGuard.config.maxMetadataBytes
            : failureGuard.config.maxArtifactBytes;
        return await handleUpload(
          context,
          identity,
          { ...target, classification: target.classification },
          catalog,
          store,
          failureGuard.config,
          maximumBytes,
          id,
        );
      }
      return await handleDownload(context, identity, target, download, id);
    } catch (error) {
      return mapThrownError(context, error, id, diagnosticContext());
    }
  });
  return router;
}
