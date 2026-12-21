import { z } from "zod";
import { parseDecodedLogicalPath } from "../domain/path";
import {
  REPOSITORY_STATUSES,
  REPOSITORY_VISIBILITIES,
  type RepositoryStatus,
  type RepositoryVisibility,
  VERSION_POLICIES,
  type VersionPolicy,
} from "../domain/types";
import type { Principal } from "./tokens";

export const REPOSITORY_DEFAULT_PAGE_LIMIT = 50;
export const REPOSITORY_MAX_PAGE_LIMIT = 100;

const REPOSITORY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const REPOSITORY_ETAG_PATTERN = /^"repo-r([1-9][0-9]*)"$/u;

export interface RepositoryRecord {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly visibility: RepositoryVisibility;
  readonly versionPolicy: VersionPolicy;
  readonly allowRedeploy: boolean;
  readonly status: RepositoryStatus;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface RepositoryPage {
  readonly items: readonly RepositoryRecord[];
  readonly nextCursor: string | null;
}

export interface ListRepositoriesInput {
  readonly principal: Principal;
  readonly includeInactive: boolean;
  readonly cursor: string | null;
  readonly limit: number;
}

export interface ListUploadRepositoriesInput {
  readonly principal: Principal;
  readonly cursor: string | null;
  readonly limit: number;
}

export interface FindVisibleRepositoryInput {
  readonly principal: Principal;
  readonly id: string;
}

export interface FindVisibleRepositoryBySlugInput {
  readonly principal: Principal;
  readonly slug: string;
}

export interface CreateRepositoryStoreInput {
  readonly repository: RepositoryRecord;
  readonly actorTokenId: string;
  readonly requestId: string;
}

export type RepositoryChanges = Partial<
  Pick<
    RepositoryRecord,
    "displayName" | "visibility" | "versionPolicy" | "allowRedeploy" | "status"
  >
>;

export interface UpdateRepositoryStoreInput {
  readonly id: string;
  readonly expectedRevision: number;
  readonly changes: RepositoryChanges;
  readonly actorTokenId: string;
  readonly requestId: string;
  readonly now: number;
}

export interface RepositoryStore {
  listVisible(input: ListRepositoriesInput): Promise<RepositoryPage>;
  findVisibleById(input: FindVisibleRepositoryInput): Promise<RepositoryRecord | null>;
  findVisibleBySlug(input: FindVisibleRepositoryBySlugInput): Promise<RepositoryRecord | null>;
  create(input: CreateRepositoryStoreInput): Promise<RepositoryRecord>;
  update(input: UpdateRepositoryStoreInput): Promise<RepositoryRecord>;
}

export interface UploadRepositoryStore {
  listUploadable(input: ListUploadRepositoriesInput): Promise<RepositoryPage>;
  canUploadUnder(input: {
    readonly principal: Principal;
    readonly repositoryId: string;
    readonly prefix: string;
  }): Promise<boolean>;
}

export const REPOSITORY_ERROR_CODES = [
  "INVALID_INPUT",
  "INVALID_CURSOR",
  "FORBIDDEN",
  "NOT_FOUND",
  "SLUG_CONFLICT",
  "PRECONDITION_REQUIRED",
  "PRECONDITION_FAILED",
  "DATABASE_ERROR",
] as const;

export type RepositoryErrorCode = (typeof REPOSITORY_ERROR_CODES)[number];

const REPOSITORY_ERROR_MESSAGES = {
  INVALID_INPUT: "Repository input is invalid",
  INVALID_CURSOR: "Repository cursor is invalid",
  FORBIDDEN: "Repository operation requires an administrator",
  NOT_FOUND: "Repository was not found",
  SLUG_CONFLICT: "Repository slug is already in use",
  PRECONDITION_REQUIRED: "If-Match repository revision is required",
  PRECONDITION_FAILED: "Repository revision does not match",
  DATABASE_ERROR: "Repository storage is unavailable",
} as const satisfies Record<RepositoryErrorCode, string>;

export class RepositoryServiceError extends Error {
  readonly code: RepositoryErrorCode;

  constructor(code: RepositoryErrorCode) {
    super(REPOSITORY_ERROR_MESSAGES[code]);
    this.name = "RepositoryServiceError";
    this.code = code;
  }
}

export function isRepositoryServiceError(value: unknown): value is RepositoryServiceError {
  return value instanceof RepositoryServiceError;
}

const slugSchema = z.string().regex(SLUG_PATTERN);
const displayNameSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value, {
    message: "displayName must not have surrounding whitespace",
  })
  .refine(
    (value) =>
      !Array.from(value).some((character) => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127;
      }),
    {
      message: "displayName must not contain control characters",
    },
  );
const requestIdSchema = z.string().min(1).max(200);

const createRepositorySchema = z.strictObject({
  slug: slugSchema,
  displayName: displayNameSchema,
  visibility: z.enum(REPOSITORY_VISIBILITIES).optional(),
  versionPolicy: z.enum(VERSION_POLICIES),
  allowRedeploy: z.boolean(),
});

const updateRepositorySchema = z
  .strictObject({
    displayName: displayNameSchema.optional(),
    visibility: z.enum(REPOSITORY_VISIBILITIES).optional(),
    versionPolicy: z.enum(VERSION_POLICIES).optional(),
    allowRedeploy: z.boolean().optional(),
    status: z.enum(REPOSITORY_STATUSES).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one editable repository field is required",
  });

const listRepositoriesSchema = z.strictObject({
  cursor: z.string().min(1).max(4_096).nullable().optional(),
  limit: z.number().int().min(1).max(REPOSITORY_MAX_PAGE_LIMIT).optional(),
  includeInactive: z.boolean().optional(),
});

export interface RepositoryManagementServiceOptions {
  readonly now?: () => number;
  readonly randomUUID?: () => string;
}

export class RepositoryManagementService {
  readonly #store: RepositoryStore;
  readonly #now: () => number;
  readonly #randomUUID: () => string;

  constructor(store: RepositoryStore, options: RepositoryManagementServiceOptions = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
    this.#randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
  }

  async list(principal: Principal, input: unknown = {}): Promise<RepositoryPage> {
    const parsed = listRepositoriesSchema.safeParse(input);
    if (!parsed.success) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    const includeInactive = parsed.data.includeInactive ?? false;
    if (includeInactive && (principal.kind !== "admin" || principal.role !== "admin")) {
      throw new RepositoryServiceError("FORBIDDEN");
    }

    try {
      return await this.#store.listVisible({
        principal,
        includeInactive,
        cursor: parsed.data.cursor ?? null,
        limit: parsed.data.limit ?? REPOSITORY_DEFAULT_PAGE_LIMIT,
      });
    } catch (error) {
      rethrowStoreError(error);
    }
  }

  async get(principal: Principal, id: string): Promise<RepositoryRecord> {
    if (!REPOSITORY_ID_PATTERN.test(id)) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    try {
      const repository = await this.#store.findVisibleById({ principal, id });
      if (repository === null) {
        throw new RepositoryServiceError("NOT_FOUND");
      }
      return repository;
    } catch (error) {
      rethrowStoreError(error);
    }
  }

  async findVisibleBySlug(principal: Principal, slug: string): Promise<RepositoryRecord | null> {
    if (!slugSchema.safeParse(slug).success) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    try {
      return await this.#store.findVisibleBySlug({ principal, slug });
    } catch (error) {
      rethrowStoreError(error);
    }
  }

  async create(principal: Principal, input: unknown, requestId: string): Promise<RepositoryRecord> {
    const actor = requireAdmin(principal);
    validateRequestId(requestId);
    const parsed = createRepositorySchema.safeParse(input);
    if (!parsed.success) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    const id = this.#randomUUID();
    if (!REPOSITORY_ID_PATTERN.test(id)) {
      throw new RepositoryServiceError("DATABASE_ERROR");
    }
    const now = this.#readClock();
    const repository: RepositoryRecord = {
      id,
      slug: parsed.data.slug,
      displayName: parsed.data.displayName,
      visibility: parsed.data.visibility ?? "private",
      versionPolicy: parsed.data.versionPolicy,
      allowRedeploy: parsed.data.allowRedeploy,
      status: "active",
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };

    try {
      return await this.#store.create({
        repository,
        actorTokenId: actor.tokenId,
        requestId,
      });
    } catch (error) {
      rethrowStoreError(error);
    }
  }

  async patch(
    principal: Principal,
    id: string,
    input: unknown,
    ifMatch: string | null,
    requestId: string,
  ): Promise<RepositoryRecord> {
    const actor = requireAdmin(principal);
    if (!REPOSITORY_ID_PATTERN.test(id)) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    validateRequestId(requestId);
    const expectedRevision = parseRepositoryRevisionEtag(ifMatch);
    const parsed = updateRepositorySchema.safeParse(input);
    if (!parsed.success) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    const now = this.#readClock();

    try {
      const updated = await this.#store.update({
        id,
        expectedRevision,
        changes: toRepositoryChanges(parsed.data),
        actorTokenId: actor.tokenId,
        requestId,
        now,
      });
      if (
        updated.id !== id ||
        updated.revision !== expectedRevision + 1 ||
        updated.updatedAt !== now
      ) {
        throw new RepositoryServiceError("DATABASE_ERROR");
      }
      return updated;
    } catch (error) {
      rethrowStoreError(error);
    }
  }

  #readClock(): number {
    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RepositoryServiceError("DATABASE_ERROR");
    }
    return now;
  }
}

export class UploadRepositoryService {
  readonly #store: UploadRepositoryStore;

  constructor(store: UploadRepositoryStore) {
    this.#store = store;
  }

  async list(principal: Principal): Promise<readonly RepositoryRecord[]> {
    if (principal.kind === "anonymous") {
      throw new RepositoryServiceError("FORBIDDEN");
    }

    try {
      const items: RepositoryRecord[] = [];
      let cursor: string | null = null;
      do {
        const page = await this.#store.listUploadable({
          principal,
          cursor,
          limit: REPOSITORY_MAX_PAGE_LIMIT,
        });
        items.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor !== null);
      return items;
    } catch (error) {
      rethrowStoreError(error);
    }
  }

  async canUploadUnder(
    principal: Principal,
    repositoryId: string,
    prefix: string,
  ): Promise<boolean> {
    if (principal.kind === "anonymous") {
      return false;
    }
    if (!REPOSITORY_ID_PATTERN.test(repositoryId)) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    let canonicalPrefix: string;
    try {
      canonicalPrefix = parseDecodedLogicalPath(prefix, { allowRoot: true });
    } catch {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    if (canonicalPrefix !== prefix) {
      throw new RepositoryServiceError("INVALID_INPUT");
    }
    try {
      return await this.#store.canUploadUnder({
        principal,
        repositoryId,
        prefix: canonicalPrefix,
      });
    } catch (error) {
      rethrowStoreError(error);
    }
  }
}

export function repositoryEtag(repository: number | Pick<RepositoryRecord, "revision">): string {
  const revision = typeof repository === "number" ? repository : repository.revision;
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new RepositoryServiceError("DATABASE_ERROR");
  }
  return `"repo-r${revision}"`;
}

export function parseRepositoryRevisionEtag(value: string | null): number {
  if (value === null) {
    throw new RepositoryServiceError("PRECONDITION_REQUIRED");
  }
  const match = REPOSITORY_ETAG_PATTERN.exec(value);
  const revision = Number(match?.[1]);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new RepositoryServiceError("INVALID_INPUT");
  }
  return revision;
}

interface AdminPrincipal {
  readonly kind: "admin";
  readonly tokenId: string;
  readonly role: "admin";
}

function requireAdmin(principal: Principal): AdminPrincipal {
  if (principal.kind !== "admin" || principal.role !== "admin") {
    throw new RepositoryServiceError("FORBIDDEN");
  }
  return {
    kind: "admin",
    tokenId: principal.tokenId,
    role: "admin",
  };
}

function validateRequestId(requestId: string): void {
  if (!requestIdSchema.safeParse(requestId).success) {
    throw new RepositoryServiceError("INVALID_INPUT");
  }
}

function toRepositoryChanges(input: {
  readonly displayName?: string | undefined;
  readonly visibility?: RepositoryVisibility | undefined;
  readonly versionPolicy?: VersionPolicy | undefined;
  readonly allowRedeploy?: boolean | undefined;
  readonly status?: RepositoryStatus | undefined;
}): RepositoryChanges {
  return {
    ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
    ...(input.visibility === undefined ? {} : { visibility: input.visibility }),
    ...(input.versionPolicy === undefined ? {} : { versionPolicy: input.versionPolicy }),
    ...(input.allowRedeploy === undefined ? {} : { allowRedeploy: input.allowRedeploy }),
    ...(input.status === undefined ? {} : { status: input.status }),
  };
}

function rethrowStoreError(error: unknown): never {
  if (isRepositoryServiceError(error)) {
    throw error;
  }
  throw new RepositoryServiceError("DATABASE_ERROR");
}
