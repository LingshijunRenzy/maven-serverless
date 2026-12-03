import type {
  AuthorizedUpload,
  PublishedFile,
  StoredObject,
  UploadAdmission,
  UploadOperation,
} from "../../domain/publication";
import type { CanonicalPath } from "../../domain/types";
import { OPERATION_COLUMNS, readClock } from "./clock";
import type { D1CatalogDiagnostics } from "./diagnostics";
import { CatalogError, invalidArgument } from "./errors";
import { deployGrantConditionSql } from "./grant-sql";
import { TRANSACTION_NOW_MS_SQL, TransactionGuardBatch } from "./guards";
import {
  type PublishedFileRow,
  toPublishedFile,
  toUploadOperation,
  type UploadOperationRow,
} from "./model";
import { OUTSTANDING_UPLOAD_STATE_SQL, validUploadBacklogLimit } from "./upload-admission";
import { storableClassification, validateStoredObject } from "./validators";

export class D1Operations {
  readonly #db: D1Database;
  readonly #now: () => number;
  readonly #reservationTtlMs: number;
  readonly #sourceLeaseTtlMs: number;
  readonly #diagnostics: D1CatalogDiagnostics;

  constructor(
    db: D1Database,
    now: () => number,
    reservationTtlMs: number,
    sourceLeaseTtlMs: number,
    diagnostics: D1CatalogDiagnostics,
  ) {
    this.#db = db;
    this.#now = now;
    this.#reservationTtlMs = reservationTtlMs;
    this.#sourceLeaseTtlMs = sourceLeaseTtlMs;
    this.#diagnostics = diagnostics;
  }

  async reserve(input: AuthorizedUpload, admission?: UploadAdmission): Promise<UploadOperation> {
    storableClassification(input.path);
    if (admission !== undefined && !validUploadBacklogLimit(admission.gcBacklogLimit)) {
      invalidArgument();
    }
    const now = readClock(this.#now);
    const operationId = crypto.randomUUID();
    const objectKey = `repositories/${input.repository.id}/objects/${operationId}`;
    const expiresAt = now + this.#reservationTtlMs;
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "repository-current",
        `EXISTS (
          SELECT 1 FROM repositories
          WHERE id = ? AND status = 'active' AND revision = ?
        )`,
        [input.repository.id, input.repository.revision],
      )
      .addGuard(
        "actor-token-current",
        `EXISTS (
          SELECT 1 FROM tokens
          WHERE id = ? AND revoked_at IS NULL AND expires_at > ?
        )`,
        [input.actorTokenId, now],
      )
      .addGuard("actor-deploy-grant", deployGrantConditionSql(), [
        input.actorTokenId,
        input.repository.id,
        "deploy",
        input.path,
        input.path,
      ]);
    if (admission !== undefined) {
      guards.addGuard(
        "gc-backlog-has-capacity",
        `(
          SELECT COUNT(*)
          FROM upload_operations
          WHERE ${OUTSTANDING_UPLOAD_STATE_SQL}
        ) < ?`,
        [admission.gcBacklogLimit],
      );
    }
    guards.add(
      this.#db
        .prepare(`
            INSERT INTO upload_operations (
              id, repository_id, path, object_key, actor_token_id,
              repository_revision, state, multipart_id, created_at, expires_at,
              retired_at, stored_size, stored_r2_etag, stored_md5, stored_sha1,
              stored_sha256, stored_sha512, outcome, outcome_path,
              outcome_upload_id, outcome_object_key, outcome_size, outcome_md5,
              outcome_sha1, outcome_sha256, outcome_sha512, outcome_content_type,
              outcome_committed_at, outcome_revision
            ) VALUES (
              ?, ?, ?, ?, ?, ?, 'reserved', NULL, ?, ?, NULL,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
            )
          `)
        .bind(
          operationId,
          input.repository.id,
          input.path,
          objectKey,
          input.actorTokenId,
          input.repository.revision,
          now,
          expiresAt,
        ),
    );

    try {
      await this.#db.batch([...guards.finish()]);
    } catch (error) {
      throw await this.#diagnostics.diagnoseReserve(error, input, now, admission);
    }

    return {
      id: operationId,
      repositoryId: input.repository.id,
      path: input.path,
      objectKey,
      actorTokenId: input.actorTokenId,
      repositoryRevision: input.repository.revision,
      state: "reserved",
      multipartId: null,
      createdAt: now,
      expiresAt,
      retiredAt: null,
      outcome: null,
      storedObject: null,
    };
  }

  async markUploading(id: string, multipartId: string | null): Promise<void> {
    if (multipartId !== null && (multipartId.length < 1 || multipartId.length > 1_024)) {
      invalidArgument();
    }
    const now = readClock(this.#now);
    const sourceLeaseUntil = now + this.#sourceLeaseTtlMs;
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "operation-reserved",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND state = 'reserved'
        )`,
        [id],
      )
      .addGuard(
        "operation-unexpired",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND expires_at > ?
        )`,
        [id, now],
      )
      .add(
        this.#db
          .prepare(`
            UPDATE upload_operations
            SET state = 'uploading',
                multipart_id = ?,
                source_lease_until = ?
            WHERE id = ?
          `)
          .bind(multipartId, sourceLeaseUntil, id),
      );

    try {
      await this.#db.batch([...guards.finish()]);
    } catch (error) {
      throw await this.#diagnostics.diagnoseOperation(error, id, now);
    }
  }

  async renewUploadLease(id: string): Promise<void> {
    const now = readClock(this.#now);
    const sourceLeaseUntil = now + this.#sourceLeaseTtlMs;
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "operation-uploading",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND state = 'uploading'
        )`,
        [id],
      )
      .addGuard(
        "operation-unexpired",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND expires_at > ?
        )`,
        [id, now],
      )
      .add(
        this.#db
          .prepare(`
            UPDATE upload_operations
            SET source_lease_until = ?
            WHERE id = ? AND state = 'uploading' AND expires_at > ?
          `)
          .bind(sourceLeaseUntil, id, now),
      );

    try {
      await this.#db.batch([...guards.finish()]);
    } catch (error) {
      throw await this.#diagnostics.diagnoseOperation(error, id, now);
    }
  }

  async recordMultipartId(id: string, multipartId: string): Promise<void> {
    if (multipartId.length < 1 || multipartId.length > 1_024) {
      invalidArgument();
    }
    const now = readClock(this.#now);
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "operation-uploading-without-multipart",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND state = 'uploading' AND multipart_id IS NULL
        )`,
        [id],
      )
      .addGuard(
        "operation-unexpired",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND expires_at > ?
        )`,
        [id, now],
      )
      .add(
        this.#db
          .prepare(`
            UPDATE upload_operations
            SET multipart_id = ?
            WHERE id = ? AND state = 'uploading' AND multipart_id IS NULL
          `)
          .bind(multipartId, id),
      );

    try {
      await this.#db.batch([...guards.finish()]);
    } catch (error) {
      throw await this.#diagnostics.diagnoseOperation(error, id, now);
    }
  }

  async markObjectReady(id: string, object: StoredObject): Promise<void> {
    validateStoredObject(object);
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "operation-uploading",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND state = 'uploading'
        )`,
        [id],
      )
      .addGuard(
        "source-handoff-live",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ?
            AND state = 'uploading'
            AND expires_at > ${TRANSACTION_NOW_MS_SQL}
            AND source_lease_until > ${TRANSACTION_NOW_MS_SQL}
        )`,
        [id],
      )
      .addGuard(
        "object-key-match",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND object_key = ?
        )`,
        [id, object.key],
      )
      .add(
        this.#db
          .prepare(`
            UPDATE upload_operations
            SET state = 'object_ready',
                source_lease_until = 0,
                source_lease_closed_at = ${TRANSACTION_NOW_MS_SQL},
                source_lease_handoff_until = source_lease_until,
                stored_size = ?,
                stored_r2_etag = ?,
                stored_md5 = ?,
                stored_sha1 = ?,
                stored_sha256 = ?,
                stored_sha512 = ?
            WHERE id = ?
              AND state = 'uploading'
              AND source_lease_until > ${TRANSACTION_NOW_MS_SQL}
              AND expires_at > ${TRANSACTION_NOW_MS_SQL}
          `)
          .bind(
            object.size,
            object.r2Etag,
            object.digests.md5,
            object.digests.sha1,
            object.digests.sha256,
            object.digests.sha512,
            id,
          ),
      )
      .addGuard(
        "source-handoff-valid",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ?
            AND state = 'object_ready'
            AND source_lease_closed_at IS NOT NULL
            AND source_lease_handoff_until IS NOT NULL
            AND source_lease_closed_at < source_lease_handoff_until
            AND source_lease_closed_at < expires_at
        )`,
        [id],
      );

    try {
      await this.#db.batch([...guards.finish()]);
    } catch (error) {
      throw await this.#diagnostics.diagnoseObjectReady(error, id, object);
    }
  }

  async markFailed(id: string): Promise<void> {
    const now = readClock(this.#now);
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "operation-pre-publication",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND state IN ('reserved', 'uploading', 'object_ready', 'failed')
        )`,
        [id],
      )
      .add(
        this.#db
          .prepare(
            "UPDATE upload_operations SET state = 'failed', source_lease_until = 0 WHERE id = ?",
          )
          .bind(id),
      );

    try {
      await this.#db.batch([...guards.finish()]);
    } catch (error) {
      throw await this.#diagnostics.diagnoseOperation(error, id, now);
    }
  }

  async findFile(repositoryId: string, path: CanonicalPath): Promise<PublishedFile | null> {
    try {
      const row = await this.#db
        .prepare(`
          SELECT repository_id, path, parent_path, name, upload_id, object_key,
            size, md5, sha1, sha256, sha512, content_type, committed_at, revision
          FROM files
          WHERE repository_id = ? AND path = ?
        `)
        .bind(repositoryId, path)
        .first<PublishedFileRow>();
      return row === null ? null : toPublishedFile(row);
    } catch {
      throw new CatalogError("DATABASE_ERROR");
    }
  }

  async findOperation(id: string): Promise<UploadOperation | null> {
    const row = await this.#db
      .prepare(`
        SELECT ${OPERATION_COLUMNS}
        FROM upload_operations
        WHERE id = ?
      `)
      .bind(id)
      .first<UploadOperationRow>();
    return row === null ? null : toUploadOperation(row);
  }
}
