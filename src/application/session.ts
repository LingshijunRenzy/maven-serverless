import {
  base64UrlEncode,
  constantTimeDigestEqual,
  decodeBase64Url,
  type RandomBytes,
  type TokenRole,
  tokenSecretHash,
} from "./tokens";

export const SESSION_MAX_TTL_SECONDS = 28_800;
export const AUTH_FAILURE_LIMIT = 20;
export const AUTH_FAILURE_WINDOW_MS = 10 * 60 * 1_000;
export const MAX_AUTH_FAILURE_BUCKETS = 10_000;

const SESSION_CONTEXT = "maven-session-v1";
const CSRF_CONTEXT = "maven-csrf-v1";
const AUTH_RATE_CONTEXT = "maven-auth-rate-v1";
const SESSION_BYTES = 32;
const TOKEN_ID_PATTERN = /^t_[A-Za-z0-9_-]{16}$/u;
const TOKEN_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const LOWER_HEX_64_PATTERN = /^[0-9a-f]{64}$/u;
const UNKNOWN_TOKEN_DUMMY_DIGEST = new Uint8Array(32).fill(0xa5);
const textEncoder = new TextEncoder();

export type SessionEnvironment = "local" | "staging" | "production";

export interface SessionTokenRecord {
  readonly id: string;
  readonly secretHash: string;
  readonly role: string;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

export interface StoredSession {
  readonly sessionHash: string;
  readonly tokenId: string;
  readonly csrfHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly tokenRole: string;
  readonly tokenExpiresAt: number;
  readonly tokenRevokedAt: number | null;
}

export interface NewSession {
  readonly sessionHash: string;
  readonly tokenId: string;
  readonly csrfHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface SessionInsertAdmission {
  readonly now: number;
  readonly windowMs: number;
  readonly maxActiveSessions: number;
  readonly maxNewSessions: number;
}

export interface SessionRepository {
  findTokenById(id: string): Promise<SessionTokenRecord | null>;
  insertSession(session: NewSession, admission?: SessionInsertAdmission): Promise<void>;
  findSessionByHash(sessionHash: string): Promise<StoredSession | null>;
  deleteSessionByHash(sessionHash: string): Promise<void>;
}

export interface SessionIdentity {
  readonly tokenId: string;
  readonly role: TokenRole;
}

export type TokenAuthenticationResult =
  | {
      readonly kind: "authenticated";
      readonly identity: SessionIdentity;
      readonly expiresAt: number;
    }
  | { readonly kind: "invalid" }
  | { readonly kind: "integrity_error" }
  | { readonly kind: "unavailable" };

export type SessionLoginResult =
  | {
      readonly kind: "authenticated";
      readonly identity: SessionIdentity;
      readonly sessionValue: string;
      readonly csrfToken: string;
      readonly createdAt: number;
      readonly expiresAt: number;
    }
  | { readonly kind: "active_limit" }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number }
  | { readonly kind: "invalid" }
  | { readonly kind: "integrity_error" }
  | { readonly kind: "unavailable" };

export type SessionAdmissionRejectionKind = "active_limit" | "rate_limited";

export class SessionAdmissionRejectedError extends Error {
  readonly kind: SessionAdmissionRejectionKind;
  readonly retryAfterSeconds: number;

  constructor(kind: SessionAdmissionRejectionKind, retryAfterSeconds = 1) {
    super("Session admission was rejected");
    this.name = "SessionAdmissionRejectedError";
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type SessionVerificationResult =
  | {
      readonly kind: "authenticated";
      readonly identity: SessionIdentity;
      readonly sessionHash: string;
      readonly csrfToken: string;
      readonly expiresAt: number;
    }
  | { readonly kind: "invalid" }
  | { readonly kind: "integrity_error" }
  | { readonly kind: "unavailable" };

export interface SessionServiceOptions {
  readonly sessionTtlSeconds: number;
  readonly maxActiveSessionsPerToken?: number;
  readonly maxNewSessionsPerTokenWindow?: number;
  readonly sessionCreateWindowSeconds?: number;
  readonly now?: () => number;
  readonly randomBytes?: RandomBytes;
  readonly tokenHasher?: (tokenId: string, secret: string) => Promise<string>;
}

export interface AuthRateDecision {
  readonly kind: "allowed";
}

export interface AuthRateLimited {
  readonly kind: "limited";
  readonly retryAfterSeconds: number;
}

export interface AuthRateUnavailable {
  readonly kind: "unavailable";
}

export type AuthFailureDecision = AuthRateDecision | AuthRateLimited | AuthRateUnavailable;

export interface AuthFailureRecordInput {
  readonly scope: string;
  readonly bucket: string;
  readonly now: number;
  readonly windowMs: number;
  readonly limit: number;
  readonly maxBuckets: number;
}

export interface AuthFailureStore {
  recordFailure(input: AuthFailureRecordInput): Promise<AuthFailureDecision>;
}

export interface AuthFailureLimiterOptions {
  readonly now?: () => number;
}

export interface SessionCookieInput {
  readonly environment: SessionEnvironment;
  readonly value: string;
  readonly maxAgeSeconds: number;
}

export type SessionCookieReadResult =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly value: string }
  | { readonly kind: "invalid" };

function secureRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function isSafeTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code <= 31 || code === 127)) {
      return true;
    }
  }
  return false;
}

function isLowerHex64(value: string): boolean {
  return LOWER_HEX_64_PATTERN.test(value);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(value)));
  let output = "";
  for (const byte of digest) {
    output += byte.toString(16).padStart(2, "0");
  }
  return output;
}

function digestFromHex(value: string): Uint8Array | null {
  if (!isLowerHex64(value)) {
    return null;
  }
  return Uint8Array.from(value.match(/.{2}/gu)?.map((pair) => Number.parseInt(pair, 16)) ?? []);
}

function isCanonicalSessionValue(value: string): boolean {
  const bytes = decodeBase64Url(value);
  return bytes !== null && bytes.byteLength === SESSION_BYTES && base64UrlEncode(bytes) === value;
}

function isTokenRole(value: string): value is TokenRole {
  return value === "admin" || value === "service";
}

function readTimestamp(now: () => number): number | null {
  const value = now();
  return isSafeTimestamp(value) ? value : null;
}

function invalidCredentialShape(tokenId: string, secret: string): boolean {
  return !TOKEN_ID_PATTERN.test(tokenId) || !TOKEN_SECRET_PATTERN.test(secret);
}

function validateTtlSeconds(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > SESSION_MAX_TTL_SECONDS) {
    throw new Error("Session TTL must be a positive integer no greater than 28800 seconds");
  }
  return value;
}

function validatePositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

export async function createSessionValue(
  randomBytes: RandomBytes = secureRandomBytes,
): Promise<string> {
  const bytes = randomBytes(SESSION_BYTES);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== SESSION_BYTES) {
    throw new Error("Session random source returned an invalid length");
  }
  return base64UrlEncode(bytes);
}

export async function hashSessionValue(sessionValue: string): Promise<string> {
  return sha256Hex(`${SESSION_CONTEXT}\0${sessionValue}`);
}

export async function deriveCsrfToken(sessionValue: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", textEncoder.encode(`${CSRF_CONTEXT}\0${sessionValue}`)),
  );
  return base64UrlEncode(digest);
}

export async function hashCsrfToken(csrfToken: string): Promise<string> {
  return sha256Hex(csrfToken);
}

export function constantTimeStringEqual(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return constantTimeDigestEqual(textEncoder.encode(left), textEncoder.encode(right));
}

export function sessionCookieName(environment: SessionEnvironment): string {
  return environment === "local" ? "maven_session_dev" : "__Host-maven_session";
}

export function serializeSessionCookie(input: SessionCookieInput): string {
  if (
    !Number.isSafeInteger(input.maxAgeSeconds) ||
    input.maxAgeSeconds < 0 ||
    hasControlCharacter(input.value) ||
    input.value.includes(";") ||
    input.value.includes("=")
  ) {
    throw new Error("Invalid session cookie input");
  }
  const name = sessionCookieName(input.environment);
  const secure = input.environment === "local" ? "" : "; Secure";
  return `${name}=${input.value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${input.maxAgeSeconds}${secure}`;
}

export function readSessionCookie(
  cookieHeader: string | null,
  environment: SessionEnvironment,
): SessionCookieReadResult {
  if (cookieHeader === null) {
    return { kind: "absent" };
  }
  if (cookieHeader.length > 4_096) {
    return { kind: "invalid" };
  }

  const target = sessionCookieName(environment);
  const matches: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const item = part.trim();
    const separator = item.indexOf("=");
    if (separator < 1) {
      continue;
    }
    if (item.slice(0, separator) === target) {
      matches.push(item.slice(separator + 1));
    }
  }
  if (matches.length === 0) {
    return { kind: "absent" };
  }
  if (matches.length !== 1) {
    return { kind: "invalid" };
  }
  const value = matches[0];
  return value !== undefined && isCanonicalSessionValue(value)
    ? { kind: "present", value }
    : { kind: "invalid" };
}

export class SessionService {
  readonly #repository: SessionRepository;
  readonly #sessionTtlSeconds: number;
  readonly #maxActiveSessionsPerToken: number;
  readonly #maxNewSessionsPerTokenWindow: number;
  readonly #sessionCreateWindowSeconds: number;
  readonly #now: () => number;
  readonly #randomBytes: RandomBytes;
  readonly #tokenHasher: (tokenId: string, secret: string) => Promise<string>;

  constructor(repository: SessionRepository, options: SessionServiceOptions) {
    this.#repository = repository;
    this.#sessionTtlSeconds = validateTtlSeconds(options.sessionTtlSeconds);
    this.#maxActiveSessionsPerToken = validatePositiveInteger(
      options.maxActiveSessionsPerToken ?? 5,
      "Active session limit",
    );
    this.#maxNewSessionsPerTokenWindow = validatePositiveInteger(
      options.maxNewSessionsPerTokenWindow ?? 10,
      "Session-create limit",
    );
    this.#sessionCreateWindowSeconds = validatePositiveInteger(
      options.sessionCreateWindowSeconds ?? 600,
      "Session-create window",
    );
    this.#now = options.now ?? Date.now;
    this.#randomBytes = options.randomBytes ?? secureRandomBytes;
    this.#tokenHasher = options.tokenHasher ?? tokenSecretHash;
  }

  async authenticateToken(tokenId: string, secret: string): Promise<TokenAuthenticationResult> {
    if (invalidCredentialShape(tokenId, secret)) {
      return { kind: "invalid" };
    }

    try {
      const now = readTimestamp(this.#now);
      if (now === null) {
        return { kind: "integrity_error" };
      }
      const token = await this.#repository.findTokenById(tokenId);
      const expectedHash = await this.#tokenHasher(tokenId, secret);
      const suppliedDigest = digestFromHex(expectedHash);
      const storedDigestValid = token !== null && isLowerHex64(token.secretHash);
      const storedDigest = storedDigestValid ? digestFromHex(token.secretHash) : null;
      if (suppliedDigest === null) {
        return { kind: "integrity_error" };
      }
      const digestMatches = constantTimeDigestEqual(
        storedDigest ?? UNKNOWN_TOKEN_DUMMY_DIGEST,
        suppliedDigest,
      );

      if (token === null || token.id !== tokenId || !digestMatches) {
        return { kind: "invalid" };
      }
      if (
        !isLowerHex64(token.secretHash) ||
        !isSafeTimestamp(token.expiresAt) ||
        (token.revokedAt !== null && !isSafeTimestamp(token.revokedAt)) ||
        !isTokenRole(token.role)
      ) {
        return { kind: "integrity_error" };
      }
      if (token.revokedAt !== null || token.expiresAt <= now) {
        return { kind: "invalid" };
      }
      return {
        kind: "authenticated",
        identity: { tokenId, role: token.role },
        expiresAt: token.expiresAt,
      };
    } catch {
      return { kind: "unavailable" };
    }
  }

  async login(tokenId: string, secret: string): Promise<SessionLoginResult> {
    const authentication = await this.authenticateToken(tokenId, secret);
    if (authentication.kind !== "authenticated") {
      return authentication;
    }

    const now = readTimestamp(this.#now);
    if (now === null) {
      return { kind: "integrity_error" };
    }
    const configuredExpiry = now + this.#sessionTtlSeconds * 1_000;
    const expiresAt = Math.min(configuredExpiry, authentication.expiresAt);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
      return { kind: "invalid" };
    }

    try {
      const sessionValue = await createSessionValue(this.#randomBytes);
      const csrfToken = await deriveCsrfToken(sessionValue);
      await this.#repository.insertSession(
        {
          sessionHash: await hashSessionValue(sessionValue),
          tokenId,
          csrfHash: await hashCsrfToken(csrfToken),
          createdAt: now,
          expiresAt,
        },
        {
          now,
          windowMs: this.#sessionCreateWindowSeconds * 1_000,
          maxActiveSessions: this.#maxActiveSessionsPerToken,
          maxNewSessions: this.#maxNewSessionsPerTokenWindow,
        },
      );
      return {
        kind: "authenticated",
        identity: authentication.identity,
        sessionValue,
        csrfToken,
        createdAt: now,
        expiresAt,
      };
    } catch (error) {
      if (error instanceof SessionAdmissionRejectedError) {
        return error.kind === "active_limit"
          ? { kind: "active_limit" }
          : { kind: "rate_limited", retryAfterSeconds: error.retryAfterSeconds };
      }
      return { kind: "unavailable" };
    }
  }

  async verify(sessionValue: string): Promise<SessionVerificationResult> {
    if (!isCanonicalSessionValue(sessionValue)) {
      return { kind: "invalid" };
    }

    try {
      const now = readTimestamp(this.#now);
      if (now === null) {
        return { kind: "integrity_error" };
      }
      const sessionHash = await hashSessionValue(sessionValue);
      const session = await this.#repository.findSessionByHash(sessionHash);
      if (session === null) {
        return { kind: "invalid" };
      }
      if (
        session.sessionHash !== sessionHash ||
        !isSafeTimestamp(session.createdAt) ||
        !isSafeTimestamp(session.expiresAt) ||
        !isSafeTimestamp(session.tokenExpiresAt) ||
        (session.tokenRevokedAt !== null && !isSafeTimestamp(session.tokenRevokedAt)) ||
        !isLowerHex64(session.csrfHash) ||
        !isTokenRole(session.tokenRole)
      ) {
        return { kind: "integrity_error" };
      }
      if (
        session.expiresAt <= now ||
        session.tokenExpiresAt <= now ||
        session.tokenRevokedAt !== null
      ) {
        return { kind: "invalid" };
      }

      const csrfToken = await deriveCsrfToken(sessionValue);
      const expectedCsrfHash = digestFromHex(await hashCsrfToken(csrfToken));
      const storedCsrfHash = digestFromHex(session.csrfHash);
      if (
        expectedCsrfHash === null ||
        storedCsrfHash === null ||
        !constantTimeDigestEqual(expectedCsrfHash, storedCsrfHash)
      ) {
        return { kind: "integrity_error" };
      }

      return {
        kind: "authenticated",
        identity: { tokenId: session.tokenId, role: session.tokenRole },
        sessionHash,
        csrfToken,
        expiresAt: session.expiresAt,
      };
    } catch {
      return { kind: "unavailable" };
    }
  }

  async logout(sessionHash: string): Promise<"deleted" | "unavailable"> {
    if (!isLowerHex64(sessionHash)) {
      return "unavailable";
    }
    try {
      await this.#repository.deleteSessionByHash(sessionHash);
      return "deleted";
    } catch {
      return "unavailable";
    }
  }
}

export class AuthFailureLimiter {
  readonly #store: AuthFailureStore;
  readonly #now: () => number;

  constructor(store: AuthFailureStore, options: AuthFailureLimiterOptions = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
  }

  async recordFailure(source: string): Promise<AuthFailureDecision> {
    const now = readTimestamp(this.#now);
    if (
      now === null ||
      source.length === 0 ||
      source.length > 128 ||
      source.trim() !== source ||
      hasControlCharacter(source)
    ) {
      return { kind: "unavailable" };
    }

    try {
      const bucket = await sha256Hex(`${AUTH_RATE_CONTEXT}\0${source}`);
      const decision = await this.#store.recordFailure({
        scope: "auth-failure",
        bucket,
        now,
        windowMs: AUTH_FAILURE_WINDOW_MS,
        limit: AUTH_FAILURE_LIMIT,
        maxBuckets: MAX_AUTH_FAILURE_BUCKETS,
      });
      return decision;
    } catch {
      return { kind: "unavailable" };
    }
  }
}
