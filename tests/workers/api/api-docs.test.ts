import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { createApplication } from "../../../src/index";

interface OpenApiDocument {
  readonly openapi: string;
  readonly info: { readonly title: string; readonly version: string; readonly description: string };
  readonly servers: readonly { readonly url: string }[];
  readonly tags: readonly { readonly name: string }[];
  readonly paths: Record<string, Record<string, unknown>>;
  readonly components: {
    readonly securitySchemes: Record<string, Record<string, unknown>>;
    readonly schemas: Record<string, Record<string, unknown>>;
    readonly parameters: Record<string, Record<string, unknown>>;
    readonly responses: Record<string, Record<string, unknown>>;
  };
}

function request(path: string, init: RequestInit = {}): Promise<Response> {
  return Promise.resolve(createApplication().request(`https://maven.test${path}`, init, env));
}

function collectReferences(value: unknown, references: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectReferences(entry, references);
    }
    return references;
  }
  if (value === null || typeof value !== "object") {
    return references;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === "$ref" && typeof entry === "string") {
      references.push(entry);
      continue;
    }
    collectReferences(entry, references);
  }
  return references;
}

function resolvePointer(document: unknown, reference: string): unknown {
  if (!reference.startsWith("#/")) {
    return undefined;
  }
  let current: unknown = document;
  for (const segment of reference.slice(2).split("/")) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

describe("published API documentation", { concurrent: false }, () => {
  it("serves the OpenAPI 3.1 specification unauthenticated with the right headers", async () => {
    const response = await request("/openapi.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const document = JSON.parse(await response.text()) as OpenApiDocument;
    expect(document.openapi).toBe("3.1.0");
    expect(document.info.title).toBe("maven-serverless HTTP API");
    expect(document.info.version).toBe("0.1.0");
    expect(document.info.description).toContain("docs/openapi.json");
    expect(document.servers).toContainEqual(expect.objectContaining({ url: "/" }));
    expect(document.tags.map((tag) => tag.name)).toEqual(
      expect.arrayContaining(["System", "Management API", "Maven"]),
    );
  });

  it("documents the real management, Maven, and system endpoints and operations", async () => {
    const response = await request("/openapi.json");
    const document = (await response.json()) as OpenApiDocument;
    const expectedOperations: Readonly<Record<string, readonly string[]>> = {
      "/healthz": ["get"],
      "/openapi.json": ["get"],
      "/api-docs": ["get"],
      "/api/v1/bootstrap": ["post"],
      "/api/v1/session": ["post", "get", "delete"],
      "/api/v1/repositories": ["get", "post"],
      "/api/v1/repositories/{id}": ["get", "patch"],
      "/api/v1/repositories/{id}/entries": ["get"],
      "/api/v1/repositories/{id}/files": ["get", "delete"],
      "/api/v1/repositories/{id}/directories": ["delete"],
      "/api/v1/tokens": ["get", "post"],
      "/api/v1/tokens/{id}/revoke": ["post"],
      "/api/v1/audit": ["get"],
      "/maven/{slug}/{path}": ["get", "head", "put", "delete"],
    };
    for (const [path, methods] of Object.entries(expectedOperations)) {
      const pathItem = document.paths[path];
      expect(pathItem, path).toBeDefined();
      for (const method of methods) {
        const operation = pathItem?.[method] as Record<string, unknown> | undefined;
        expect(operation, `${method} ${path}`).toBeDefined();
        expect(operation?.responses, `${method} ${path}`).toEqual(expect.any(Object));
        expect(Object.keys(operation?.responses as Record<string, unknown>)).not.toHaveLength(0);
      }
    }
  });

  it("declares security schemes, Maven error bodies, checksum behavior, and resolvable refs", async () => {
    const response = await request("/openapi.json");
    const document = (await response.json()) as OpenApiDocument;
    expect(Object.keys(document.components.securitySchemes)).toEqual(
      expect.arrayContaining(["basicAuth", "bearerAuth", "sessionCookie"]),
    );
    expect(document.components.securitySchemes.basicAuth).toMatchObject({
      type: "http",
      scheme: "basic",
    });
    expect(document.components.securitySchemes.bearerAuth).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
    expect(document.components.securitySchemes.sessionCookie).toMatchObject({
      type: "apiKey",
      in: "cookie",
    });
    expect(document.components.schemas.ErrorResponse).toMatchObject({
      type: "object",
      required: ["error"],
    });
    expect(document.components.responses.MavenUnauthorized).toMatchObject({
      content: { "text/plain": { schema: { type: "string" } } },
      headers: { "WWW-Authenticate": expect.any(Object) },
    });
    expect(document.components.responses.MavenMethodNotAllowed).toMatchObject({
      headers: { Allow: expect.any(Object) },
    });
    expect(document.components.responses.MavenRangeNotSatisfiable).toMatchObject({
      headers: { "Content-Range": expect.any(Object) },
    });

    const references = collectReferences(document);
    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) {
      expect(resolvePointer(document, reference), reference).toBeDefined();
    }

    const mavenGet = document.paths["/maven/{slug}/{path}"]?.get as {
      description?: string;
    };
    expect(mavenGet.description).toContain("206");
    expect(mavenGet.description).toContain("304");
    expect(mavenGet.description).toContain("416");
    expect(mavenGet.description).toContain(".md5");
    expect(mavenGet.description).toContain("/browse");
    const mavenPut = document.paths["/maven/{slug}/{path}"]?.put as {
      description?: string;
    };
    expect(mavenPut.description).toContain("201");
    expect(mavenPut.description).toContain("204");
    expect(mavenPut.description).toContain("409 WRITE_CONFLICT");
    expect(mavenPut.description).toContain("CHECKSUM_MISMATCH");
    expect(mavenPut.description).toContain("maven-metadata.xml");
    const mavenDelete = document.paths["/maven/{slug}/{path}"]?.delete as {
      description?: string;
    };
    expect(mavenDelete.description).toContain("If-Match");
    expect(mavenDelete.description).toContain("204");
    expect(mavenDelete.description).toContain("405");
    const directoriesDelete = document.paths["/api/v1/repositories/{id}/directories"]?.delete as {
      summary?: string;
      description?: string;
    };
    expect(directoriesDelete.summary).toContain("Recursively delete");
    expect(directoriesDelete.description).toContain("DIRECTORY_TOO_LARGE");
    expect(directoriesDelete.description).toContain("atomic");
  });

  it("serves a CSP-compatible, self-hosted API docs page and its assets unauthenticated", async () => {
    const page = await request("/api-docs");
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Type")).toMatch(/^text\/html\b/iu);
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(page.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const csp = page.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain("unsafe-inline");

    const html = await page.text();
    expect(html).toContain('href="/assets/api-docs.css"');
    expect(html).toContain('src="/assets/api-docs.js"');
    expect(html).toContain('data-openapi-url="/openapi.json"');
    expect(html).toContain("Loading API specification");
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/iu);
    expect(html).not.toMatch(/\sstyle\s*=/iu);
    expect(html).not.toContain("https://");
    expect(html).not.toContain("http://");

    for (const [asset, contentType] of [
      ["/assets/api-docs.js", /^text\/javascript\b|^application\/javascript\b/iu],
      ["/assets/api-docs.css", /^text\/css\b/iu],
    ] as const) {
      const response = await request(asset);
      expect(response.status, asset).toBe(200);
      expect(response.headers.get("Content-Type") ?? "", asset).toMatch(contentType);
      expect(response.headers.get("Cache-Control"), asset).toBe("no-store");
      const body = await response.text();
      expect(body.length, asset).toBeGreaterThan(0);
      expect(body, asset).not.toContain("http://");
      expect(body, asset).not.toContain("https://");
      expect(body, asset).not.toContain("//cdn");
    }

    const script = await (await request("/assets/api-docs.js")).text();
    expect(script).toContain("/openapi.json");
    expect(script).not.toContain("innerHTML");
    expect(script).not.toContain("eval(");
  });

  it("links to the API documentation page from the web UI navigation", async () => {
    const home = await request("/");
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain('class="workspace-navigation"');
    expect(html).toContain('href="/api-docs"');
    expect(html).toContain("API documentation");
  });
});
