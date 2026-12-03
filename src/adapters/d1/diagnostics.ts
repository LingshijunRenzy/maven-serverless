import { checkMavenVersionPolicy } from "../../domain/maven-path";
import type {
  AuthorizedUpload,
  StoredObject,
  UploadAdmission,
  WriteConditions,
} from "../../domain/publication";
import type { CanonicalPath } from "../../domain/types";
import { CatalogError, isCatalogError } from "./errors";
import { TRANSACTION_NOW_MS_SQL } from "./guards";
import { OUTSTANDING_UPLOAD_STATE_SQL, validUploadBacklogLimit } from "./upload-admission";
import { storableClassification } from "./validators";
import type { ParsedIfMatch } from "./write-conditions";

export interface RepositoryAccessRow {
  readonly status: string;
  readonly revision: number;
}

interface TokenAccessRow {
  readonly role: string;
  readonly expires_at: number;
  readonly revoked_at: number | null;
}

export interface OperationDiagnosticRow {
  readonly id: string;
  readonly repository_id: string;
  readonly path: string;
  readonly actor_token_id: string;
  readonly repository_revision: number;
  readonly state: string;
  readonly expires_at: number;
  readonly source_lease_until: number;
  readonly source_lease_closed_at: number | null;
  readonly source_lease_handoff_until: number | null;
  readonly stored_sha256: string | null;
}

interface CurrentPointerRow {
  readonly upload_id: string;
  readonly sha256: string;
  readonly revision: number;
}

export class D1CatalogDiagnostics {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async operationForPublish(id: string): Promise<OperationDiagnosticRow | null> {
    return this.#db
      .prepare(`
        SELECT id, repository_id, path, actor_token_id, repository_revision,
          state, expires_at, source_lease_until, source_lease_closed_at,
          source_lease_handoff_until, stored_sha256
        FROM upload_operations
        WHERE id = ?
      `)
      .bind(id)
      .first<OperationDiagnosticRow>();
  }

  async diagnoseReserve(
    error: unknown,
    input: AuthorizedUpload,
    now: number,
    admission?: UploadAdmission,
  ): Promise<CatalogError> {
    if (isCatalogError(error)) {
      return error;
    }
    try {
      const repository = await this.#repository(input.repository.id);
      if (
        repository === null ||
        repository.status !== "active" ||
        repository.revision !== input.repository.revision
      ) {
        return new CatalogError(
          repository !== null && repository.revision !== input.repository.revision
            ? "REPOSITORY_REVISION_MISMATCH"
            : "REPOSITORY_UNAVAILABLE",
        );
      }
      const token = await this.#token(input.actorTokenId);
      if (token === null || token.revoked_at !== null || token.expires_at <= now) {
        return new CatalogError("TOKEN_INVALID");
      }
      if (
        token.role !== "admin" &&
        !(await this.#grantExists(input.actorTokenId, input.repository.id, input.path, "deploy"))
      ) {
        return new CatalogError("GRANT_MISSING");
      }
      if (
        admission !== undefined &&
        validUploadBacklogLimit(admission.gcBacklogLimit) &&
        (await this.#outstandingUploadCount()) >= admission.gcBacklogLimit
      ) {
        return new CatalogError("GC_BACKLOG_LIMIT_EXCEEDED");
      }
      return new CatalogError("DATABASE_ERROR");
    } catch {
      return new CatalogError("DATABASE_ERROR");
    }
  }

  async diagnoseOperation(error: unknown, id: string, now: number): Promise<CatalogError> {
    if (isCatalogError(error)) {
      return error;
    }
    try {
      const operation = await this.operationForPublish(id);
      if (operation === null) {
        return new CatalogError("OPERATION_NOT_FOUND");
      }
      if (operation.expires_at <= now) {
        return new CatalogError("OPERATION_EXPIRED");
      }
      return new CatalogError("INVALID_STATE");
    } catch {
      return new CatalogError("DATABASE_ERROR");
    }
  }

  async diagnoseObjectReady(
    error: unknown,
    id: string,
    object: StoredObject,
  ): Promise<CatalogError> {
    if (isCatalogError(error)) {
      return error;
    }
    try {
      const operation = await this.operationForPublish(id);
      if (operation === null) {
        return new CatalogError("OPERATION_NOT_FOUND");
      }
      const transactionNow = await this.#transactionNow();
      if (operation.expires_at <= transactionNow) {
        return new CatalogError("OPERATION_EXPIRED");
      }
      if (operation.state !== "uploading") {
        return new CatalogError("INVALID_STATE");
      }
      if (operation.source_lease_until <= transactionNow) {
        return new CatalogError("INVALID_STATE");
      }
      const reservedKey = await this.#db
        .prepare("SELECT object_key FROM upload_operations WHERE id = ?")
        .bind(id)
        .first<{ object_key: string }>();
      if (reservedKey?.object_key !== object.key) {
        return new CatalogError("OBJECT_KEY_MISMATCH");
      }
      return new CatalogError("DATABASE_ERROR");
    } catch {
      return new CatalogError("DATABASE_ERROR");
    }
  }

  async diagnosePublish(
    error: unknown,
    operation: OperationDiagnosticRow,
    ifMatch: ParsedIfMatch,
    conditions: WriteConditions,
  ): Promise<CatalogError> {
    if (isCatalogError(error)) {
      return error;
    }
    try {
      const currentOperation = await this.operationForPublish(operation.id);
      if (currentOperation === null) {
        return new CatalogError("OPERATION_NOT_FOUND");
      }
      if (currentOperation.state !== "object_ready") {
        return new CatalogError("INVALID_STATE");
      }
      const transactionNow = await this.#transactionNow();
      if (currentOperation.expires_at <= transactionNow) {
        return new CatalogError("OPERATION_EXPIRED");
      }
      if (
        currentOperation.source_lease_until !== 0 ||
        currentOperation.source_lease_closed_at === null ||
        currentOperation.source_lease_handoff_until === null ||
        currentOperation.source_lease_closed_at >= currentOperation.source_lease_handoff_until ||
        currentOperation.source_lease_closed_at >= currentOperation.expires_at
      ) {
        return new CatalogError("INVALID_STATE");
      }
      const repository = await this.#repository(currentOperation.repository_id);
      if (repository === null || repository.status !== "active") {
        return new CatalogError("REPOSITORY_UNAVAILABLE");
      }
      if (repository.revision !== currentOperation.repository_revision) {
        return new CatalogError("REPOSITORY_REVISION_MISMATCH");
      }
      const token = await this.#token(currentOperation.actor_token_id);
      if (token === null || token.revoked_at !== null || token.expires_at <= transactionNow) {
        return new CatalogError("TOKEN_INVALID");
      }
      const path = currentOperation.path as CanonicalPath;
      if (
        token.role !== "admin" &&
        !(await this.#grantExists(
          currentOperation.actor_token_id,
          currentOperation.repository_id,
          path,
          "deploy",
        ))
      ) {
        return new CatalogError("GRANT_MISSING");
      }

      const classification = storableClassification(path);
      const versionDecision = checkMavenVersionPolicy(
        classification,
        (
          await this.#db
            .prepare("SELECT version_policy FROM repositories WHERE id = ?")
            .bind(currentOperation.repository_id)
            .first<{ version_policy: "release" | "snapshot" | "mixed" }>()
        )?.version_policy ?? "mixed",
      );
      if (!versionDecision.allowed) {
        return new CatalogError("VERSION_POLICY_VIOLATION");
      }

      if (await this.#hasPathKindConflict(currentOperation)) {
        return new CatalogError("PATH_KIND_CONFLICT");
      }
      const current = await this.#currentPointer(currentOperation);
      if (conditions.createOnly && current !== null) {
        return new CatalogError("PRECONDITION_FAILED");
      }
      if (ifMatch.kind === "any" && current === null) {
        return new CatalogError("PRECONDITION_FAILED");
      }
      if (ifMatch.kind === "strong" && (current === null || current.sha256 !== ifMatch.tag)) {
        return new CatalogError("PRECONDITION_FAILED");
      }
      const metadataReplace =
        classification.policy.writeMode === "metadata-replace" ||
        classification.policy.writeMode === "metadata-signature-replace";
      if (
        current !== null &&
        current.sha256 !== currentOperation.stored_sha256 &&
        !metadataReplace &&
        !(await this.#repositoryAllowsRedeploy(currentOperation.repository_id))
      ) {
        return new CatalogError("WRITE_CONFLICT");
      }
      return new CatalogError("DATABASE_ERROR");
    } catch (catalogError) {
      return isCatalogError(catalogError) ? catalogError : new CatalogError("DATABASE_ERROR");
    }
  }

  async #transactionNow(): Promise<number> {
    const row = await this.#db
      .prepare(`SELECT ${TRANSACTION_NOW_MS_SQL} AS now_ms`)
      .first<{ now_ms: number }>();
    if (row === null || !Number.isSafeInteger(row.now_ms)) {
      throw new Error("D1 transaction clock is unavailable");
    }
    return row.now_ms;
  }

  async #hasPathKindConflict(operation: OperationDiagnosticRow): Promise<boolean> {
    const directory = await this.#db
      .prepare(`
        SELECT 1 AS conflict
        FROM directories
        WHERE repository_id = ?
          AND (
            path = ?
            OR substr(path, 1, length(?) + 1) = ? || '/'
          )
        LIMIT 1
      `)
      .bind(operation.repository_id, operation.path, operation.path, operation.path)
      .first<{ conflict: number }>();
    if (directory !== null) {
      return true;
    }
    const fileAncestor = await this.#db
      .prepare(`
        SELECT 1 AS conflict
        FROM files
        WHERE repository_id = ?
          AND path <> ?
          AND substr(?, 1, length(path) + 1) = path || '/'
        LIMIT 1
      `)
      .bind(operation.repository_id, operation.path, operation.path)
      .first<{ conflict: number }>();
    return fileAncestor !== null;
  }

  async #currentPointer(operation: OperationDiagnosticRow): Promise<CurrentPointerRow | null> {
    return this.#db
      .prepare(`
        SELECT upload_id, sha256, revision
        FROM files
        WHERE repository_id = ? AND path = ?
      `)
      .bind(operation.repository_id, operation.path)
      .first<CurrentPointerRow>();
  }

  async #repository(id: string): Promise<RepositoryAccessRow | null> {
    return this.#db
      .prepare("SELECT status, revision FROM repositories WHERE id = ?")
      .bind(id)
      .first<RepositoryAccessRow>();
  }

  async #repositoryAllowsRedeploy(id: string): Promise<boolean> {
    const row = await this.#db
      .prepare("SELECT allow_redeploy FROM repositories WHERE id = ?")
      .bind(id)
      .first<{ allow_redeploy: number }>();
    return row?.allow_redeploy === 1;
  }

  async #token(id: string): Promise<TokenAccessRow | null> {
    return this.#db
      .prepare("SELECT role, expires_at, revoked_at FROM tokens WHERE id = ?")
      .bind(id)
      .first<TokenAccessRow>();
  }

  async #outstandingUploadCount(): Promise<number> {
    const row = await this.#db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM upload_operations
        WHERE ${OUTSTANDING_UPLOAD_STATE_SQL}
      `)
      .first<{ count: number }>();
    if (row === null || !Number.isSafeInteger(row.count) || row.count < 0) {
      throw new Error("Outstanding upload count is unavailable");
    }
    return row.count;
  }

  async #grantExists(
    tokenId: string,
    repositoryId: string,
    path: CanonicalPath,
    capability: string,
  ): Promise<boolean> {
    const row = await this.#db
      .prepare(`
        SELECT 1 AS present
        FROM grants
        WHERE token_id = ?
          AND repository_id = ?
          AND capability = ?
          AND (
            prefix = ''
            OR ? = prefix
            OR substr(?, 1, length(prefix) + 1) = prefix || '/'
          )
        LIMIT 1
      `)
      .bind(tokenId, repositoryId, capability, path, path)
      .first<{ present: number }>();
    return row !== null;
  }
}
