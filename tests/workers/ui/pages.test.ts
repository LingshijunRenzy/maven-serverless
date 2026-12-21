import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { createApplication } from "../../../src/index";
import {
  addMavenToken,
  authorization,
  cleanupMaven,
  mavenRequest,
  readResponseBytes,
  requestUrl,
  seedMaven,
  uploadBytes,
} from "../maven/helpers";

function expectExpiredLocalSessionCookie(response: Response): void {
  expect(response.headers.get("Set-Cookie")).toBe(
    "maven_session_dev=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
  );
}

describe("CP09 server-rendered browse pages", { concurrent: false }, () => {
  afterEach(cleanupMaven);

  it("offers file deletion only for identities with read and delete access", async () => {
    const fixture = await seedMaven({ visibility: "private", versionPolicy: "mixed" });
    const app = createApplication();
    const filePath = "com/acme/demo/1.0.0/demo-1.0.0.jar";
    const bytes = new TextEncoder().encode("delete permission fixture");
    expect((await uploadBytes(app, fixture, filePath, bytes)).status).toBe(201);

    const readDelete = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read", "delete"],
      grantPrefix: "com/acme",
    });
    const readOnly = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read"],
      grantPrefix: "com/acme",
    });
    const deleteOnly = await addMavenToken(fixture.repositoryId, {
      capabilities: ["delete"],
      grantPrefix: "com/acme",
    });
    const expectedEtag = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");

    const pageUrl = `https://maven.test/browse/${fixture.slug}/${filePath}`;
    const adminHtml = await (
      await requestUrl(app, pageUrl, {
        headers: { Authorization: authorization(fixture) },
      })
    ).text();
    expect(adminHtml).toContain("data-delete-file");
    expect(adminHtml).toMatch(new RegExp(`data-delete-path="[^"]*">${filePath}</`, "u"));
    expect(adminHtml).toMatch(
      new RegExp(`data-delete-etag="[^"]*">&quot;${expectedEtag}&quot;</`, "u"),
    );

    const readDeleteHtml = await (
      await requestUrl(app, pageUrl, {
        headers: {
          Authorization: `Bearer ${readDelete.tokenId}.${readDelete.secret}`,
        },
      })
    ).text();
    expect(readDeleteHtml).toContain("data-delete-file");

    for (const token of [readOnly, deleteOnly]) {
      const response = await requestUrl(app, pageUrl, {
        headers: {
          Authorization: `Bearer ${token.tokenId}.${token.secret}`,
        },
      });
      if (token === deleteOnly) {
        expect(response.status).toBe(404);
      } else {
        expect(response.status).toBe(200);
        expect(await response.text()).not.toContain("data-delete-file");
      }
    }

    const directoryUrl = `https://maven.test/browse/${fixture.slug}/com/acme/demo/1.0.0/`;
    const expectDirectoryDeleteControl = async (
      headers: Readonly<Record<string, string>>,
      expected: boolean,
    ): Promise<void> => {
      const response = await requestUrl(app, directoryUrl, { headers });
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("demo-1.0.0.jar");
      if (expected) {
        expect(html).toContain("data-delete-entry");
        expect(html).toContain('aria-label="Delete demo-1.0.0.jar"');
        expect(html).toContain(`data-delete-entry-path="${filePath}"`);
        expect(html).toContain(`data-delete-entry-etag="&quot;${expectedEtag}&quot;"`);
        expect(html).toContain('<th scope="col">Actions</th>');
      } else {
        expect(html).not.toContain("data-delete-entry");
        expect(html).not.toContain('<th scope="col">Actions</th>');
      }
    };

    await expectDirectoryDeleteControl({ Authorization: authorization(fixture) }, true);
    await expectDirectoryDeleteControl(
      { Authorization: `Bearer ${readDelete.tokenId}.${readDelete.secret}` },
      true,
    );
    await expectDirectoryDeleteControl(
      { Authorization: `Bearer ${readOnly.tokenId}.${readOnly.secret}` },
      false,
    );

    const folderUrl = `https://maven.test/browse/${fixture.slug}/com/acme/demo/`;
    const expectFolderDeleteControl = async (
      headers: Readonly<Record<string, string>>,
      expected: boolean,
    ): Promise<void> => {
      const response = await requestUrl(app, folderUrl, { headers });
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("1.0.0");
      if (expected) {
        expect(html).toContain("data-delete-directory");
        expect(html).toContain('aria-label="Delete folder 1.0.0"');
        expect(html).toContain('data-delete-directory-path="com/acme/demo/1.0.0"');
        expect(html).toMatch(/data-delete-directory-etag="&quot;dir-r[1-9][0-9]*-[0-9]+&quot;"/u);
        expect(html).toContain("Delete this directory and all of its contents?");
        expect(html).toContain('<th scope="col">Actions</th>');
      } else {
        expect(html).not.toContain("data-delete-directory");
        expect(html).not.toContain('<th scope="col">Actions</th>');
      }
    };

    await expectFolderDeleteControl({ Authorization: authorization(fixture) }, true);
    await expectFolderDeleteControl(
      { Authorization: `Bearer ${readDelete.tokenId}.${readDelete.secret}` },
      true,
    );
    await expectFolderDeleteControl(
      { Authorization: `Bearer ${readOnly.tokenId}.${readOnly.secret}` },
      false,
    );
  });

  it("renders visible repositories, file details, base-version snippets, and hashed assets", async () => {
    const fixture = await seedMaven({ visibility: "public", versionPolicy: "mixed" });
    const app = createApplication();
    const filePath = "com/acme/demo/1.0-SNAPSHOT/demo-1.0-SNAPSHOT.jar";
    const bytes = new TextEncoder().encode("public snapshot artifact");
    expect((await uploadBytes(app, fixture, filePath, bytes)).status).toBe(201);

    const home = await requestUrl(app, "https://maven.test/");
    expect(home.status).toBe(200);
    expect(home.headers.get("Cache-Control")).toBe("no-store");
    expect(home.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    const homeHtml = await home.text();
    expect(homeHtml).toContain(fixture.slug);
    expect(homeHtml).toContain(`/browse/${fixture.slug}/`);
    expect(homeHtml).toContain('class="repository-card"');
    expect(homeHtml).not.toContain("workspace-status-bar");

    const publicBrowse = await requestUrl(app, `https://maven.test/browse/${fixture.slug}/`);
    expect(publicBrowse.status).toBe(200);
    const publicBrowseHtml = await publicBrowse.text();
    expect(publicBrowseHtml).not.toContain("No credentials are required");
    expect(publicBrowseHtml).not.toContain("workspace-status-bar");

    const customized = await app.request(
      "https://maven.test/",
      {},
      {
        ...env,
        SITE_TITLE: "Acme Maven",
        SITE_SUBTITLE: "Internal artifacts for platform teams",
        SITE_LINK: "https://example.com/platform",
        SITE_ICON: "https://cdn.example.com/acme.svg",
        SITE_BRAND_COLOR: "#AABBCC",
        SITE_FOOTER: "Acme artifact service",
      },
    );
    expect(customized.status).toBe(200);
    expect(customized.headers.get("Content-Security-Policy")).toContain(
      "img-src 'self' data: https:",
    );
    const customizedHtml = await customized.text();
    expect(customizedHtml).toContain("Acme artifact service");
    expect(customizedHtml).toContain("<title>Repositories · Acme Maven</title>");
    expect(customizedHtml).toContain('href="/_site/theme.css"');
    const headerHtml = /<header class="site-header">([\s\S]*?)<\/header>/u.exec(
      customizedHtml,
    )?.[1];
    expect(headerHtml).toBeDefined();
    expect(headerHtml).toContain("data-session-sign-in");
    expect(headerHtml).toContain("data-session-sign-out");
    expect(headerHtml).toContain("data-theme-toggle");
    expect(headerHtml).toContain("Acme Maven");
    expect(headerHtml).toContain("Internal artifacts for platform teams");
    expect(headerHtml).toContain("https://example.com/platform");
    expect(headerHtml).not.toContain("Primary navigation");

    const hiddenFooter = await app.request("https://maven.test/", {}, { ...env, SITE_FOOTER: "" });
    expect(hiddenFooter.status).toBe(200);
    expect(await hiddenFooter.text()).not.toContain('<footer class="site-footer">');

    const mainHtml =
      /<main id="main-content"[^>]*>([\s\S]*?)<\/main>/u.exec(customizedHtml)?.[1] ?? "";
    expect(mainHtml).not.toBe("");
    expect(mainHtml).not.toContain('class="site-identity"');
    expect(mainHtml).toContain("All repositories");
    expect(mainHtml).toContain('class="sidebar-repository-list"');
    expect(mainHtml).not.toContain("Private Maven repository");
    expect(mainHtml).not.toContain("Internal artifacts for platform teams");
    expect(mainHtml).not.toContain('href="https://example.com/platform"');
    expect(mainHtml).not.toContain('src="https://cdn.example.com/acme.svg"');
    expect(mainHtml).toContain('class="workspace-navigation"');
    expect(mainHtml).toContain("data-workspace-content");
    expect(mainHtml).not.toContain("Artifact hosting");
    expect(mainHtml).not.toContain("section-heading");
    expect(mainHtml).not.toContain("data-code-tabs");
    expect(mainHtml).not.toContain("quickstart-panel");
    expect(mainHtml).not.toContain('href="/upload"');
    expect(mainHtml.indexOf('class="site-identity"')).toBeLessThan(
      mainHtml.indexOf('class="workspace-navigation"'),
    );
    expect(mainHtml.indexOf('class="workspace-navigation"')).toBeLessThan(
      mainHtml.indexOf('class="tab-content"'),
    );

    const customTheme = await app.request(
      "https://maven.test/_site/theme.css",
      {},
      { ...env, SITE_BRAND_COLOR: "#AABBCC" },
    );
    expect(customTheme.status).toBe(200);
    expect(customTheme.headers.get("Content-Type")).toMatch(/^text\/css; charset=UTF-8$/u);
    expect(customTheme.headers.get("Cache-Control")).toBe("no-store");
    const customThemeCss = await customTheme.text();
    expect(customThemeCss).toContain("--brand-color: #aabbcc;");
    expect(customThemeCss).toContain(':root[data-theme="dark"]');
    expect(customThemeCss).not.toContain("AABBCC");

    const directory = await requestUrl(app, `https://maven.test/browse/${fixture.slug}/com/acme/`);
    expect(directory.status).toBe(200);
    expect(directory.headers.get("Cache-Control")).toBe("no-store");
    const directoryHtml = await directory.text();
    expect(directoryHtml).toContain("demo");
    expect(directoryHtml).toContain('class="site-identity"');
    expect(directoryHtml).toContain('class="workspace-navigation"');
    expect(directoryHtml).toContain('data-content-navigation="true"');
    expect(directoryHtml).not.toContain('class="repository-list"');
    expect(directoryHtml).toContain("data-code-tabs");
    expect(directoryHtml).toContain('data-code-tab="groovy"');
    expect(directoryHtml).toContain('data-code-tab="kotlin"');
    expect(directoryHtml).not.toContain("No credentials are required");
    expect(directoryHtml).toContain('<th scope="col">Last Changed</th>');
    expect(directoryHtml).not.toContain("data-delete-entry");
    expect(directoryHtml).not.toContain("data-delete-directory");
    expect(directoryHtml).not.toContain('<th scope="col">Actions</th>');
    expect(directoryHtml).toContain("data-local-time=");
    expect(directoryHtml).toMatch(/>\s*\.\.\s*<\/a>/u);
    expect(directoryHtml).not.toContain("Up one level");
    expect(directoryHtml).toContain('<nav aria-label="Breadcrumb" class="breadcrumbs">');
    expect(directoryHtml).toMatch(/<a href="\/" data-content-navigation="true">Repositories<\/a>/u);
    expect(directoryHtml).toContain('<svg class="lucide-icon entry-icon"');
    expect(directoryHtml).not.toContain("▸");
    expect(directoryHtml).toContain(
      `<a href="/browse/${fixture.slug}/" data-content-navigation="true">${fixture.slug}</a>`,
    );

    const artifactDirectory = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/com/acme/demo/1.0-SNAPSHOT/`,
    );
    expect(artifactDirectory.status).toBe(200);
    const artifactDirectoryHtml = await artifactDirectory.text();
    expect(artifactDirectoryHtml).toContain("data-code-tabs");
    expect(artifactDirectoryHtml).toContain("&lt;groupId&gt;com.acme&lt;/groupId&gt;");
    expect(artifactDirectoryHtml).toContain("&lt;artifactId&gt;demo&lt;/artifactId&gt;");
    expect(artifactDirectoryHtml).toContain("&lt;version&gt;1.0-SNAPSHOT&lt;/version&gt;");
    expect(artifactDirectoryHtml).toContain(
      "implementation(&quot;com.acme:demo:1.0-SNAPSHOT&quot;)",
    );

    const file = await requestUrl(app, `https://maven.test/browse/${fixture.slug}/${filePath}`);
    expect(file.status).toBe(200);
    const fileHtml = await file.text();
    expect(fileHtml).toContain("demo-1.0-SNAPSHOT.jar");
    expect(fileHtml).toContain("&lt;version&gt;1.0-SNAPSHOT&lt;/version&gt;");
    expect(fileHtml).not.toContain("MAVEN_REPO_TOKEN_ID");
    expect(fileHtml).not.toContain("MAVEN_REPO_SECRET");
    expect(fileHtml).toContain('class="home-workspace file-workspace"');
    expect(fileHtml).toContain('class="repository-directory details-panel"');
    expect(fileHtml).toContain('<dl class="detail-list">');
    expect(fileHtml).toContain('<span aria-current="page">demo-1.0-SNAPSHOT.jar</span>');
    const repositorySnippet = /<code id="maven-import-code">([\s\S]*?)<\/code>/u.exec(
      fileHtml,
    )?.[1];
    expect(repositorySnippet).toBeDefined();
    expect(repositorySnippet).not.toContain("&lt;servers&gt;");
    expect(fileHtml).not.toContain('id="maven-settings-code"');
    expect(fileHtml).toContain('id="groovy-import-code"');
    expect(fileHtml).toContain('id="kotlin-import-code"');
    expect(fileHtml).not.toContain("BasicAuthentication");
    expect(fileHtml).not.toContain(fixture.token.secret);

    const scripts = [...fileHtml.matchAll(/<script[^>]+src="([^"]+)"/gu)]
      .map((match) => match[1])
      .filter((asset): asset is string => asset !== undefined);
    const styles = [...fileHtml.matchAll(/<link[^>]+href="([^"]+)"/gu)]
      .map((match) => match[1])
      .filter((asset): asset is string => asset !== undefined);
    expect(scripts.some((asset) => /^\/assets\/index-[A-Za-z0-9_-]+\.js$/u.test(asset))).toBe(true);
    expect(styles.some((asset) => /^\/assets\/index-[A-Za-z0-9_-]+\.css$/u.test(asset))).toBe(true);
    for (const asset of [...scripts, ...styles]) {
      const response = await requestUrl(app, `https://maven.test${asset}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }

    expect(
      (
        await uploadBytes(
          app,
          fixture,
          "com/acme/demo/maven-metadata.xml",
          new TextEncoder().encode(
            "<metadata><groupId>com.acme</groupId><artifactId>demo</artifactId><versioning><release>1.0-SNAPSHOT</release></versioning></metadata>",
          ),
        )
      ).status,
    ).toBe(201);
    const metadataPage = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/com/acme/demo/maven-metadata.xml`,
    );
    expect(metadataPage.status).toBe(200);
    const metadataHtml = await metadataPage.text();
    expect(metadataHtml).toContain("implementation(&quot;com.acme:demo:1.0-SNAPSHOT&quot;)");
    expect(metadataHtml).not.toContain("implementation(&quot;com.example:demo:1.0.0&quot;)");

    const xmlSensitivePath = "com/acme&labs/demo/1.0.0/demo-1.0.0.jar";
    expect((await uploadBytes(app, fixture, xmlSensitivePath, new Uint8Array([9]))).status).toBe(
      201,
    );
    const xmlSensitive = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/com/acme%26labs/demo/1.0.0/demo-1.0.0.jar`,
    );
    expect(xmlSensitive.status).toBe(200);
    expect(await xmlSensitive.text()).toContain(
      "&lt;groupId&gt;com.acme&amp;amp;labs&lt;/groupId&gt;",
    );
  });

  it("keeps scoped browse private, fails invalid Authorization closed, and escapes file names", async () => {
    const fixture = await seedMaven({ visibility: "private", versionPolicy: "mixed" });
    const scopedToken = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read"],
      grantPrefix: "com/acme",
    });
    const app = createApplication();
    const allowedPath = "com/acme/demo/1.0.0/demo-1.0.0.jar";
    const siblingPath = "com/acmecorp/private/1.0.0/secret.jar";
    const xssPath = "com/acme/demo/1.0.0/<img src=x onerror=alert(1)>.jar";
    const classifierPath = "com/acme/demo/1.0.0/demo-1.0.0-linux-x86_64.jar";
    expect((await uploadBytes(app, fixture, allowedPath, new Uint8Array([1]))).status).toBe(201);
    expect((await uploadBytes(app, fixture, siblingPath, new Uint8Array([2]))).status).toBe(201);
    expect((await uploadBytes(app, fixture, xssPath, new Uint8Array([3]))).status).toBe(201);
    expect((await uploadBytes(app, fixture, classifierPath, new Uint8Array([4]))).status).toBe(201);

    const headers = { Authorization: `Bearer ${scopedToken.tokenId}.${scopedToken.secret}` };
    const page = await requestUrl(app, `https://maven.test/browse/${fixture.slug}/com/`, {
      headers,
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("acme");
    expect(html).not.toContain("acmecorp");
    expect(html).not.toContain("secret.jar");

    const invalidAuthorization = await requestUrl(app, "https://maven.test/", {
      headers: { Authorization: "Bearer invalid.invalid" },
    });
    expect(invalidAuthorization.status).toBe(401);

    const unsafeName = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/com/acme/demo/1.0.0/%3Cimg%20src=x%20onerror=alert(1)%3E.jar`,
      { headers },
    );
    expect(unsafeName.status).toBe(200);
    const unsafeHtml = await unsafeName.text();
    expect(unsafeHtml).not.toContain('<img src="x" onerror=');
    expect(unsafeHtml).toContain("&lt;img");

    const classifier = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/${classifierPath}`,
      { headers },
    );
    expect(classifier.status).toBe(200);
    const classifierHtml = await classifier.text();
    expect(classifierHtml).toContain("dependency coordinate could not be inferred safely");

    const allowedFile = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/${allowedPath}`,
      { headers },
    );
    expect(allowedFile.status).toBe(200);
    const allowedFileHtml = await allowedFile.text();
    expect(allowedFileHtml).toContain('id="maven-settings-code"');
    expect(allowedFileHtml).toContain("MAVEN_REPO_TOKEN_ID");
    expect(allowedFileHtml).toContain("MAVEN_REPO_SECRET");
    expect(allowedFileHtml).toContain("BasicAuthentication");
    expect(allowedFileHtml).not.toContain(scopedToken.secret);

    const missingMaven = await mavenRequest(app, fixture, "com/acme/missing/1.0/not-found.jar", {
      headers,
    });
    expect(missingMaven.status).toBe(404);
    expect(missingMaven.headers.get("Content-Type")).toMatch(/^text\/plain/u);
    expect(await missingMaven.text()).not.toContain("<!DOCTYPE html>");
  });

  it("does not expose an ancestor file through a descendant read grant", async () => {
    const fixture = await seedMaven({ visibility: "private", versionPolicy: "mixed" });
    const app = createApplication();
    const parentPrefix = "com/secret/private/1.0";
    const filePath = `${parentPrefix}/private-1.0.jar`;
    const fileBytes = new TextEncoder().encode("private directory projection");
    expect((await uploadBytes(app, fixture, filePath, fileBytes)).status).toBe(201);

    const descendantReader = await addMavenToken(fixture.repositoryId, {
      capabilities: ["read"],
      grantPrefix: `${filePath}/future-child`,
    });
    const headers = {
      Authorization: `Bearer ${descendantReader.tokenId}.${descendantReader.secret}`,
    };

    const ancestorPage = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/com/secret/private/`,
      { headers },
    );
    expect(ancestorPage.status).toBe(200);
    expect(await ancestorPage.text()).toContain("1.0");

    const parentPage = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/${parentPrefix}/`,
      { headers },
    );
    expect(parentPage.status).toBe(200);
    const html = await parentPage.text();
    expect(html).toContain("No visible entries");
    expect(html).not.toContain("private-1.0.jar");

    const filePage = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/${filePath}`,
      { headers },
    );
    expect(filePage.status).toBe(404);
    expect(await filePage.text()).not.toContain("private-1.0.jar");
  });

  it("serves login and setup entry pages without embedding credentials", async () => {
    const app = createApplication();
    for (const path of ["/login", "/setup"]) {
      const response = await requestUrl(app, `https://maven.test${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const html = await response.text();
      expect(html).toContain("<form");
      if (path === "/login") {
        expect(html).toContain('data-login-auto-open="true"');
        expect(html).toContain("<title>Sign in · maven-serverless</title>");
      }
      expect(html).not.toContain("BOOTSTRAP_SECRET=");
      expect(html).not.toContain("localStorage");
    }
  });

  it("navigates revoked browser sessions to login and allows a valid admin to sign in", async () => {
    const fixture = await seedMaven({
      visibility: "private",
      versionPolicy: "mixed",
      tokenRole: "service",
      capabilities: ["read", "deploy"],
      grantPrefix: "com/acme",
    });
    const admin = await addMavenToken(fixture.repositoryId, { tokenRole: "admin" });
    const app = createApplication();
    const origin = "http://127.0.0.1:8787";
    const login = await requestUrl(app, "https://maven.test/api/v1/session", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tokenId: fixture.token.tokenId,
        secret: fixture.token.secret,
      }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("Set-Cookie")?.split(";", 1)[0] ?? "";
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(Date.now(), fixture.token.tokenId)
      .run();

    const navigation = await requestUrl(app, "https://maven.test/upload", {
      headers: { Cookie: cookie },
    });
    expect(navigation.status).toBe(303);
    expect(navigation.headers.get("Location")).toBe("/login");
    expect(navigation.headers.get("Content-Type")).toMatch(/^text\/html/u);
    expect(navigation.headers.get("Cache-Control")).toBe("no-store");
    expect(navigation.headers.get("X-Request-ID")).toMatch(/^req_/u);
    expectExpiredLocalSessionCookie(navigation);
    expect(await navigation.text()).toContain('href="/login"');

    const relogin = await requestUrl(app, "https://maven.test/api/v1/session", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tokenId: admin.tokenId,
        secret: admin.secret,
      }),
    });
    expect(relogin.status).toBe(200);
    const adminCookie = relogin.headers.get("Set-Cookie")?.split(";", 1)[0] ?? "";
    const adminPage = await requestUrl(app, "https://maven.test/admin/repositories", {
      headers: { Cookie: adminCookie },
    });
    expect(adminPage.status).toBe(200);
    expect(await adminPage.text()).toContain("Repository settings");
  });

  it("distinguishes visible empty directories from missing paths", async () => {
    const fixture = await seedMaven({ visibility: "private", versionPolicy: "mixed" });
    const app = createApplication();
    const path = "com/acme/empty/deep/gone.jar";
    const headers = {
      Authorization: `Bearer ${fixture.token.tokenId}.${fixture.token.secret}`,
    };
    expect((await uploadBytes(app, fixture, path, new Uint8Array([1]))).status).toBe(201);
    expect(
      (
        await mavenRequest(app, fixture, path, {
          method: "DELETE",
          headers,
        })
      ).status,
    ).toBe(204);

    const emptyDirectory = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/com/acme/empty/deep/`,
      { headers },
    );
    expect(emptyDirectory.status).toBe(200);
    expect(await emptyDirectory.text()).toContain("No visible entries");

    const missingDirectory = await requestUrl(
      app,
      `https://maven.test/browse/${fixture.slug}/com/acme/missing/`,
      { headers },
    );
    expect(missingDirectory.status).toBe(404);
    expect(await missingDirectory.text()).toContain("Directory not found");
  });

  it("rejects unsafe browser-session Maven uploads before publication and publishes exact bytes", async () => {
    const fixture = await seedMaven({
      visibility: "private",
      versionPolicy: "mixed",
      tokenRole: "service",
      capabilities: ["read", "deploy"],
      grantPrefix: "com/acme",
    });
    const app = createApplication();
    const origin = "http://127.0.0.1:8787";
    const login = await requestUrl(app, "https://maven.test/api/v1/session", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tokenId: fixture.token.tokenId,
        secret: fixture.token.secret,
      }),
    });
    expect(login.status).toBe(200);
    const session = (await login.json()) as { readonly csrfToken: string };
    const cookieHeader = login.headers.get("Set-Cookie");
    expect(cookieHeader).not.toBeNull();
    const cookie = cookieHeader?.split(";", 1)[0] ?? "";
    const path = "com/acme/browser/1.0.0/browser-1.0.0.jar";
    const rejectedBytes = new TextEncoder().encode("must not be published");
    const publishedBytes = new TextEncoder().encode("session uploaded artifact");

    const expectNotPublished = async (message: string): Promise<void> => {
      const file = await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM files WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, path)
        .first<{ count: number }>();
      const operation = await env.DB.prepare(`
        SELECT COUNT(*) AS count FROM upload_operations WHERE repository_id = ? AND path = ?
      `)
        .bind(fixture.repositoryId, path)
        .first<{ count: number }>();
      expect(file?.count, message).toBe(0);
      expect(operation?.count, message).toBe(0);

      const missing = await mavenRequest(app, fixture, path, {
        headers: { Cookie: cookie },
      });
      expect(missing.status, message).toBe(404);
    };

    const invalidAuthorization = await mavenRequest(app, fixture, path, {
      method: "PUT",
      headers: {
        Authorization: "Bearer invalid.invalid",
        Cookie: cookie,
        Origin: origin,
        "X-CSRF-Token": session.csrfToken,
      },
      body: rejectedBytes.slice(),
    });
    expect(invalidAuthorization.status).toBe(401);
    expect(invalidAuthorization.headers.get("Set-Cookie")).toBeNull();
    await expectNotPublished("invalid Authorization");

    const wrongCsrfToken = `${session.csrfToken.startsWith("A") ? "B" : "A"}${session.csrfToken.slice(1)}`;
    const invalidCookieWrites: ReadonlyArray<{
      readonly message: string;
      readonly headers: HeadersInit;
    }> = [
      {
        message: "missing Origin",
        headers: {
          Cookie: cookie,
          "X-CSRF-Token": session.csrfToken,
        },
      },
      {
        message: "wrong Origin",
        headers: {
          Cookie: cookie,
          Origin: "https://evil.example",
          "X-CSRF-Token": session.csrfToken,
        },
      },
      {
        message: "cross-site request",
        headers: {
          Cookie: cookie,
          Origin: origin,
          "Sec-Fetch-Site": "cross-site",
          "X-CSRF-Token": session.csrfToken,
        },
      },
      {
        message: "missing CSRF token",
        headers: {
          Cookie: cookie,
          Origin: origin,
        },
      },
      {
        message: "wrong CSRF token",
        headers: {
          Cookie: cookie,
          Origin: origin,
          "X-CSRF-Token": wrongCsrfToken,
        },
      },
    ];
    for (const invalid of invalidCookieWrites) {
      const rejected = await mavenRequest(app, fixture, path, {
        method: "PUT",
        headers: invalid.headers,
        body: rejectedBytes.slice(),
      });
      expect(rejected.status, invalid.message).toBe(403);
      await expectNotPublished(invalid.message);
    }

    const uploaded = await mavenRequest(app, fixture, path, {
      method: "PUT",
      headers: {
        Cookie: cookie,
        Origin: origin,
        "X-CSRF-Token": session.csrfToken,
      },
      body: publishedBytes,
    });
    expect(uploaded.status).toBe(201);

    const fetched = await mavenRequest(app, fixture, path, {
      headers: { Cookie: cookie },
    });
    expect(fetched.status).toBe(200);
    expect(await readResponseBytes(fetched)).toEqual(publishedBytes);

    const retried = await mavenRequest(app, fixture, path, {
      method: "PUT",
      headers: {
        Cookie: cookie,
        Origin: origin,
        "X-CSRF-Token": session.csrfToken,
      },
      body: publishedBytes,
    });
    expect(retried.status).toBe(204);
    expect(
      await readResponseBytes(
        await mavenRequest(app, fixture, path, {
          headers: { Cookie: cookie },
        }),
      ),
    ).toEqual(publishedBytes);

    const outOfScope = await mavenRequest(app, fixture, "com/acmecorp/demo/1.0/blocked.jar", {
      method: "PUT",
      headers: {
        Cookie: cookie,
        Origin: origin,
        "X-CSRF-Token": session.csrfToken,
      },
      body: publishedBytes,
    });
    expect(outOfScope.status).toBe(403);

    await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE token_id = ?")
      .bind(Date.now(), fixture.token.tokenId)
      .run();
    const expiredRead = await mavenRequest(app, fixture, path, {
      headers: { Cookie: cookie },
    });
    const expiredWrite = await mavenRequest(app, fixture, path, {
      method: "PUT",
      headers: {
        Cookie: cookie,
        Origin: origin,
        "X-CSRF-Token": session.csrfToken,
      },
      body: publishedBytes.slice(),
    });
    expect([expiredRead.status, expiredWrite.status]).toEqual([401, 401]);
    expectExpiredLocalSessionCookie(expiredRead);
    expectExpiredLocalSessionCookie(expiredWrite);

    const relogin = await requestUrl(app, "https://maven.test/api/v1/session", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tokenId: fixture.token.tokenId,
        secret: fixture.token.secret,
      }),
    });
    expect(relogin.status).toBe(200);
    const revokedCookie = relogin.headers.get("Set-Cookie")?.split(";", 1)[0] ?? "";
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ?")
      .bind(Date.now(), fixture.token.tokenId)
      .run();
    const revokedRead = await mavenRequest(app, fixture, path, {
      headers: { Cookie: revokedCookie },
    });
    expect(revokedRead.status).toBe(401);
    expectExpiredLocalSessionCookie(revokedRead);

    const productionMalformed = await app.request(
      `https://maven.test/maven/${fixture.slug}/${path}`,
      {
        headers: {
          Cookie: "__Host-maven_session=malformed",
          "CF-Connecting-IP": "203.0.113.10",
        },
      },
      {
        ...env,
        ENVIRONMENT: "production",
        APP_ORIGIN: "https://maven.test",
        HSTS_MAX_AGE_SECONDS: "31536000",
      },
    );
    expect(productionMalformed.status).toBe(401);
    expect(productionMalformed.headers.get("Set-Cookie")).toBe(
      "__Host-maven_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure",
    );
  });
});
