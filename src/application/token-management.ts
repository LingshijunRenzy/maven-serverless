import { parseDecodedLogicalPath, rootCanonicalPath } from "../domain/path";
import type { CanonicalPath, Capability } from "../domain/types";
import { createTokenMaterial, type RandomBytes, type TokenRole } from "./tokens";

const TOKEN_ID_PATTERN = /^t_[A-Za-z0-9_-]{16}$/;
const MAX_TAG_CHARACTERS = 200;
const MAX_GRANT_RULES = 32;
const MAX_EXPIRY_MS = 365 * 24 * 60 * 60 * 1_000;
// D1 uses this exact safe integer as the stored permanent-expiry sentinel; API/domain values use null.
export const PERMANENT_TOKEN_EXPIRY = Number.MAX_SAFE_INTEGER;
const DEFAULT_EXPIRY_DAYS = {
  admin: 365,
  service: 90,
} as const satisfies Record<TokenRole, number>;
const DAY_MS = 24 * 60 * 60 * 1_000;
const EXPIRY_UNIT_MS = {
  hour: 60 * 60 * 1_000,
  day: DAY_MS,
  week: 7 * DAY_MS,
  month: 30 * DAY_MS,
  year: 365 * DAY_MS,
} as const;
const controlCharacterPattern = /\p{Cc}/u;

export const TOKEN_MANAGEMENT_ERROR_CODES = [
  "INVALID_INPUT",
  "INVALID_GRANT_REPOSITORY",
  "TOKEN_ID_TAKEN",
  "TOKEN_NOT_FOUND",
  "LAST_ADMIN",
  "ACTOR_NOT_AUTHORIZED",
  "STORAGE_UNAVAILABLE",
] as const;

export type TokenManagementErrorCode = (typeof TOKEN_MANAGEMENT_ERROR_CODES)[number];

const SAFE_MESSAGES = {
  INVALID_INPUT: "Token input is invalid",
  INVALID_GRANT_REPOSITORY: "A grant repository does not exist",
  TOKEN_ID_TAKEN: "The requested token ID is already in use",
  TOKEN_NOT_FOUND: "Token was not found",
  LAST_ADMIN: "The last current valid administrator cannot be revoked",
  ACTOR_NOT_AUTHORIZED: "An active administrator is required",
  STORAGE_UNAVAILABLE: "Token storage is unavailable",
} as const satisfies Record<TokenManagementErrorCode, string>;

export class TokenManagementError extends Error {
  readonly code: TokenManagementErrorCode;

  constructor(code: TokenManagementErrorCode) {
    super(SAFE_MESSAGES[code]);
    this.name = "TokenManagementError";
    this.code = code;
  }
}

export interface ManagedTokenGrant {
  readonly repositoryId: string;
  readonly prefix: CanonicalPath;
  readonly capability: Capability;
}

export interface StoredManagedToken {
  readonly tokenId: string;
  readonly tag: string;
  readonly role: TokenRole;
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
  readonly createdAt: number;
  readonly grants: readonly ManagedTokenGrant[];
}

export type ManagedTokenStatus = "active" | "revoked" | "expired";

export interface ManagedToken extends StoredManagedToken {
  readonly status: ManagedTokenStatus;
}

export interface TokenWriteInput extends StoredManagedToken {
  readonly secretHash: string;
  readonly actorTokenId: string;
  readonly requestId: string;
}

export interface TokenRevokeInput {
  readonly tokenId: string;
  readonly actorTokenId: string;
  readonly requestId: string;
  readonly revokedAt: number;
}

export interface TokenManagementStore {
  listTokens(): Promise<readonly StoredManagedToken[]>;
  createToken(input: TokenWriteInput): Promise<void>;
  revokeToken(input: TokenRevokeInput): Promise<void>;
}

export interface TokenManagementServiceOptions {
  readonly now?: () => number;
  readonly randomBytes?: RandomBytes;
}

export interface IssuedToken {
  readonly token: ManagedToken;
  readonly secret: string;
}

interface NormalizedIssueInput {
  readonly tokenId: string | null;
  readonly tag: string;
  readonly role: TokenRole;
  readonly expiresInMs: number | null;
  readonly grants: readonly ManagedTokenGrant[];
}

function invalidInput(): never {
  throw new TokenManagementError("INVALID_INPUT");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function validTokenId(value: unknown): value is string {
  return typeof value === "string" && TOKEN_ID_PATTERN.test(value);
}

function validRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 200 &&
    !controlCharacterPattern.test(value)
  );
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      if (index + 1 >= value.length) {
        return true;
      }
      const following = value.charCodeAt(index + 1);
      if (following < 0xdc00 || following > 0xdfff) {
        return true;
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function validTag(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    !hasUnpairedSurrogate(value) &&
    !controlCharacterPattern.test(value) &&
    Array.from(value).length <= MAX_TAG_CHARACTERS
  );
}

function validRepositoryId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 16 &&
    value.length <= 128 &&
    value.trim() === value &&
    !hasUnpairedSurrogate(value) &&
    !controlCharacterPattern.test(value)
  );
}

function isCapability(value: unknown): value is Capability {
  return value === "read" || value === "deploy" || value === "delete";
}

function parseGrant(value: unknown): ManagedTokenGrant {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["repositoryId", "prefix", "capability"]) ||
    !validRepositoryId(value.repositoryId) ||
    typeof value.prefix !== "string" ||
    !isCapability(value.capability)
  ) {
    return invalidInput();
  }

  let prefix: CanonicalPath;
  try {
    prefix = value.prefix === "" ? rootCanonicalPath() : parseDecodedLogicalPath(value.prefix);
  } catch {
    return invalidInput();
  }

  return {
    repositoryId: value.repositoryId,
    prefix,
    capability: value.capability,
  };
}

function normalizeIssueInput(value: unknown): NormalizedIssueInput {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["tokenId", "tag", "role", "expiresIn", "expiresUnit", "grants"]) ||
    !validTag(value.tag) ||
    (value.role !== "admin" && value.role !== "service")
  ) {
    return invalidInput();
  }

  const hasCustomTokenId = Object.hasOwn(value, "tokenId");
  if (hasCustomTokenId && !validTokenId(value.tokenId)) {
    return invalidInput();
  }
  const tokenId = hasCustomTokenId ? (value.tokenId as string) : null;

  let expiresInMs: number | null;
  if (value.expiresIn === undefined && value.expiresUnit === undefined) {
    expiresInMs = DEFAULT_EXPIRY_DAYS[value.role] * DAY_MS;
  } else {
    if (
      typeof value.expiresIn !== "number" ||
      !Number.isSafeInteger(value.expiresIn) ||
      value.expiresIn < 0 ||
      typeof value.expiresUnit !== "string" ||
      !Object.hasOwn(EXPIRY_UNIT_MS, value.expiresUnit)
    ) {
      return invalidInput();
    }
    if (value.expiresIn === 0) {
      expiresInMs = null;
    } else {
      expiresInMs =
        value.expiresIn * EXPIRY_UNIT_MS[value.expiresUnit as keyof typeof EXPIRY_UNIT_MS];
      if (!Number.isSafeInteger(expiresInMs) || expiresInMs > MAX_EXPIRY_MS) {
        return invalidInput();
      }
    }
  }

  const rawGrants = value.grants ?? [];
  if (!Array.isArray(rawGrants) || rawGrants.length > MAX_GRANT_RULES) {
    return invalidInput();
  }
  if (value.role === "admin" && rawGrants.length !== 0) {
    return invalidInput();
  }

  const grants: ManagedTokenGrant[] = [];
  const seen = new Set<string>();
  for (const rawGrant of rawGrants) {
    const grant = parseGrant(rawGrant);
    const key = `${grant.repositoryId}\0${grant.prefix}\0${grant.capability}`;
    if (seen.has(key)) {
      return invalidInput();
    }
    seen.add(key);
    grants.push(grant);
  }
  grants.sort((left, right) => {
    const repositoryOrder =
      left.repositoryId < right.repositoryId ? -1 : left.repositoryId > right.repositoryId ? 1 : 0;
    if (repositoryOrder !== 0) {
      return repositoryOrder;
    }
    const prefixOrder = left.prefix < right.prefix ? -1 : left.prefix > right.prefix ? 1 : 0;
    if (prefixOrder !== 0) {
      return prefixOrder;
    }
    return left.capability < right.capability ? -1 : left.capability > right.capability ? 1 : 0;
  });

  return {
    tokenId,
    tag: value.tag,
    role: value.role,
    expiresInMs,
    grants,
  };
}

function cloneGrant(grant: ManagedTokenGrant): ManagedTokenGrant {
  return {
    repositoryId: grant.repositoryId,
    prefix: grant.prefix,
    capability: grant.capability,
  };
}

function publicToken(token: StoredManagedToken, now: number): ManagedToken {
  const status: ManagedTokenStatus =
    token.revokedAt !== null
      ? "revoked"
      : token.expiresAt !== null && token.expiresAt <= now
        ? "expired"
        : "active";
  return {
    tokenId: token.tokenId,
    tag: token.tag,
    role: token.role,
    expiresAt: token.expiresAt,
    revokedAt: token.revokedAt,
    createdAt: token.createdAt,
    status,
    grants: token.grants.map(cloneGrant),
  };
}

function readNow(now: () => number): number {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TokenManagementError("STORAGE_UNAVAILABLE");
  }
  return value;
}

export class TokenManagementService {
  readonly #store: TokenManagementStore;
  readonly #now: () => number;
  readonly #randomBytes: RandomBytes | undefined;

  constructor(store: TokenManagementStore, options: TokenManagementServiceOptions = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
    this.#randomBytes = options.randomBytes;
  }

  async list(): Promise<{ readonly items: readonly ManagedToken[] }> {
    const now = readNow(this.#now);
    try {
      const tokens = await this.#store.listTokens();
      return { items: tokens.map((token) => publicToken(token, now)) };
    } catch (error) {
      if (error instanceof TokenManagementError) {
        throw error;
      }
      throw new TokenManagementError("STORAGE_UNAVAILABLE");
    }
  }

  async issue(input: unknown, actorTokenId: string, requestId: string): Promise<IssuedToken> {
    if (!validTokenId(actorTokenId) || !validRequestId(requestId)) {
      return invalidInput();
    }
    const normalized = normalizeIssueInput(input);
    const now = readNow(this.#now);
    const expiresAt = normalized.expiresInMs === null ? null : now + normalized.expiresInMs;
    if (expiresAt !== null && !Number.isSafeInteger(expiresAt)) {
      throw new TokenManagementError("STORAGE_UNAVAILABLE");
    }

    let material: Awaited<ReturnType<typeof createTokenMaterial>>;
    try {
      material = await createTokenMaterial({
        ...(this.#randomBytes === undefined ? {} : { randomBytes: this.#randomBytes }),
        ...(normalized.tokenId === null ? {} : { tokenId: normalized.tokenId }),
      });
    } catch {
      throw new TokenManagementError("STORAGE_UNAVAILABLE");
    }
    const stored: StoredManagedToken = {
      tokenId: material.tokenId,
      tag: normalized.tag,
      role: normalized.role,
      expiresAt,
      revokedAt: null,
      createdAt: now,
      grants: normalized.grants,
    };

    try {
      await this.#store.createToken({
        ...stored,
        secretHash: material.secretHash,
        actorTokenId,
        requestId,
      });
    } catch (error) {
      if (error instanceof TokenManagementError) {
        throw error;
      }
      throw new TokenManagementError("STORAGE_UNAVAILABLE");
    }

    return {
      token: publicToken(stored, now),
      secret: material.secret,
    };
  }

  async revoke(tokenId: string, actorTokenId: string, requestId: string): Promise<void> {
    if (!validTokenId(tokenId) || !validTokenId(actorTokenId) || !validRequestId(requestId)) {
      return invalidInput();
    }
    const revokedAt = readNow(this.#now);
    try {
      await this.#store.revokeToken({
        tokenId,
        actorTokenId,
        requestId,
        revokedAt,
      });
    } catch (error) {
      if (error instanceof TokenManagementError) {
        throw error;
      }
      throw new TokenManagementError("STORAGE_UNAVAILABLE");
    }
  }
}
