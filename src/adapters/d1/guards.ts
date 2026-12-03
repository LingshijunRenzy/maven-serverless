import { CatalogError } from "./errors";

const MAX_STATEMENTS_PER_BATCH = 100;

// SQLite resolves `now` when the guard statement executes; `subsec` exposes milliseconds.
export const TRANSACTION_NOW_MS_SQL = "CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)";

export class TransactionGuardBatch {
  readonly #db: D1Database;
  readonly #statements: D1PreparedStatement[] = [];
  readonly #transactionId: string;

  constructor(db: D1Database) {
    this.#db = db;
    this.#transactionId = `txn_${crypto.randomUUID()}`;
  }

  addGuard(name: string, conditionSql: string, parameters: readonly unknown[] = []): this {
    this.#add(
      this.#db
        .prepare(`
          INSERT INTO transaction_guards (transaction_id, name, ok)
          VALUES (?, ?, CASE WHEN ${conditionSql} THEN 1 ELSE 0 END)
        `)
        .bind(this.#transactionId, name, ...parameters),
    );
    return this;
  }

  add(statement: D1PreparedStatement): this {
    this.#add(statement);
    return this;
  }

  get transactionId(): string {
    return this.#transactionId;
  }

  classifyPublicationOutcome(operationId: string): this {
    this.#add(
      this.#db
        .prepare(`
          INSERT INTO transaction_guards (transaction_id, name, ok)
          SELECT ?,
            'publication-outcome:' || CASE
              WHEN EXISTS (
                SELECT 1 FROM files f
                JOIN upload_operations o
                  ON o.repository_id = f.repository_id AND o.path = f.path
                WHERE o.id = ? AND f.sha256 = o.stored_sha256
              ) THEN 'identical'
              WHEN EXISTS (
                SELECT 1 FROM files f
                JOIN upload_operations o
                  ON o.repository_id = f.repository_id AND o.path = f.path
                WHERE o.id = ?
              ) THEN 'replaced'
              ELSE 'created'
            END,
            1
          FROM upload_operations
          WHERE id = ?
        `)
        .bind(this.#transactionId, operationId, operationId, operationId),
    );
    return this;
  }

  finish(): readonly D1PreparedStatement[] {
    this.#add(
      this.#db
        .prepare("DELETE FROM transaction_guards WHERE transaction_id = ?")
        .bind(this.#transactionId),
    );
    if (this.#statements.length > MAX_STATEMENTS_PER_BATCH) {
      throw new CatalogError("INVALID_ARGUMENT");
    }
    return this.#statements;
  }

  #add(statement: D1PreparedStatement): void {
    if (this.#statements.length >= MAX_STATEMENTS_PER_BATCH) {
      throw new CatalogError("INVALID_ARGUMENT");
    }
    this.#statements.push(statement);
  }
}
