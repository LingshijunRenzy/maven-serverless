import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { createApplication } from "../../../src/index";
import { cleanupMaven, requestUrl, seedMaven, uploadBytes } from "../maven/helpers";

const origin = "http://127.0.0.1:8787";

interface BrowserSession {
  readonly cookie: string;
  readonly csrfToken: string;
}

async function login(
  app: ReturnType<typeof createApplication>,
  token: { readonly tokenId: string; readonly secret: string },
): Promise<BrowserSession> {
  const response = await requestUrl(app, "https://maven.test/api/v1/session", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ tokenId: token.tokenId, secret: token.secret }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const session = (await response.json()) as { readonly csrfToken: string };
  const setCookie = response.headers.get("Set-Cookie");
  expect(setCookie).not.toBeNull();
  return {
    cookie: setCookie?.split(";", 1)[0] ?? "",
    csrfToken: session.csrfToken,
  };
}

async function insertGrant(
  tokenId: string,
  repositoryId: string,
  prefix: string,
  capability: "read" | "deploy" | "delete",
): Promise<void> {
  await env.DB.prepare(`
    INSERT INTO grants (token_id, repository_id, prefix, capability, created_at)
    VALUES (?, ?, ?, ?, ?)
  `)
    .bind(tokenId, repositoryId, prefix, capability, Date.now())
    .run();
}

async function insertRepositories(count: number): Promise<void> {
  const now = Date.now();
  const statements = Array.from({ length: count }, (_, index) => {
    const slug = `pagination-${String(index).padStart(3, "0")}`;
    return env.DB.prepare(`
      INSERT INTO repositories (
        id, slug, display_name, visibility, version_policy, allow_redeploy,
        status, revision, created_at, updated_at
      ) VALUES (?, ?, ?, 'private', 'mixed', 0, 'active', 1, ?, ?)
    `).bind(crypto.randomUUID(), slug, slug, now, now);
  });
  await env.DB.batch(statements);
}

function nextRepositoryCursor(html: string): string | null {
  const match = /data-next-cursor="([A-Za-z0-9_.-]+)"/u.exec(html);
  return match?.[1] ?? null;
}

describe("CP10 management SSR and browser identity boundaries", { concurrent: false }, () => {
  afterEach(cleanupMaven);

  it("renders repository, token, and audit controls only for an administrator session", async () => {
    const fixture = await seedMaven({ visibility: "private", versionPolicy: "mixed" });
    const app = createApplication();
    const filePath = "com/acme/ui/1.0.0/ui-1.0.0.jar";
    expect((await uploadBytes(app, fixture, filePath, new Uint8Array([1, 2, 3]))).status).toBe(201);
    const session = await login(app, fixture.token);
    const headers = { Cookie: session.cookie };

    const repositories = await requestUrl(app, "https://maven.test/admin/repositories", {
      headers,
    });
    expect(repositories.status).toBe(200);
    const repositoryHtml = await repositories.text();
    expect(repositoryHtml).toContain("data-repository-form");
    expect(repositoryHtml).toContain("data-repository-save-form");
    expect(repositoryHtml).toContain(fixture.slug);
    expect(repositoryHtml).toContain('name="revision"');
    expect(repositoryHtml).toContain('class="card-heading"');
    expect(repositoryHtml).toContain('class="form-check-row"');
    expect(repositoryHtml).toContain('class="manage-row-identity"');
    expect(repositoryHtml).not.toContain('<p class="eyebrow">Administration</p>');

    const tokens = await requestUrl(app, "https://maven.test/admin/tokens", { headers });
    expect(tokens.status).toBe(200);
    const tokenHtml = await tokens.text();
    expect(tokenHtml).toContain("data-token-form");
    expect(tokenHtml).toContain("data-token-grant-read");
    expect(tokenHtml).toContain("data-token-grant-write");
    expect(tokenHtml).toContain('id="token-id-custom"');
    expect(tokenHtml).toContain('id="token-tag"');
    expect(tokenHtml).not.toContain("data-token-grant-capability");
    expect(tokenHtml).toContain("data-token-revoke");
    expect(tokenHtml).toContain(fixture.token.tokenId);
    expect(tokenHtml).not.toContain(fixture.token.secret);
    expect(tokenHtml).toContain('<th scope="col">Token ID</th>');
    expect(tokenHtml).toContain('<th scope="col">Tag</th>');
    expect(tokenHtml).toContain('<th scope="col">Status</th>');
    expect(tokenHtml).toContain("<td>active</td>");
    expect(tokenHtml).not.toContain('class="badge">active');
    expect(tokenHtml).not.toContain('<p class="eyebrow">Administration</p>');

    const audit = await requestUrl(app, "https://maven.test/admin/audit", { headers });
    expect(audit.status).toBe(200);
    const auditHtml = await audit.text();
    expect(auditHtml).toContain("data-audit-event");
    expect(auditHtml).not.toContain('<p class="eyebrow">Administration</p>');

    const upload = await requestUrl(app, "https://maven.test/upload", { headers });
    expect(upload.status).toBe(200);
    const uploadHtml = await upload.text();
    expect(uploadHtml).toContain("data-upload-form");
    expect(uploadHtml).toContain(fixture.slug);
  });

  it("shows an existing deploy-only token accurately without expanding its grants", async () => {
    const fixture = await seedMaven({ visibility: "private", versionPolicy: "mixed" });
    const app = createApplication();
    const session = await login(app, fixture.token);
    const response = await requestUrl(app, "https://maven.test/api/v1/tokens", {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${fixture.token.tokenId}:${fixture.token.secret}`)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tag: "Existing publisher",
        role: "service",
        grants: [{ repositoryId: fixture.repositoryId, prefix: "com/acme", capability: "deploy" }],
      }),
    });
    expect(response.status).toBe(201);
    const issued = (await response.json()) as { token: { grants: { capability: string }[] } };
    expect(issued.token.grants.map((grant) => grant.capability)).toEqual(["deploy"]);
    const page = await requestUrl(app, "https://maven.test/admin/tokens", {
      headers: { Cookie: session.cookie },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Publish only");
  });

  it("paginates management and includes later repositories in token grants", async () => {
    const fixture = await seedMaven({
      slug: "zzzz-later-repository",
      visibility: "private",
      versionPolicy: "mixed",
    });
    await insertRepositories(100);
    const app = createApplication();
    const session = await login(app, fixture.token);
    const headers = { Cookie: session.cookie };

    const firstPageResponse = await requestUrl(app, "https://maven.test/admin/repositories", {
      headers,
    });
    expect(firstPageResponse.status).toBe(200);
    const firstPageHtml = await firstPageResponse.text();
    expect(firstPageHtml).toContain('class="table-scroll manage-table"');
    expect(firstPageHtml).toContain('aria-label="Repository settings table"');
    expect(firstPageHtml).toContain('tabindex="0"');
    expect(firstPageHtml).not.toContain(fixture.slug);
    const cursor = nextRepositoryCursor(firstPageHtml);
    expect(cursor).not.toBeNull();

    const secondPageResponse = await requestUrl(
      app,
      `https://maven.test/admin/repositories?cursor=${encodeURIComponent(cursor ?? "")}`,
      { headers },
    );
    expect(secondPageResponse.status).toBe(200);
    const secondPageHtml = await secondPageResponse.text();
    expect(secondPageHtml).toContain(fixture.slug);
    expect(secondPageHtml).toContain(`data-repository-id="${fixture.repositoryId}"`);
    expect(secondPageHtml).toContain("data-repository-save-form");
    expect(secondPageHtml).toContain("Save changes");

    const patch = await requestUrl(
      app,
      `https://maven.test/api/v1/repositories/${fixture.repositoryId}`,
      {
        method: "PATCH",
        headers: {
          ...headers,
          Origin: origin,
          "X-CSRF-Token": session.csrfToken,
          "Content-Type": "application/json",
          "If-Match": '"repo-r1"',
        },
        body: JSON.stringify({ visibility: "public" }),
      },
    );
    expect(patch.status, await patch.clone().text()).toBe(200);
    expect(await patch.json()).toMatchObject({
      id: fixture.repositoryId,
      visibility: "public",
      revision: 2,
    });

    const tokenPageResponse = await requestUrl(app, "https://maven.test/admin/tokens", {
      headers,
    });
    expect(tokenPageResponse.status).toBe(200);
    const tokenPageHtml = await tokenPageResponse.text();
    expect(tokenPageHtml).toContain('class="table-scroll manage-table"');
    expect(tokenPageHtml).toContain('aria-label="Issued token settings table"');
    expect(tokenPageHtml).toContain('tabindex="0"');
    expect(tokenPageHtml).toContain(`value="${fixture.repositoryId}"`);
    expect(tokenPageHtml).toContain(fixture.slug);

    const issue = await requestUrl(app, "https://maven.test/api/v1/tokens", {
      method: "POST",
      headers: {
        ...headers,
        Origin: origin,
        "X-CSRF-Token": session.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tag: "Later repository reader",
        role: "service",
        expiresIn: 3,
        expiresUnit: "month",
        grants: [
          {
            repositoryId: fixture.repositoryId,
            prefix: "com/acme",
            capability: "read",
          },
        ],
      }),
    });
    expect(issue.status, await issue.clone().text()).toBe(201);
    expect(await issue.json()).toMatchObject({
      token: {
        role: "service",
        grants: [
          {
            repositoryId: fixture.repositoryId,
            prefix: "com/acme",
            capability: "read",
          },
        ],
      },
    });
  });

  it("keeps disabled repositories out of management sidebars while retaining them in the repository table", async () => {
    const fixture = await seedMaven({
      slug: "disabled-sidebar-repository",
      visibility: "private",
      versionPolicy: "mixed",
    });
    await env.DB.prepare("UPDATE repositories SET status = 'disabled' WHERE id = ?")
      .bind(fixture.repositoryId)
      .run();
    const app = createApplication();
    const session = await login(app, fixture.token);
    for (const path of ["/admin/repositories", "/admin/tokens", "/admin/audit"]) {
      const response = await requestUrl(app, `https://maven.test${path}`, {
        headers: { Cookie: session.cookie },
      });
      expect(response.status, path).toBe(200);
      const html = await response.text();
      const sidebar = html
        .split(
          '<section class="sidebar-section" aria-labelledby="sidebar-repositories-heading">',
        )[1]
        ?.split("</section>", 1)[0];
      expect(sidebar, path).not.toContain(fixture.slug);
      if (path === "/admin/repositories") {
        expect(html).toContain(fixture.slug);
        expect(html).toContain('<option value="disabled" selected="">disabled</option>');
      }
      if (path === "/admin/tokens") {
        expect(html).toContain(fixture.slug);
      }
    }
  });

  it("lists only upload-eligible repositories for a read/deploy service", async () => {
    const fixture = await seedMaven({
      visibility: "private",
      versionPolicy: "mixed",
      tokenRole: "service",
      capabilities: ["read", "deploy"],
      grantPrefix: "com/acme",
    });
    const publicDeployOnly = await seedMaven({
      visibility: "public",
      versionPolicy: "mixed",
      tokenRole: "service",
      capabilities: ["deploy"],
      grantPrefix: "",
    });
    const app = createApplication();
    expect(
      (await uploadBytes(app, fixture, "com/acme/demo/1.0.0/demo-1.0.0.jar", new Uint8Array([1])))
        .status,
    ).toBe(201);
    const session = await login(app, fixture.token);
    const headers = { Cookie: session.cookie };

    const upload = await requestUrl(app, "https://maven.test/upload", { headers });
    expect(upload.status).toBe(200);
    const uploadHtml = await upload.text();
    expect(uploadHtml).toContain("data-upload-form");
    expect(uploadHtml).toContain(fixture.slug);
    expect(uploadHtml).not.toContain(publicDeployOnly.slug);
    expect(uploadHtml).toContain("data-upload-path");

    const browse = await requestUrl(app, `https://maven.test/browse/${fixture.slug}/`, { headers });
    expect(browse.status).toBe(200);
    const browseHtml = await browse.text();
    expect(browseHtml).toContain("data-upload-open");
    expect(browseHtml).toContain("data-upload-dialog");
    expect(browseHtml).toContain(`data-upload-repository="${fixture.slug}"`);
    expect(browseHtml).toContain(`data-repository-id="${fixture.repositoryId}" selected`);
    expect(browseHtml).not.toContain('href="/upload"');

    const nestedBrowse = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/com/acme/`,
      { headers },
    );
    expect(nestedBrowse.status).toBe(200);
    expect(await nestedBrowse.text()).toContain("data-upload-open");

    const denied = await requestUrl(app, "https://maven.test/admin/tokens", { headers });
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain("data-token-form");

    const invalidAuthorization = await requestUrl(app, "https://maven.test/upload", {
      headers: {
        Authorization: "Bearer invalid.invalid",
        Cookie: session.cookie,
      },
    });
    expect(invalidAuthorization.status).toBe(401);
  });

  it("allows upload when one read/deploy prefix is an ancestor of the other", async () => {
    const fixture = await seedMaven({
      visibility: "private",
      versionPolicy: "mixed",
      tokenRole: "service",
      capabilities: ["read"],
      grantPrefix: "com/acme",
    });
    await insertGrant(fixture.token.tokenId, fixture.repositoryId, "com/acme/demo", "deploy");
    const app = createApplication();
    const session = await login(app, fixture.token);

    const upload = await requestUrl(app, "https://maven.test/upload", {
      headers: { Cookie: session.cookie },
    });
    expect(upload.status).toBe(200);
    const uploadHtml = await upload.text();
    expect(uploadHtml).toContain("data-upload-form");
    expect(uploadHtml).toContain(fixture.slug);
  });

  const denialCases = [
    ["read-only", "read", "private"],
    ["deploy-only", "deploy", "public"],
  ] as const;
  for (const [label, capability, visibility] of denialCases) {
    it(`denies ${label} service tokens access to upload`, async () => {
      const fixture = await seedMaven({
        visibility,
        versionPolicy: "mixed",
        tokenRole: "service",
        capabilities: [capability],
        grantPrefix: "",
      });
      const app = createApplication();
      const session = await login(app, fixture.token);

      const upload = await requestUrl(app, "https://maven.test/upload", {
        headers: { Cookie: session.cookie },
      });
      expect(upload.status).toBe(403);
      expect(await upload.text()).not.toContain("data-upload-form");

      const browse = await requestUrl(app, `https://maven.test/browse/${fixture.slug}/`, {
        headers: { Cookie: session.cookie },
      });
      expect(browse.status).toBe(200);
      expect(await browse.text()).not.toContain("data-upload-open");
    });
  }

  it("denies upload when read and deploy grants use disjoint sibling prefixes", async () => {
    const fixture = await seedMaven({
      visibility: "private",
      versionPolicy: "mixed",
      tokenRole: "service",
      capabilities: ["read"],
      grantPrefix: "com/acme",
    });
    await insertGrant(fixture.token.tokenId, fixture.repositoryId, "com/acmecorp", "deploy");
    const app = createApplication();
    const session = await login(app, fixture.token);

    const upload = await requestUrl(app, "https://maven.test/upload", {
      headers: { Cookie: session.cookie },
    });
    expect(upload.status).toBe(403);
    expect(await upload.text()).not.toContain("data-upload-form");
  });
});
