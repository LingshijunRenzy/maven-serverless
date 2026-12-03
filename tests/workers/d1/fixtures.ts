import { env } from "cloudflare:workers";

import type {
  AuthorizedUpload,
  RepositorySnapshot,
  StoredObject,
  WriteConditions,
} from "../../../src/domain/publication";
import { parseDecodedLogicalPath } from "../../../src/domain/path";
import type { Capability, RepositoryStatus, VersionPolicy } from "../../../src/domain/types";

export const DEFAULT_NOW = 1_800_000_000_000;

export interface CatalogFixture {
  readonly repository: RepositorySnapshot;
  readonly tokenId: string;
  readonly actorRole: "admin" | "service";
  readonly tokenExpiresAt: number;
}

export interface SeedFixtureOptions {
  readonly versionPolicy?: VersionPolicy;
  readonly allowRedeploy?: boolean;
  readonly status?: RepositoryStatus;
  readonly actorRole?: "admin" | "service";
  readonly tokenExpiresAt?: number;
  readonly grantPrefix?: string;
  readonly capabilities?: readonly Capability[];
}

export interface CatalogCounts {
  readonly directories: number;
  readonly files: number;
  readonly auditEvents: number;
  readonly guards: number;
  readonly operations: number;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function generatedTokenId(): string {
  return `t_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function generatedSlug(): string {
  return `repo-${crypto.randomUUID().slice(0, 12)}`;
}

export async function seedCatalogFixture(
  options: SeedFixtureOptions = {},
): Promise<CatalogFixture> {
  const repositoryId = crypto.randomUUID();
  const tokenId = generatedTokenId();
  const actorRole = options.actorRole ?? "service";
  const tokenExpiresAt = options.tokenExpiresAt ?? DEFAULT_NOW + 86_400_000;
  const versionPolicy = options.versionPolicy ?? "release";
  const allowRedeploy = options.allowRedeploy ?? false;
  const status = options.status ?? "active";
  const secretHash = await sha256Hex(`fixture:${crypto.randomUUID()}`);
  const csrfHash = await sha256Hex(`csrf:${crypto.randomUUID()}`);
  const repository: RepositorySnapshot = {
    id: repositoryId,
    slug: generatedSlug(),
    visibility: "private",
    versionPolicy,
    allowRedeploy,
    status,
    revision: 1,
  };

  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO repositories (
        id, slug, display_name, visibility, version_policy, allow_redeploy,
        status, revision, created_at, updated_at
      ) VALUES (?, ?, ?, 'private', ?, ?, ?, ?, ?, ?)
    `).bind(
      repository.id,
      repository.slug,
      "CP02 fixture",
      repository.versionPolicy,
      repository.allowRedeploy ? 1 : 0,
      repository.status,
      repository.revision,
      DEFAULT_NOW - 10_000,
      DEFAULT_NOW - 10_000,
    ),
    env.DB.prepare(`
      INSERT INTO tokens (
        id, label, secret_hash, role, expires_at, revoked_at, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?)
    `).bind(
      tokenId,
      "CP02 fixture token",
      secretHash,
      actorRole,
      tokenExpiresAt,
      DEFAULT_NOW - 10_000,
    ),
    env.DB.prepare(`
      INSERT INTO directories (repository_id, path, parent_path, name, created_at)
      VALUES (?, '', NULL, '', ?)
    `).bind(repositoryId, DEFAULT_NOW - 10_000),
    env.DB.prepare(`
      INSERT INTO sessions (session_hash, token_id, csrf_hash, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind(
      await sha256Hex(`session:${crypto.randomUUID()}`),
      tokenId,
      csrfHash,
      DEFAULT_NOW - 1_000,
      DEFAULT_NOW + 60_000,
    ),
  ]);

  if (actorRole === "service") {
    const grantPrefix = options.grantPrefix ?? "";
    const capabilities = options.capabilities ?? ["read", "deploy", "delete"];
    await env.DB.batch(
      capabilities.map((capability) =>
        env.DB.prepare(`
          INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).bind(tokenId, repositoryId, grantPrefix, capability, DEFAULT_NOW - 10_000),
      ),
    );
  }

  return {
    repository,
    tokenId,
    actorRole,
    tokenExpiresAt,
  };
}

export function authorizedUpload(
  fixture: CatalogFixture,
  path: string,
  conditions: WriteConditions = { ifMatch: null, createOnly: false },
): AuthorizedUpload {
  return {
    actorTokenId: fixture.tokenId,
    actorRole: fixture.actorRole,
    repository: fixture.repository,
    path: parseDecodedLogicalPath(path),
    conditions,
  };
}

export function storedObject(
  operationObjectKey: string,
  variant: string,
  size = 128,
): StoredObject {
  const digit = /^[0-9a-f]$/.test(variant) ? variant : "a";
  return {
    key: operationObjectKey,
    size,
    digests: {
      md5: digit.repeat(32),
      sha1: digit.repeat(40),
      sha256: digit.repeat(64),
      sha512: digit.repeat(128),
    },
    r2Etag: `r2-${variant}`,
  };
}

export function quotedSha256(object: StoredObject): string {
  return `"${object.digests.sha256}"`;
}

export async function revokeToken(tokenId: string, revokedAt = DEFAULT_NOW): Promise<void> {
  await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
    .bind(revokedAt, tokenId)
    .run();
}

export async function advanceRepositoryRevision(
  repositoryId: string,
  revision: number,
): Promise<void> {
  await env.DB.prepare("UPDATE repositories SET revision = ?, updated_at = ? WHERE id = ?")
    .bind(revision, DEFAULT_NOW, repositoryId)
    .run();
}

export async function removeDeployGrant(
  repositoryId: string,
  tokenId: string,
  prefix = "",
): Promise<void> {
  await env.DB.prepare(`
    DELETE FROM grants
    WHERE repository_id = ? AND token_id = ? AND prefix = ? AND capability = 'deploy'
  `)
    .bind(repositoryId, tokenId, prefix)
    .run();
}

export async function catalogCounts(): Promise<CatalogCounts> {
  const [directories, files, auditEvents, guards, operations] = await Promise.all([
    countRows("directories"),
    countRows("files"),
    countRows("audit_events"),
    countRows("transaction_guards"),
    countRows("upload_operations"),
  ]);
  return { directories, files, auditEvents, guards, operations };
}

async function countRows(table: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).first<{
    count: number;
  }>();
  return row?.count ?? 0;
}

export async function cleanupCatalog(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM cursor_signing_keys"),
    env.DB.prepare("DELETE FROM transaction_guards"),
    env.DB.prepare("DELETE FROM audit_events"),
    env.DB.prepare("DELETE FROM upload_budget_claims"),
    env.DB.prepare("DELETE FROM upload_budget_buckets"),
    env.DB.prepare("DELETE FROM rate_limit_buckets"),
    env.DB.prepare("DELETE FROM files"),
    env.DB.prepare("DELETE FROM directories"),
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM grants"),
    env.DB.prepare("DELETE FROM upload_operations"),
    env.DB.prepare("DELETE FROM tokens"),
    env.DB.prepare("DELETE FROM repositories"),
    env.DB.prepare("DELETE FROM auth_failure_buckets"),
    env.DB.prepare("DELETE FROM install_state"),
  ]);
}
