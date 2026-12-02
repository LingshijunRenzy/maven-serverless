import type { EntryPage, TokenRole } from "../domain/publication";
import type { CanonicalPath, Digests } from "../domain/types";

export const BROWSE_DEFAULT_PAGE_LIMIT = 50;
export const BROWSE_MAX_PAGE_LIMIT = 100;

export const BROWSE_SERVICE_ERROR_CODES = ["INVALID_LIMIT", "INVALID_PATH"] as const;
export type BrowseServiceErrorCode = (typeof BROWSE_SERVICE_ERROR_CODES)[number];

export class BrowseServiceError extends Error {
  readonly code: BrowseServiceErrorCode;

  constructor(code: BrowseServiceErrorCode, message: string) {
    super(message);
    this.name = "BrowseServiceError";
    this.code = code;
  }
}

export interface ListVisibleEntriesInput {
  readonly actorTokenId: string | null;
  readonly actorRole: TokenRole | null;
  readonly repositoryId: string;
  readonly prefix: CanonicalPath;
  readonly cursor: string | null;
  readonly limit?: number;
}

export interface AuthorizedFileLookup {
  readonly actorTokenId: string | null;
  readonly actorRole: TokenRole | null;
  readonly repositoryId: string;
  readonly path: CanonicalPath;
}

export interface VisibleFileInfo {
  readonly kind: "file";
  readonly name: string;
  readonly path: CanonicalPath;
  readonly size: number;
  readonly etag: string;
  readonly digests: Digests;
  readonly contentType: string;
  readonly committedAt: number;
  readonly revision: number;
}

export interface BrowseRepositoryPort {
  listVisibleEntries(input: {
    readonly actorTokenId: string | null;
    readonly actorRole: TokenRole | null;
    readonly repositoryId: string;
    readonly prefix: CanonicalPath;
    readonly cursor: string | null;
    readonly limit: number;
  }): Promise<EntryPage>;
  findVisibleFile(input: AuthorizedFileLookup): Promise<VisibleFileInfo | null>;
}

export interface BrowseServiceDependencies {
  readonly repository: BrowseRepositoryPort;
}

function checkedLimit(limit: number | undefined): number {
  const resolved = limit ?? BROWSE_DEFAULT_PAGE_LIMIT;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > BROWSE_MAX_PAGE_LIMIT) {
    throw new BrowseServiceError(
      "INVALID_LIMIT",
      `Page limit must be between 1 and ${BROWSE_MAX_PAGE_LIMIT}`,
    );
  }
  return resolved;
}

function validateActor(actorTokenId: string | null, actorRole: TokenRole | null): void {
  const valid =
    (actorRole === null && actorTokenId === null) ||
    ((actorRole === "admin" || actorRole === "service") && actorTokenId !== null);
  if (!valid) {
    throw new BrowseServiceError("INVALID_PATH", "Browse identity is invalid");
  }
}

export class BrowseService {
  readonly #repository: BrowseRepositoryPort;

  constructor(dependencies: BrowseServiceDependencies) {
    this.#repository = dependencies.repository;
  }

  async listEntries(input: ListVisibleEntriesInput): Promise<EntryPage> {
    validateActor(input.actorTokenId, input.actorRole);
    const limit = checkedLimit(input.limit);
    return this.#repository.listVisibleEntries({
      actorTokenId: input.actorTokenId,
      actorRole: input.actorRole,
      repositoryId: input.repositoryId,
      prefix: input.prefix,
      cursor: input.cursor,
      limit,
    });
  }

  getFileInfo(input: AuthorizedFileLookup): Promise<VisibleFileInfo | null> {
    validateActor(input.actorTokenId, input.actorRole);
    if (input.path === "") {
      throw new BrowseServiceError("INVALID_PATH", "A file path is required");
    }
    return this.#repository.findVisibleFile(input);
  }
}
