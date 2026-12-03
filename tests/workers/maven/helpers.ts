import { env } from "cloudflare:workers";
import type { Hono } from "hono";

import {
  type ApplicationBindings,
  createTokenMaterial,
  type TokenMaterial,
} from "../../../src/application/tokens";

export interface MavenFixture {
  readonly repositoryId: string;
  readonly slug: string;
  readonly token: TokenMaterial;
  readonly tokenRole: "admin" | "service";
}

export interface SeedMavenOptions {
  readonly slug?: string;
  readonly visibility?: "public" | "private";
  readonly status?: "active" | "disabled" | "archived";
  readonly versionPolicy?: "release" | "snapshot" | "mixed";
  readonly allowRedeploy?: boolean;
  readonly tokenRole?: "admin" | "service";
  readonly capabilities?: readonly ("read" | "deploy" | "delete")[];
  readonly grantPrefix?: string;
  readonly expiresAt?: number;
}

export interface AddMavenTokenOptions {
  readonly tokenRole?: "admin" | "service";
  readonly capabilities?: readonly ("read" | "deploy" | "delete")[];
  readonly grantPrefix?: string;
}

export async function cleanupMaven(): Promise<void> {
  const objects = await env.DB.prepare(`
    SELECT object_key FROM upload_operations
  `).all<{ object_key: string }>();
  if (objects.results.length > 0) {
    await env.R2_ARTIFACTS.delete(objects.results.map((row) => row.object_key));
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM audit_events"),
    env.DB.prepare("DELETE FROM upload_budget_claims"),
    env.DB.prepare("DELETE FROM upload_budget_buckets"),
    env.DB.prepare("DELETE FROM rate_limit_buckets"),
    env.DB.prepare("DELETE FROM auth_failure_buckets"),
    env.DB.prepare("DELETE FROM files"),
    env.DB.prepare("DELETE FROM upload_operations"),
    env.DB.prepare("DELETE FROM directories"),
    env.DB.prepare("DELETE FROM grants"),
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM tokens"),
    env.DB.prepare("DELETE FROM repositories"),
    env.DB.prepare("DELETE FROM install_state"),
    env.DB.prepare("DELETE FROM transaction_guards"),
  ]);
}

export async function seedMaven(options: SeedMavenOptions = {}): Promise<MavenFixture> {
  const repositoryId = crypto.randomUUID();
  const slug = options.slug ?? `maven-${crypto.randomUUID().slice(0, 12)}`;
  const now = Date.now();
  const tokenRole = options.tokenRole ?? "admin";
  const token = await createTokenMaterial();
  await env.DB.prepare(`
    INSERT INTO repositories (
      id, slug, display_name, visibility, version_policy, allow_redeploy,
      status, revision, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `)
    .bind(
      repositoryId,
      slug,
      slug,
      options.visibility ?? "private",
      options.versionPolicy ?? "mixed",
      options.allowRedeploy === true ? 1 : 0,
      options.status ?? "active",
      now,
      now,
    )
    .run();
  await env.DB.prepare(`
    INSERT INTO tokens (
      id, label, secret_hash, role, expires_at, revoked_at, created_at
    ) VALUES (?, 'Maven test token', ?, ?, ?, NULL, ?)
  `)
    .bind(
      token.tokenId,
      token.secretHash,
      tokenRole,
      options.expiresAt ?? now + 60 * 60 * 1_000,
      now,
    )
    .run();
  for (const capability of options.capabilities ?? ["read", "deploy"]) {
    await env.DB.prepare(`
      INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
      VALUES (?, ?, ?, ?, ?)
    `)
      .bind(token.tokenId, repositoryId, options.grantPrefix ?? "", capability, now)
      .run();
  }
  await env.DB.prepare(`
    INSERT INTO directories (repository_id, path, parent_path, name, created_at)
    VALUES (?, '', NULL, '', ?)
  `)
    .bind(repositoryId, now)
    .run();
  return { repositoryId, slug, token, tokenRole };
}

export async function addMavenToken(
  repositoryId: string,
  options: AddMavenTokenOptions = {},
): Promise<TokenMaterial> {
  const token = await createTokenMaterial();
  const now = Date.now();
  await env.DB.prepare(`
    INSERT INTO tokens (
      id, label, secret_hash, role, expires_at, revoked_at, created_at
    ) VALUES (?, 'Additional Maven token', ?, ?, ?, NULL, ?)
  `)
    .bind(
      token.tokenId,
      token.secretHash,
      options.tokenRole ?? "service",
      now + 60 * 60 * 1_000,
      now,
    )
    .run();
  for (const capability of options.capabilities ?? []) {
    await env.DB.prepare(`
      INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
      VALUES (?, ?, ?, ?, ?)
    `)
      .bind(token.tokenId, repositoryId, options.grantPrefix ?? "", capability, now)
      .run();
  }
  return token;
}

export function authorization(fixture: MavenFixture): string {
  return `Bearer ${fixture.token.tokenId}.${fixture.token.secret}`;
}

export function mavenUrl(fixture: MavenFixture, path: string): string {
  return `https://maven.test/maven/${fixture.slug}/${path}`;
}

export function mavenRepositoryUrl(fixture: MavenFixture, trailingSlash = false): string {
  return `https://maven.test/maven/${fixture.slug}${trailingSlash ? "/" : ""}`;
}

export function requestUrl(
  app: Hono<{ Bindings: ApplicationBindings }>,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  return Promise.resolve(app.request(url, init, env));
}

export function mavenRequest(
  app: Hono<{ Bindings: ApplicationBindings }>,
  fixture: MavenFixture,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return Promise.resolve(app.request(mavenUrl(fixture, path), init, env));
}

export async function uploadBytes(
  app: Hono<{ Bindings: ApplicationBindings }>,
  fixture: MavenFixture,
  path: string,
  bytes: Uint8Array,
  headers: HeadersInit = {},
): Promise<Response> {
  return mavenRequest(app, fixture, path, {
    method: "PUT",
    headers: {
      Authorization: authorization(fixture),
      ...headers,
    },
    body: bytes,
  });
}

export async function readResponseBytes(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}

export function oversizedOpenStream(bytes: Uint8Array): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancelled: boolean;
} {
  let sent = false;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(bytes);
        }
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    get cancelled() {
      return cancelled;
    },
  };
}
