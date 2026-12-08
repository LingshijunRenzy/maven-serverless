import type {
  CanonicalPath,
  Capability,
  RepositoryStatus,
  RepositoryVisibility,
  VersionPolicy,
} from "../domain/types";

export type ApplicationBindings = Cloudflare.Env;

const TOKEN_ID_PATTERN = /^t_[A-Za-z0-9_-]{0,30}$/;
const TOKEN_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const LOWER_HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const UNKNOWN_TOKEN_DUMMY_DIGEST = new Uint8Array(32).fill(0xa5);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export type RandomBytes = (length: number) => Uint8Array;

export function isTokenId(value: string): boolean {
  return TOKEN_ID_PATTERN.test(value);
}

export function isTokenSecret(value: string): boolean {
  return TOKEN_SECRET_PATTERN.test(value);
}

export interface TokenMaterial {
  readonly tokenId: string;
  readonly secret: string;
  readonly secretHash: string;
}

export interface Credential {
  readonly tokenId: string;
  readonly secret: string;
}

export type ParsedAuthorization =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "valid"; readonly credential: Credential };

export type TokenRole = "admin" | "service";

export interface TokenRecord {
  readonly id: string;
  readonly label: string;
  readonly secretHash: string;
  readonly role: string;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

export interface RepositoryAccessRecord {
  readonly id: string;
  readonly slug: string;
  readonly visibility: RepositoryVisibility;
  readonly status: RepositoryStatus;
  readonly versionPolicy: VersionPolicy;
  readonly allowRedeploy: boolean;
  readonly revision: number;
}

export interface AuthorizationRepository {
  findTokenById(id: string): Promise<TokenRecord | null>;
  findRepositoryBySlug(slug: string): Promise<RepositoryAccessRecord | null>;
  hasGrant(
    tokenId: string,
    repositoryId: string,
    path: CanonicalPath,
    capability: Capability,
  ): Promise<boolean>;
}

export interface AuthorizationRequest {
  readonly repositorySlug: string;
  readonly path: CanonicalPath;
  readonly capability: Capability;
}

export type Principal =
  | {
      readonly kind: "anonymous";
      readonly tokenId: null;
      readonly role: null;
    }
  | {
      readonly kind: "admin" | "service";
      readonly tokenId: string;
      readonly role: TokenRole;
    };

export interface AuthorizedIdentity {
  readonly principal: Principal;
  readonly repository: RepositoryAccessRecord;
}

export type AuthorizationDecision =
  | { readonly kind: "authorized"; readonly identity: AuthorizedIdentity }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "not_found" }
  | { readonly kind: "integrity_error" }
  | { readonly kind: "unavailable" };

export interface AuthorizationServiceOptions {
  readonly now?: () => number;
  readonly tokenHasher?: (tokenId: string, secret: string) => Promise<string>;
}

export class AuthorizationRepositoryError extends Error {
  constructor() {
    super("Authorization repository is unavailable");
    this.name = "AuthorizationRepositoryError";
  }
}

function secureRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function assertByteLength(bytes: Uint8Array, expected: number): void {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== expected) {
    throw new Error("Random byte source returned an invalid length");
  }
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeBase64Url(input: string): Uint8Array | null {
  if (input.length === 0 || !BASE64URL_PATTERN.test(input)) {
    return null;
  }
  const standard = input.replaceAll("-", "+").replaceAll("_", "/");
  const padded = `${standard}${"=".repeat((4 - (standard.length % 4)) % 4)}`;
  try {
    const decoded = atob(padded);
    const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
    return base64UrlEncode(bytes) === input ? bytes : null;
  } catch {
    return null;
  }
}

async function digestUtf8(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(value)));
}

function toLowerHex(bytes: Uint8Array): string {
  let output = "";
  for (const byte of bytes) {
    output += byte.toString(16).padStart(2, "0");
  }
  return output;
}

export function constantTimeDigestEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }

  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (
      first: ArrayBuffer | ArrayBufferView,
      second: ArrayBuffer | ArrayBufferView,
    ) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual.call(crypto.subtle, left, right);
  }

  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

export async function tokenSecretHash(tokenId: string, secret: string): Promise<string> {
  return toLowerHex(await digestUtf8(`${tokenId}\0${secret}`));
}

export async function createTokenMaterial(
  options: { readonly randomBytes?: RandomBytes; readonly tokenId?: string } = {},
): Promise<TokenMaterial> {
  const randomBytes = options.randomBytes ?? secureRandomBytes;
  let tokenId = options.tokenId;
  if (tokenId === undefined) {
    const tokenIdBytes = randomBytes(12);
    assertByteLength(tokenIdBytes, 12);
    tokenId = `t_${base64UrlEncode(tokenIdBytes)}`;
  } else if (!isTokenId(tokenId)) {
    throw new Error("Token ID is invalid");
  }
  const secretBytes = randomBytes(32);
  assertByteLength(secretBytes, 32);

  const secret = base64UrlEncode(secretBytes);
  return {
    tokenId,
    secret,
    secretHash: await tokenSecretHash(tokenId, secret),
  };
}

function validCredential(tokenId: string, secret: string): Credential | null {
  if (!isTokenId(tokenId) || !isTokenSecret(secret)) {
    return null;
  }
  return { tokenId, secret };
}

function decodeBasic(value: string): Credential | null {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return null;
  }

  try {
    const binary = atob(value);
    if (btoa(binary) !== value) {
      return null;
    }
    const decoded = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const logical = textDecoder.decode(decoded);
    const separator = logical.indexOf(":");
    if (separator < 1) {
      return null;
    }
    return validCredential(logical.slice(0, separator), logical.slice(separator + 1));
  } catch {
    return null;
  }
}

function decodeBearer(value: string): Credential | null {
  const separator = value.indexOf(".");
  if (separator < 1 || value.indexOf(".", separator + 1) !== -1) {
    return null;
  }
  return validCredential(value.slice(0, separator), value.slice(separator + 1));
}

export function parseAuthorization(value: string | null): ParsedAuthorization {
  if (value === null) {
    return { kind: "none" };
  }
  if (
    value.length === 0 ||
    value.length > 512 ||
    Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127 || character === ",";
    }) ||
    value.includes("\u2028") ||
    value.includes("\u2029")
  ) {
    return { kind: "invalid" };
  }

  const match = /^([A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*) ([\x21-\x7e]+)$/.exec(value);
  const scheme = match?.[1];
  const encoded = match?.[2];
  if (scheme === undefined || encoded === undefined) {
    return { kind: "invalid" };
  }

  const credential =
    scheme.toLowerCase() === "basic"
      ? decodeBasic(encoded)
      : scheme.toLowerCase() === "bearer"
        ? decodeBearer(encoded)
        : null;
  return credential === null ? { kind: "invalid" } : { kind: "valid", credential };
}

export class AuthorizationService {
  readonly #repository: AuthorizationRepository;
  readonly #now: () => number;
  readonly #tokenHasher: (tokenId: string, secret: string) => Promise<string>;

  constructor(repository: AuthorizationRepository, options: AuthorizationServiceOptions = {}) {
    this.#repository = repository;
    this.#now = options.now ?? Date.now;
    this.#tokenHasher = options.tokenHasher ?? tokenSecretHash;
  }

  async authorize(
    credential: Credential | null,
    request: AuthorizationRequest,
  ): Promise<AuthorizationDecision> {
    try {
      const now = this.#now();
      if (!Number.isSafeInteger(now) || now < 0) {
        return { kind: "integrity_error" };
      }

      let principal: Principal;
      if (credential === null) {
        principal = { kind: "anonymous", tokenId: null, role: null };
      } else {
        const token = await this.#repository.findTokenById(credential.tokenId);
        const expectedHash = await this.#tokenHasher(credential.tokenId, credential.secret);
        const suppliedHash = Uint8Array.from(
          expectedHash.match(/.{2}/g)?.map((pair) => Number.parseInt(pair, 16)) ?? [],
        );
        const storedHashIsValid = token !== null && LOWER_HEX_SHA256_PATTERN.test(token.secretHash);
        const storedHash = storedHashIsValid
          ? Uint8Array.from(
              token.secretHash.match(/.{2}/g)?.map((pair) => Number.parseInt(pair, 16)) ?? [],
            )
          : UNKNOWN_TOKEN_DUMMY_DIGEST;
        const digestMatches = constantTimeDigestEqual(storedHash, suppliedHash);

        if (token === null || token.id !== credential.tokenId) {
          return { kind: "unauthenticated" };
        }
        if (
          !storedHashIsValid ||
          !Number.isSafeInteger(token.expiresAt) ||
          token.expiresAt < 0 ||
          (token.revokedAt !== null &&
            (!Number.isSafeInteger(token.revokedAt) || token.revokedAt < 0))
        ) {
          return { kind: "integrity_error" };
        }

        if (!digestMatches) {
          return { kind: "unauthenticated" };
        }
        if (token.revokedAt !== null || token.expiresAt <= now) {
          return { kind: "unauthenticated" };
        }
        if (token.role !== "admin" && token.role !== "service") {
          return { kind: "integrity_error" };
        }
        principal = {
          kind: token.role,
          tokenId: token.id,
          role: token.role,
        };
      }

      return this.#authorizePrincipal(principal, request);
    } catch {
      return { kind: "unavailable" };
    }
  }

  async authorizePrincipal(
    principal: Principal,
    request: AuthorizationRequest,
  ): Promise<AuthorizationDecision> {
    try {
      const now = this.#now();
      if (!Number.isSafeInteger(now) || now < 0) {
        return { kind: "integrity_error" };
      }

      if (principal.kind !== "anonymous") {
        if (!isTokenId(principal.tokenId) || principal.role !== principal.kind) {
          return { kind: "integrity_error" };
        }
        const token = await this.#repository.findTokenById(principal.tokenId);
        if (token === null || token.id !== principal.tokenId) {
          return { kind: "unauthenticated" };
        }
        if (
          !LOWER_HEX_SHA256_PATTERN.test(token.secretHash) ||
          !Number.isSafeInteger(token.expiresAt) ||
          token.expiresAt < 0 ||
          (token.revokedAt !== null &&
            (!Number.isSafeInteger(token.revokedAt) || token.revokedAt < 0)) ||
          (token.role !== "admin" && token.role !== "service")
        ) {
          return { kind: "integrity_error" };
        }
        if (token.revokedAt !== null || token.expiresAt <= now) {
          return { kind: "unauthenticated" };
        }
        if (token.role !== principal.role) {
          return { kind: "integrity_error" };
        }
      } else if (principal.tokenId !== null || principal.role !== null) {
        return { kind: "integrity_error" };
      }

      return this.#authorizePrincipal(principal, request);
    } catch {
      return { kind: "unavailable" };
    }
  }

  async #authorizePrincipal(
    principal: Principal,
    request: AuthorizationRequest,
  ): Promise<AuthorizationDecision> {
    try {
      const repository = await this.#repository.findRepositoryBySlug(request.repositorySlug);
      if (repository === null || repository.status !== "active") {
        return { kind: "not_found" };
      }
      if (repository.visibility !== "public" && repository.visibility !== "private") {
        return { kind: "integrity_error" };
      }

      if (principal.kind === "anonymous") {
        return repository.visibility === "public" && request.capability === "read"
          ? {
              kind: "authorized",
              identity: { principal, repository },
            }
          : { kind: "unauthenticated" };
      }
      if (principal.kind === "admin") {
        return {
          kind: "authorized",
          identity: { principal, repository },
        };
      }

      const granted = await this.#repository.hasGrant(
        principal.tokenId,
        repository.id,
        request.path,
        request.capability,
      );
      return granted
        ? { kind: "authorized", identity: { principal, repository } }
        : { kind: "forbidden" };
    } catch {
      return { kind: "unavailable" };
    }
  }
}
