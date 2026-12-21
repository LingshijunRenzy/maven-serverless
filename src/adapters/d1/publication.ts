import { checkMavenVersionPolicy } from "../../domain/maven-path";
import { ancestorCanonicalPaths, parentCanonicalPath } from "../../domain/path";
import type { PublishOutcome, WriteConditions } from "../../domain/publication";
import type { CanonicalPath } from "../../domain/types";
import { readClock } from "./clock";
import { contentTypeForPath } from "./content-type";
import type { D1CatalogDiagnostics, OperationDiagnosticRow } from "./diagnostics";
import { CatalogError } from "./errors";
import { TRANSACTION_NOW_MS_SQL, TransactionGuardBatch } from "./guards";
import { type PublishSnapshotRow, toPublishOutcome } from "./model";
import { storableClassification } from "./validators";
import {
  createOnlyConditionSql,
  ifMatchConditionSql,
  ifMatchParameters,
  parseIfMatch,
} from "./write-conditions";

export class D1Publication {
  readonly #db: D1Database;
  readonly #now: () => number;
  readonly #diagnostics: D1CatalogDiagnostics;

  constructor(db: D1Database, now: () => number, diagnostics: D1CatalogDiagnostics) {
    this.#db = db;
    this.#now = now;
    this.#diagnostics = diagnostics;
  }

  async publish(id: string, conditions: WriteConditions): Promise<PublishOutcome> {
    const parsedIfMatch = parseIfMatch(conditions);
    const operation = await this.#diagnostics.operationForPublish(id);
    if (operation === null) {
      throw new CatalogError("OPERATION_NOT_FOUND");
    }
    const now = readClock(this.#now);
    const operationPath = operation.path as CanonicalPath;
    const classification = storableClassification(operationPath);
    const repository = await this.#db
      .prepare("SELECT version_policy FROM repositories WHERE id = ?")
      .bind(operation.repository_id)
      .first<{ version_policy: "release" | "snapshot" | "mixed" }>();
    const versionDecision = checkMavenVersionPolicy(
      classification,
      repository?.version_policy ?? "mixed",
    );
    const metadataReplace =
      classification.policy.writeMode === "metadata-replace" ||
      classification.policy.writeMode === "metadata-signature-replace";
    const contentType = contentTypeForPath(operationPath);
    const parentPath = parentCanonicalPath(operationPath);
    const name = operationPath.slice(operationPath.lastIndexOf("/") + 1);
    const guards = this.#guards(
      operation,
      parsedIfMatch,
      conditions,
      versionDecision.allowed,
      metadataReplace,
    );

    guards
      .add(
        this.#db
          .prepare(`
            UPDATE upload_operations
            SET state = 'retired', retired_at = ?
            WHERE id = (
              SELECT f.upload_id
              FROM files f
              JOIN upload_operations new_operation
                ON new_operation.repository_id = f.repository_id
               AND new_operation.path = f.path
              WHERE new_operation.id = ?
                AND EXISTS (
                  SELECT 1 FROM transaction_guards g
                  WHERE g.transaction_id = ?
                    AND g.name = 'publication-outcome:replaced'
                )
            )
          `)
          .bind(now, id, guards.transactionId),
      )
      .add(
        this.#db
          .prepare(`
            INSERT INTO files (
              repository_id, path, upload_id, object_key, parent_path, name, size,
              md5, sha1, sha256, sha512, content_type, committed_at, revision
            )
            SELECT o.repository_id, o.path, o.id, o.object_key, ?, ?,
              o.stored_size, o.stored_md5, o.stored_sha1, o.stored_sha256,
              o.stored_sha512, ?, ?, 1
            FROM upload_operations o
            WHERE o.id = ?
              AND NOT EXISTS (
                SELECT 1 FROM transaction_guards g
                WHERE g.transaction_id = ?
                  AND g.name = 'publication-outcome:identical'
              )
              AND NOT EXISTS (
                SELECT 1 FROM files f
                WHERE f.repository_id = o.repository_id
                  AND f.path = o.path
                  AND f.sha256 = o.stored_sha256
              )
            ON CONFLICT(repository_id, path) DO UPDATE SET
              upload_id = excluded.upload_id,
              object_key = excluded.object_key,
              parent_path = excluded.parent_path,
              name = excluded.name,
              size = excluded.size,
              md5 = excluded.md5,
              sha1 = excluded.sha1,
              sha256 = excluded.sha256,
              sha512 = excluded.sha512,
              content_type = excluded.content_type,
              committed_at = excluded.committed_at,
              revision = files.revision + 1
          `)
          .bind(parentPath, name, contentType, now, id, guards.transactionId),
      );

    for (const directoryPath of ancestorCanonicalPaths(operationPath)) {
      const directoryParent = directoryPath === "" ? null : parentCanonicalPath(directoryPath);
      const directoryName =
        directoryPath === "" ? "" : directoryPath.slice(directoryPath.lastIndexOf("/") + 1);
      guards.add(
        this.#db
          .prepare(`
            INSERT INTO directories (repository_id, path, parent_path, name, created_at, revision)
            VALUES (?, ?, ?, ?, ?, 1)
            ON CONFLICT(repository_id, path) DO UPDATE SET revision = directories.revision + 1
            WHERE NOT EXISTS (
              SELECT 1 FROM transaction_guards g
              WHERE g.transaction_id = ?
                AND g.name = 'publication-outcome:identical'
            )
          `)
          .bind(
            operation.repository_id,
            directoryPath,
            directoryParent,
            directoryName,
            now,
            guards.transactionId,
          ),
      );
    }

    guards
      .add(
        this.#db
          .prepare(`
            UPDATE upload_operations AS o
            SET outcome = (
                  SELECT CASE
                    WHEN g.name = 'publication-outcome:identical' THEN 'identical'
                    WHEN g.name = 'publication-outcome:replaced' THEN 'replaced'
                    ELSE 'created'
                  END
                  FROM transaction_guards g
                  WHERE g.transaction_id = ?
                    AND g.name IN (
                      'publication-outcome:created',
                      'publication-outcome:replaced',
                      'publication-outcome:identical'
                    )
                ),
                state = CASE
                  WHEN EXISTS (
                    SELECT 1 FROM transaction_guards g
                    WHERE g.transaction_id = ?
                      AND g.name = 'publication-outcome:identical'
                  ) THEN 'retired'
                  ELSE 'published'
                END,
                retired_at = CASE
                  WHEN EXISTS (
                    SELECT 1 FROM transaction_guards g
                    WHERE g.transaction_id = ?
                      AND g.name = 'publication-outcome:identical'
                  ) THEN ?
                  ELSE NULL
                END,
                outcome_path = o.path,
                outcome_upload_id = (
                  SELECT f.upload_id FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                ),
                outcome_object_key = (
                  SELECT f.object_key FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                ),
                outcome_size = (
                  SELECT f.size FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                ),
                outcome_md5 = (
                  SELECT f.md5 FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                ),
                outcome_sha1 = (
                  SELECT f.sha1 FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                ),
                outcome_sha256 = (
                  SELECT f.sha256 FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                ),
                outcome_sha512 = (
                  SELECT f.sha512 FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                ),
                outcome_content_type = (
                  SELECT f.content_type FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                ),
                outcome_committed_at = (
                  SELECT f.committed_at FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                ),
                outcome_revision = (
                  SELECT f.revision FROM files f
                  WHERE f.repository_id = o.repository_id AND f.path = o.path
                )
            WHERE o.id = ? AND o.outcome IS NULL
          `)
          .bind(guards.transactionId, guards.transactionId, guards.transactionId, now, id),
      )
      .add(
        this.#db
          .prepare(`
            INSERT INTO audit_events (
              actor_id, repository_id, path, action, outcome, request_id, created_at
            )
            SELECT actor_token_id, repository_id, path, 'publish', outcome, ?, ?
            FROM upload_operations
            WHERE id = ? AND outcome IS NOT NULL
          `)
          .bind(`operation:${id}`, now, id),
      )
      .addGuard(
        "operation-unexpired-before-commit",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND expires_at > ${TRANSACTION_NOW_MS_SQL}
        )`,
        [id],
      )
      .addGuard(
        "operation-source-lease-closed-before-commit",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ?
            AND source_lease_until = 0
            AND source_lease_closed_at IS NOT NULL
            AND source_lease_handoff_until IS NOT NULL
            AND source_lease_closed_at < source_lease_handoff_until
            AND source_lease_closed_at < expires_at
        )`,
        [id],
      )
      .addGuard(
        "actor-token-current-before-commit",
        `EXISTS (
          SELECT 1
          FROM upload_operations o
          JOIN tokens t ON t.id = o.actor_token_id
          WHERE o.id = ?
            AND t.revoked_at IS NULL
            AND t.expires_at > ${TRANSACTION_NOW_MS_SQL}
        )`,
        [id],
      );

    try {
      await this.#db.batch([...guards.finish()]);
    } catch (error) {
      throw await this.#diagnostics.diagnosePublish(error, operation, parsedIfMatch, conditions);
    }

    const snapshot = await this.#db
      .prepare(`
        SELECT outcome, outcome_path, outcome_upload_id, outcome_object_key,
          outcome_size, outcome_md5, outcome_sha1, outcome_sha256, outcome_sha512,
          outcome_content_type, outcome_committed_at, outcome_revision
        FROM upload_operations
        WHERE id = ? AND outcome IS NOT NULL
      `)
      .bind(id)
      .first<PublishSnapshotRow>();
    if (snapshot === null) {
      throw new CatalogError("DATABASE_ERROR");
    }
    return toPublishOutcome(snapshot, operation.repository_id);
  }

  #guards(
    operation: OperationDiagnosticRow,
    ifMatch: ReturnType<typeof parseIfMatch>,
    conditions: WriteConditions,
    versionAllowed: boolean,
    metadataReplace: boolean,
  ): TransactionGuardBatch {
    const id = operation.id;
    const guards = new TransactionGuardBatch(this.#db)
      .addGuard(
        "operation-object-ready",
        `EXISTS (
          SELECT 1 FROM upload_operations
          WHERE id = ? AND state = 'object_ready' AND retired_at IS NULL
        )`,
        [id],
      )
      .addGuard(
        "repository-current",
        `EXISTS (
          SELECT 1
          FROM upload_operations o
          JOIN repositories r ON r.id = o.repository_id
          WHERE o.id = ?
            AND r.status = 'active'
            AND r.revision = o.repository_revision
        )`,
        [id],
      )
      .addGuard(
        "actor-deploy-grant",
        `EXISTS (
          SELECT 1
          FROM upload_operations o
          JOIN tokens t ON t.id = o.actor_token_id
          WHERE o.id = ?
            AND (
              t.role = 'admin'
              OR EXISTS (
                SELECT 1
                FROM grants g
                WHERE g.token_id = o.actor_token_id
                  AND g.repository_id = o.repository_id
                  AND g.capability = 'deploy'
                  AND (
                    g.prefix = ''
                    OR o.path = g.prefix
                    OR substr(o.path, 1, length(g.prefix) + 1) = g.prefix || '/'
                  )
              )
            )
        )`,
        [id],
      )
      .addGuard("maven-version-policy", versionAllowed ? "1" : "0")
      .addGuard(
        "write-policy",
        `EXISTS (
          SELECT 1
          FROM upload_operations o
          WHERE o.id = ?
            AND (
              NOT EXISTS (
                SELECT 1 FROM files f
                WHERE f.repository_id = o.repository_id AND f.path = o.path
              )
              OR EXISTS (
                SELECT 1 FROM files f
                WHERE f.repository_id = o.repository_id
                  AND f.path = o.path
                  AND f.sha256 = o.stored_sha256
              )
              OR ? = 1
              OR EXISTS (
                SELECT 1 FROM repositories r
                WHERE r.id = o.repository_id AND r.allow_redeploy = 1
              )
            )
        )`,
        [id, metadataReplace ? 1 : 0],
      )
      .addGuard(
        "create-only-condition",
        createOnlyConditionSql(conditions),
        conditions.createOnly ? [id] : [],
      )
      .addGuard("if-match-condition", ifMatchConditionSql(ifMatch), ifMatchParameters(id, ifMatch))
      .classifyPublicationOutcome(id);

    for (const ancestor of ancestorCanonicalPaths(operation.path as CanonicalPath)) {
      guards.addGuard(
        `file-ancestor:${ancestor}`,
        `NOT EXISTS (
          SELECT 1 FROM files
          WHERE repository_id = ? AND path = ?
        )`,
        [operation.repository_id, ancestor],
      );
    }
    guards.addGuard(
      "directory-target-or-descendant",
      `NOT EXISTS (
        SELECT 1
        FROM upload_operations o
        JOIN directories d ON d.repository_id = o.repository_id
        WHERE o.id = ?
          AND (
            d.path = o.path
            OR substr(d.path, 1, length(o.path) + 1) = o.path || '/'
          )
      )`,
      [id],
    );
    return guards;
  }
}
