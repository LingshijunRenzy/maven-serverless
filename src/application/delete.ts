import { parseUploadConditions } from "../domain/http-conditions";
import { classifyMavenPath } from "../domain/maven-path";
import { canonicalPathSegments, parseDecodedLogicalPath } from "../domain/path";
import {
  directoryEtag,
  type PublishedFile,
  type RepositorySnapshot,
  type TokenRole,
} from "../domain/publication";
import type { CanonicalPath, Capability } from "../domain/types";

export const DIRECTORY_DELETE_MAX_FILES = 100;

export const DELETE_SERVICE_ERROR_CODES = [
  "INVALID_INPUT",
  "AUTHENTICATION_REQUIRED",
  "FORBIDDEN",
  "NOT_FOUND",
  "PRECONDITION_REQUIRED",
  "PRECONDITION_FAILED",
  "DIRECTORY_TOO_LARGE",
  "TOKEN_INVALID",
  "REPOSITORY_REVISION_MISMATCH",
  "DATABASE_ERROR",
] as const;

export type DeleteServiceErrorCode = (typeof DELETE_SERVICE_ERROR_CODES)[number];

const DELETE_ERROR_MESSAGES = {
  INVALID_INPUT: "Delete request is invalid",
  AUTHENTICATION_REQUIRED: "Valid authentication is required",
  FORBIDDEN: "The token cannot delete this resource",
  NOT_FOUND: "Repository or file was not found",
  PRECONDITION_REQUIRED: "If-Match precondition is required",
  PRECONDITION_FAILED: "The current resource does not match If-Match",
  DIRECTORY_TOO_LARGE: "The directory contains too many files for one recursive delete",
  TOKEN_INVALID: "Actor token is invalid or expired",
  REPOSITORY_REVISION_MISMATCH: "Repository revision changed",
  DATABASE_ERROR: "Delete storage is unavailable",
} as const satisfies Record<DeleteServiceErrorCode, string>;

export class DeleteServiceError extends Error {
  readonly code: DeleteServiceErrorCode;

  constructor(code: DeleteServiceErrorCode) {
    super(DELETE_ERROR_MESSAGES[code]);
    this.name = "DeleteServiceError";
    this.code = code;
  }
}

export function isDeleteServiceError(value: unknown): value is DeleteServiceError {
  return value instanceof DeleteServiceError;
}

export interface DeleteAuthorizationInput {
  readonly actorTokenId: string;
  readonly actorRole: TokenRole;
  readonly repositoryId: string;
  readonly path: CanonicalPath;
  readonly requiredCapabilities: readonly Capability[];
}

export interface DeleteCommitInput {
  readonly actorTokenId: string;
  readonly actorRole: TokenRole;
  readonly repository: RepositorySnapshot;
  readonly expectedFile: PublishedFile;
  readonly ifMatch: string | null;
  readonly requiredCapabilities: readonly Capability[];
  readonly requestId: string;
}

export interface DirectorySnapshot {
  readonly repositoryId: string;
  readonly path: CanonicalPath;
  readonly revision: number;
  readonly createdAt: number;
  readonly fileCount: number;
}

export interface DirectoryDeleteCommitInput {
  readonly actorTokenId: string;
  readonly actorRole: TokenRole;
  readonly repository: RepositorySnapshot;
  readonly expectedDirectory: DirectorySnapshot;
  readonly ifMatch: string | null;
  readonly requiredCapabilities: readonly Capability[];
  readonly requestId: string;
}

export interface DeleteCatalogPort {
  authorize(input: DeleteAuthorizationInput): Promise<RepositorySnapshot>;
  findFile(repositoryId: string, path: CanonicalPath): Promise<PublishedFile | null>;
  findRetiredFile(
    repositoryId: string,
    path: CanonicalPath,
    sha256: string,
  ): Promise<PublishedFile | null>;
  deleteFile(input: DeleteCommitInput): Promise<DeleteResult>;
  findDirectory(repositoryId: string, path: CanonicalPath): Promise<DirectorySnapshot | null>;
  deleteDirectory(input: DirectoryDeleteCommitInput): Promise<DirectoryDeleteResult>;
}

export interface DeleteRequest extends DeleteAuthorizationInput {
  readonly ifMatch: string | null;
  readonly requirePrecondition: boolean;
  readonly requestId: string;
}

export interface DirectoryDeleteRequest extends DeleteAuthorizationInput {
  readonly ifMatch: string | null;
  readonly requirePrecondition: boolean;
  readonly requestId: string;
}

export type DeleteResult =
  | { readonly kind: "deleted"; readonly file: PublishedFile }
  | { readonly kind: "missing" };

export type DirectoryDeleteResult =
  | {
      readonly kind: "deleted";
      readonly directory: DirectorySnapshot;
      readonly deletedFiles: number;
    }
  | { readonly kind: "missing" };

export interface DeleteServiceDependencies {
  readonly catalog: DeleteCatalogPort;
}

function normalizedCapabilities(input: readonly Capability[]): readonly Capability[] {
  const allowed = new Set<Capability>(["read", "delete"]);
  if (
    input.length < 1 ||
    input.length > allowed.size ||
    new Set(input).size !== input.length ||
    input.some((capability) => !allowed.has(capability))
  ) {
    throw new DeleteServiceError("INVALID_INPUT");
  }
  return [...input];
}

function normalizedPath(path: CanonicalPath): CanonicalPath {
  try {
    return parseDecodedLogicalPath(path);
  } catch {
    throw new DeleteServiceError("INVALID_INPUT");
  }
}

const CHECKSUM_SUFFIX_PATTERN = /\.(?:md5|sha1|sha256|sha512)$/u;

function normalizedDirectoryPath(path: CanonicalPath): CanonicalPath {
  const normalized = normalizedPath(path);
  if (normalized.includes("*")) {
    throw new DeleteServiceError("INVALID_INPUT");
  }
  if (classifyMavenPath(normalized).kind === "checksum") {
    throw new DeleteServiceError("INVALID_INPUT");
  }
  const lastSegment = canonicalPathSegments(normalized).at(-1) ?? "";
  if (CHECKSUM_SUFFIX_PATTERN.test(lastSegment)) {
    throw new DeleteServiceError("INVALID_INPUT");
  }
  return normalized;
}

function normalizedIfMatch(ifMatch: string | null): string | null {
  try {
    return parseUploadConditions(
      new Headers(ifMatch === null ? undefined : { "If-Match": ifMatch }),
    ).ifMatch;
  } catch {
    throw new DeleteServiceError("INVALID_INPUT");
  }
}

function quotedSha256(file: PublishedFile): string {
  return `"${file.digests.sha256}"`;
}

function strongSha256(ifMatch: string | null): string | null {
  return ifMatch === null ? null : (/^"([0-9a-f]{64})"$/u.exec(ifMatch)?.[1] ?? null);
}

function rethrowCatalogError(error: unknown): never {
  if (isDeleteServiceError(error)) {
    throw error;
  }
  throw new DeleteServiceError("DATABASE_ERROR");
}

export class DeleteService {
  readonly #catalog: DeleteCatalogPort;

  constructor(dependencies: DeleteServiceDependencies) {
    this.#catalog = dependencies.catalog;
  }

  async delete(input: DeleteRequest): Promise<DeleteResult> {
    if (input.actorRole !== "admin" && input.actorRole !== "service") {
      throw new DeleteServiceError("INVALID_INPUT");
    }
    const path = normalizedPath(input.path);
    const requiredCapabilities = normalizedCapabilities(input.requiredCapabilities);

    let repository: RepositorySnapshot;
    try {
      repository = await this.#catalog.authorize({
        actorTokenId: input.actorTokenId,
        actorRole: input.actorRole,
        repositoryId: input.repositoryId,
        path,
        requiredCapabilities,
      });
    } catch (error) {
      rethrowCatalogError(error);
    }

    if (input.requirePrecondition && input.ifMatch === null) {
      throw new DeleteServiceError("PRECONDITION_REQUIRED");
    }
    const ifMatch = normalizedIfMatch(input.ifMatch);

    let expectedFile: PublishedFile | null;
    try {
      expectedFile = await this.#catalog.findFile(input.repositoryId, path);
    } catch (error) {
      rethrowCatalogError(error);
    }
    if (expectedFile === null) {
      const retiredFile = await this.#findRetiredFile(input.repositoryId, path, ifMatch);
      return retiredFile === null ? { kind: "missing" } : { kind: "deleted", file: retiredFile };
    }
    if (ifMatch !== null && ifMatch !== "*" && ifMatch !== quotedSha256(expectedFile)) {
      throw new DeleteServiceError("PRECONDITION_FAILED");
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await this.#catalog.deleteFile({
          actorTokenId: input.actorTokenId,
          actorRole: input.actorRole,
          repository,
          expectedFile,
          ifMatch,
          requiredCapabilities,
          requestId: input.requestId,
        });
        return result.kind === "deleted" ? result : { kind: "missing" };
      } catch (error) {
        if (isDeleteServiceError(error) && error.code === "PRECONDITION_FAILED") {
          try {
            expectedFile = await this.#catalog.findFile(input.repositoryId, path);
          } catch (catalogError) {
            rethrowCatalogError(catalogError);
          }
          if (expectedFile === null) {
            const retiredFile = await this.#findRetiredFile(input.repositoryId, path, ifMatch);
            if (retiredFile !== null) {
              return { kind: "deleted", file: retiredFile };
            }
            if (ifMatch === null) {
              return { kind: "missing" };
            }
            throw error;
          }
          if (ifMatch === null) {
            continue;
          }
        }
        rethrowCatalogError(error);
      }
    }

    throw new DeleteServiceError("DATABASE_ERROR");
  }

  async deleteDirectory(input: DirectoryDeleteRequest): Promise<DirectoryDeleteResult> {
    if (input.actorRole !== "admin" && input.actorRole !== "service") {
      throw new DeleteServiceError("INVALID_INPUT");
    }
    const path = normalizedDirectoryPath(input.path);
    const requiredCapabilities = normalizedCapabilities(input.requiredCapabilities);

    let repository: RepositorySnapshot;
    try {
      repository = await this.#catalog.authorize({
        actorTokenId: input.actorTokenId,
        actorRole: input.actorRole,
        repositoryId: input.repositoryId,
        path,
        requiredCapabilities,
      });
    } catch (error) {
      rethrowCatalogError(error);
    }

    if (input.requirePrecondition && input.ifMatch === null) {
      throw new DeleteServiceError("PRECONDITION_REQUIRED");
    }
    const ifMatch = normalizedIfMatch(input.ifMatch);

    let expectedDirectory: DirectorySnapshot | null;
    try {
      expectedDirectory = await this.#catalog.findDirectory(input.repositoryId, path);
    } catch (error) {
      rethrowCatalogError(error);
    }
    if (expectedDirectory === null) {
      return { kind: "missing" };
    }
    if (expectedDirectory.fileCount > DIRECTORY_DELETE_MAX_FILES) {
      throw new DeleteServiceError("DIRECTORY_TOO_LARGE");
    }
    if (
      ifMatch !== null &&
      ifMatch !== "*" &&
      ifMatch !== directoryEtag(expectedDirectory.revision, expectedDirectory.createdAt)
    ) {
      throw new DeleteServiceError("PRECONDITION_FAILED");
    }

    try {
      const result = await this.#catalog.deleteDirectory({
        actorTokenId: input.actorTokenId,
        actorRole: input.actorRole,
        repository,
        expectedDirectory,
        ifMatch,
        requiredCapabilities,
        requestId: input.requestId,
      });
      return result.kind === "deleted" ? result : { kind: "missing" };
    } catch (error) {
      rethrowCatalogError(error);
    }
  }

  async #findRetiredFile(
    repositoryId: string,
    path: CanonicalPath,
    ifMatch: string | null,
  ): Promise<PublishedFile | null> {
    const sha256 = strongSha256(ifMatch);
    if (sha256 === null) {
      return null;
    }
    try {
      return await this.#catalog.findRetiredFile(repositoryId, path, sha256);
    } catch (error) {
      rethrowCatalogError(error);
    }
  }
}
