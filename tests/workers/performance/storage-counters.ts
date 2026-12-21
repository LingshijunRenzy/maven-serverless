import type { ApplicationBindings } from "../../../src/application/tokens";

export interface StorageCallSpan {
  readonly kind: "d1" | "r2-head" | "r2-get";
  readonly sqlCount: number;
  readonly startedAt: number;
  readonly endedAt: number;
}

export interface StorageCounts {
  readonly d1Calls: number;
  readonly d1Sql: number;
  readonly d1Exec: number;
  readonly r2Head: number;
  readonly r2Get: number;
}

export interface CountingStorage {
  readonly bindings: ApplicationBindings;
  readonly sql: readonly string[];
  readonly spans: readonly StorageCallSpan[];
  counts(): StorageCounts;
  reset(): void;
}

export interface CountingStorageOptions {
  readonly d1DelayMs?: number;
  readonly r2DelayMs?: number;
  readonly now?: () => number;
}

function delay(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

export function createCountingStorage(
  bindings: ApplicationBindings,
  options: CountingStorageOptions = {},
): CountingStorage {
  const now = options.now ?? (() => performance.now());
  const d1DelayMs = options.d1DelayMs ?? 0;
  const r2DelayMs = options.r2DelayMs ?? 0;
  const sql: string[] = [];
  const spans: StorageCallSpan[] = [];
  let d1Calls = 0;
  let d1Sql = 0;
  let d1Exec = 0;
  let r2Head = 0;
  let r2Get = 0;

  const nativeStatements = new WeakMap<object, D1PreparedStatement>();
  const statementQueries = new WeakMap<object, string>();

  const wrapStatement = (statement: D1PreparedStatement, query: string): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(target, property, receiver) {
        if (property === "bind") {
          return (...values: unknown[]): D1PreparedStatement => {
            const bound = target.bind(...values);
            return wrapStatement(bound, query);
          };
        }
        if (
          property === "first" ||
          property === "all" ||
          property === "run" ||
          property === "raw"
        ) {
          return async (...args: unknown[]): Promise<unknown> => {
            const startedAt = now();
            d1Calls += 1;
            d1Sql += 1;
            sql.push(query);
            await delay(d1DelayMs);
            try {
              const method = target[property] as (...methodArgs: unknown[]) => Promise<unknown>;
              return await method.apply(target, args);
            } finally {
              spans.push({
                kind: "d1",
                sqlCount: 1,
                startedAt,
                endedAt: now(),
              });
            }
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    nativeStatements.set(wrapped, statement);
    statementQueries.set(wrapped, query);
    return wrapped;
  };

  const unwrapStatements = (statements: readonly D1PreparedStatement[]): D1PreparedStatement[] =>
    statements.map((statement) => nativeStatements.get(statement) ?? statement);

  const wrapDatabase = (database: D1Database): D1Database =>
    new Proxy(database, {
      get(target, property, receiver) {
        if (property === "prepare") {
          return (query: string): D1PreparedStatement =>
            wrapStatement(target.prepare(query), query);
        }
        if (property === "batch") {
          return async (statements: readonly D1PreparedStatement[]): Promise<unknown> => {
            const startedAt = now();
            d1Calls += 1;
            d1Sql += statements.length;
            for (const statement of statements) {
              const query = statementQueries.get(statement);
              if (query !== undefined) {
                sql.push(query);
              }
            }
            await delay(d1DelayMs);
            try {
              const method = target.batch.bind(target) as (
                items: readonly D1PreparedStatement[],
              ) => Promise<unknown>;
              return await method(unwrapStatements(statements));
            } finally {
              spans.push({
                kind: "d1",
                sqlCount: statements.length,
                startedAt,
                endedAt: now(),
              });
            }
          };
        }
        if (property === "exec") {
          return async (query: string): Promise<unknown> => {
            const startedAt = now();
            d1Calls += 1;
            d1Exec += 1;
            await delay(d1DelayMs);
            try {
              const method = target.exec.bind(target) as (input: string) => Promise<unknown>;
              return await method(query);
            } finally {
              spans.push({
                kind: "d1",
                sqlCount: 0,
                startedAt,
                endedAt: now(),
              });
            }
          };
        }
        if (property === "withSession") {
          return (...args: unknown[]): unknown => {
            const method = target.withSession.bind(target) as (
              ...sessionArgs: unknown[]
            ) => unknown;
            const session = method(...args);
            if (
              typeof session === "object" &&
              session !== null &&
              typeof (session as { prepare?: unknown }).prepare === "function"
            ) {
              return wrapSession(session as D1DatabaseSession);
            }
            return session;
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const wrapSession = (session: D1DatabaseSession): D1DatabaseSession =>
    new Proxy(session, {
      get(target, property, receiver) {
        if (property === "prepare") {
          return (query: string): D1PreparedStatement =>
            wrapStatement(target.prepare(query), query);
        }
        if (property === "batch") {
          return async (statements: readonly D1PreparedStatement[]): Promise<unknown> => {
            const startedAt = now();
            d1Calls += 1;
            d1Sql += statements.length;
            await delay(d1DelayMs);
            try {
              const method = target.batch.bind(target) as (
                items: readonly D1PreparedStatement[],
              ) => Promise<unknown>;
              return await method(unwrapStatements(statements));
            } finally {
              spans.push({
                kind: "d1",
                sqlCount: statements.length,
                startedAt,
                endedAt: now(),
              });
            }
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const wrapBucket = (bucket: R2Bucket): R2Bucket =>
    new Proxy(bucket, {
      get(target, property, receiver) {
        if (property === "head") {
          return async (...args: unknown[]): Promise<unknown> => {
            const startedAt = now();
            r2Head += 1;
            await delay(r2DelayMs);
            try {
              const method = target.head.bind(target) as (
                ...headArgs: unknown[]
              ) => Promise<unknown>;
              return await method(...args);
            } finally {
              spans.push({
                kind: "r2-head",
                sqlCount: 0,
                startedAt,
                endedAt: now(),
              });
            }
          };
        }
        if (property === "get") {
          return async (...args: unknown[]): Promise<unknown> => {
            const startedAt = now();
            r2Get += 1;
            await delay(r2DelayMs);
            try {
              const method = target.get.bind(target) as (...getArgs: unknown[]) => Promise<unknown>;
              return await method(...args);
            } finally {
              spans.push({
                kind: "r2-get",
                sqlCount: 0,
                startedAt,
                endedAt: now(),
              });
            }
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const wrappedBindings = {
    ...bindings,
    DB: wrapDatabase(bindings.DB),
    R2_ARTIFACTS: wrapBucket(bindings.R2_ARTIFACTS),
  } as ApplicationBindings;

  return {
    bindings: wrappedBindings,
    sql,
    spans,
    counts() {
      return { d1Calls, d1Sql, d1Exec, r2Head, r2Get };
    },
    reset() {
      d1Calls = 0;
      d1Sql = 0;
      d1Exec = 0;
      r2Head = 0;
      r2Get = 0;
      sql.length = 0;
      spans.length = 0;
    },
  };
}
