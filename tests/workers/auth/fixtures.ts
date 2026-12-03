import { Hono } from "hono";
import { D1TokenRepository } from "../../../src/adapters/d1/tokens";
import type { ApplicationBindings } from "../../../src/application/tokens";
import {
  type AuthorizationRepository,
  AuthorizationService,
  createTokenMaterial,
  type Principal,
  type RepositoryAccessRecord,
  type TokenRecord,
} from "../../../src/application/tokens";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import type { CanonicalPath, Capability } from "../../../src/domain/types";
import {
  type AuthVariables,
  createAuthenticateMiddleware,
  getAuthenticatedIdentity,
} from "../../../src/http/middleware/authenticate";

export const TEST_REPOSITORY_ID = "6df2f7c2-ace5-4e6f-8a60-7433355ea9b8";
export const TEST_REPOSITORY_SLUG = "auth-fixture";

export interface TokenFixture {
  readonly tokenId: string;
  readonly secret: string;
  readonly secretHash: string;
}

export async function resetAuthSchema(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM audit_events"),
    db.prepare("DELETE FROM upload_budget_claims"),
    db.prepare("DELETE FROM upload_budget_buckets"),
    db.prepare("DELETE FROM rate_limit_buckets"),
    db.prepare("DELETE FROM auth_failure_buckets"),
    db.prepare("DELETE FROM files"),
    db.prepare("DELETE FROM upload_operations"),
    db.prepare("DELETE FROM directories"),
    db.prepare("DELETE FROM grants"),
    db.prepare("DELETE FROM sessions"),
    db.prepare("DELETE FROM tokens"),
    db.prepare("DELETE FROM repositories"),
    db.prepare("DELETE FROM install_state"),
    db.prepare("DELETE FROM transaction_guards"),
  ]);
}

export async function insertRepository(
  db: D1Database,
  overrides: {
    readonly id?: string;
    readonly slug?: string;
    readonly visibility?: "public" | "private";
    readonly status?: "active" | "disabled" | "archived";
  } = {},
): Promise<void> {
  const status = overrides.status ?? "active";
  await db
    .prepare(`
      INSERT INTO repositories (
        id, slug, display_name, visibility, version_policy, allow_redeploy,
        status, revision, created_at, updated_at
      ) VALUES (?, ?, 'Auth fixture', ?, 'mixed', 0, ?, 1, 1, 1)
    `)
    .bind(
      overrides.id ?? TEST_REPOSITORY_ID,
      overrides.slug ?? TEST_REPOSITORY_SLUG,
      overrides.visibility ?? "private",
      status,
    )
    .run();
}

export async function insertToken(
  db: D1Database,
  input: {
    readonly role?: string;
    readonly expiresAt?: number;
    readonly revokedAt?: number | null;
  } = {},
): Promise<TokenFixture> {
  const material = await createTokenMaterial();
  const expiresAt = input.expiresAt ?? Date.now() + 60_000;
  await db
    .prepare(`
      INSERT INTO tokens (
        id, label, secret_hash, role, expires_at, revoked_at, created_at
      ) VALUES (?, 'Auth fixture', ?, ?, ?, ?, 1)
    `)
    .bind(
      material.tokenId,
      material.secretHash,
      input.role ?? "service",
      expiresAt,
      input.revokedAt ?? null,
    )
    .run();
  return material;
}

export async function insertGrant(
  db: D1Database,
  tokenId: string,
  capability: Capability,
  prefix = "com/acme",
): Promise<void> {
  await db
    .prepare(`
      INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
      VALUES (?, ?, ?, ?, 1)
    `)
    .bind(tokenId, TEST_REPOSITORY_ID, prefix, capability)
    .run();
}

export function authorizationHeader(token: TokenFixture): string {
  return `Basic ${Buffer.from(`${token.tokenId}:${token.secret}`, "utf8").toString("base64")}`;
}

export function bearerHeader(token: TokenFixture): string {
  return `Bearer ${token.tokenId}.${token.secret}`;
}

export function createAuthTestApp(
  repository: AuthorizationRepository,
  now: () => number = Date.now,
): Hono<{ Bindings: ApplicationBindings; Variables: AuthVariables }> {
  const service = new AuthorizationService(repository, { now });
  const app = new Hono<{
    Bindings: ApplicationBindings;
    Variables: AuthVariables;
  }>();
  app.use(
    "/maven/:repository/*",
    createAuthenticateMiddleware(service, (context) => {
      const pathname = new URL(context.req.url).pathname;
      const prefix = "/maven/";
      const remainder = pathname.slice(prefix.length);
      const separator = remainder.indexOf("/");
      const repositorySlug = remainder.slice(0, separator);
      const logicalPath = remainder.slice(separator + 1);
      const capability: Capability =
        context.req.method === "PUT"
          ? "deploy"
          : context.req.method === "DELETE"
            ? "delete"
            : "read";
      return {
        repositorySlug,
        path: parseDecodedLogicalPath(logicalPath),
        capability,
      };
    }),
  );
  app.all("/maven/:repository/*", (context) => {
    const identity = getAuthenticatedIdentity(context);
    return context.json({
      role: identity.principal.role,
      tokenId: identity.principal.tokenId,
      repositorySlug: identity.repository.slug,
    });
  });
  return app;
}

export class DelegatingAuthorizationRepository implements AuthorizationRepository {
  readonly #inner: AuthorizationRepository;

  constructor(inner: AuthorizationRepository) {
    this.#inner = inner;
  }

  findTokenById(id: string): Promise<TokenRecord | null> {
    return this.#inner.findTokenById(id);
  }

  findRepositoryBySlug(slug: string): Promise<RepositoryAccessRecord | null> {
    return this.#inner.findRepositoryBySlug(slug);
  }

  hasGrant(
    tokenId: string,
    repositoryId: string,
    path: CanonicalPath,
    capability: Capability,
  ): Promise<boolean> {
    return this.#inner.hasGrant(tokenId, repositoryId, path, capability);
  }
}

export function d1Repository(db: D1Database): D1TokenRepository {
  return new D1TokenRepository(db);
}

export async function principalFromResponse(response: Response): Promise<{
  role: Principal["role"];
  tokenId: Principal["tokenId"];
  repositorySlug: string;
}> {
  return (await response.json()) as {
    role: Principal["role"];
    tokenId: Principal["tokenId"];
    repositorySlug: string;
  };
}
