import type { CanonicalPath } from "../../domain/types";
import { invalidArgument } from "./errors";

export interface AppendAuditEventInput {
  readonly actorId: string | null;
  readonly repositoryId: string | null;
  readonly path: CanonicalPath | null;
  readonly action: string;
  readonly outcome: string;
  readonly requestId: string;
  readonly createdAt: number;
}

export interface AuditEvent {
  readonly id: number;
  readonly actorId: string | null;
  readonly repositoryId: string | null;
  readonly path: CanonicalPath | null;
  readonly action: string;
  readonly outcome: string;
  readonly requestId: string;
  readonly createdAt: number;
}

export interface AuditPage {
  readonly items: readonly AuditEvent[];
  readonly nextCursor: string | null;
}

export interface ListAuditInput {
  readonly beforeId: number | null;
  readonly limit?: number;
}

interface AuditRow {
  readonly id: number;
  readonly actor_id: string | null;
  readonly repository_id: string | null;
  readonly path: string | null;
  readonly action: string;
  readonly outcome: string;
  readonly request_id: string;
  readonly created_at: number;
}

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;

function validateText(value: string, maximumLength: number): void {
  if (value.length < 1 || value.length > maximumLength) {
    invalidArgument();
  }
}

export class D1Audit {
  readonly #db: D1Database;

  constructor(db: D1Database) {
    this.#db = db;
  }

  async append(input: AppendAuditEventInput): Promise<number> {
    validateText(input.action, 100);
    validateText(input.outcome, 100);
    validateText(input.requestId, 200);
    if (!Number.isSafeInteger(input.createdAt) || input.createdAt < 0) {
      invalidArgument();
    }
    if (input.path !== null && (input.path.length < 1 || input.path.length > 1_024)) {
      invalidArgument();
    }

    const result = await this.#db
      .prepare(`
      INSERT INTO audit_events (
        actor_id, repository_id, path, action, outcome, request_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
      .bind(
        input.actorId,
        input.repositoryId,
        input.path,
        input.action,
        input.outcome,
        input.requestId,
        input.createdAt,
      )
      .run();
    return result.meta.last_row_id;
  }

  async listPage(input: ListAuditInput): Promise<AuditPage> {
    const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_PAGE_LIMIT ||
      input.beforeId === 0 ||
      (input.beforeId !== null && (!Number.isSafeInteger(input.beforeId) || input.beforeId < 1))
    ) {
      invalidArgument();
    }
    const result =
      input.beforeId === null
        ? await this.#db
            .prepare(`
            SELECT id, actor_id, repository_id, path, action, outcome, request_id, created_at
            FROM audit_events
            ORDER BY id DESC
            LIMIT ?
          `)
            .bind(limit + 1)
            .all<AuditRow>()
        : await this.#db
            .prepare(`
            SELECT id, actor_id, repository_id, path, action, outcome, request_id, created_at
            FROM audit_events
            WHERE id < ?
            ORDER BY id DESC
            LIMIT ?
          `)
            .bind(input.beforeId, limit + 1)
            .all<AuditRow>();

    const visible = result.results.slice(0, limit);
    const nextCursor =
      result.results.length > limit && visible.length > 0
        ? String(visible[visible.length - 1]?.id)
        : null;
    return {
      items: visible.map((row) => ({
        id: row.id,
        actorId: row.actor_id,
        repositoryId: row.repository_id,
        path: row.path as CanonicalPath | null,
        action: row.action,
        outcome: row.outcome,
        requestId: row.request_id,
        createdAt: row.created_at,
      })),
      nextCursor,
    };
  }
}
