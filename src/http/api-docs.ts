import type { Context } from "hono";

import openapiDocument from "../../docs/openapi.json";
import type { ApplicationBindings } from "../application/tokens";
import { secureHtmlHeaders } from "../ui/layout";

const OPENAPI_JSON = JSON.stringify(openapiDocument);

const API_DOCS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <meta name="description" content="Browsable HTTP API documentation for maven-serverless, rendered from the instance OpenAPI specification." />
    <title>API documentation · maven-serverless</title>
    <link rel="stylesheet" href="/assets/api-docs.css" />
    <script type="module" src="/assets/api-docs.js"></script>
  </head>
  <body>
    <a class="api-docs-skip-link" href="#api-docs-content">Skip to documentation</a>
    <header class="api-docs-header">
      <div class="api-docs-header-inner">
        <a class="api-docs-brand" href="/">maven-serverless</a>
        <nav class="api-docs-nav" aria-label="API documentation links">
          <a href="/">Browse repositories</a>
          <a href="/openapi.json">OpenAPI JSON</a>
        </nav>
      </div>
    </header>
    <main id="api-docs-content" class="api-docs-main">
      <section class="api-docs-intro" aria-labelledby="api-docs-heading">
        <h1 id="api-docs-heading">HTTP API documentation</h1>
        <p>
          This page renders the instance OpenAPI 3.1 specification. Management endpoints live under
          <code>/api/v1</code>, Maven artifact and metadata endpoints under
          <code>/maven/:slug/&lt;path&gt;</code>, and health, specification, and documentation
          endpoints under <code>/healthz</code>, <code>/openapi.json</code>, and
          <code>/api-docs</code>.
        </p>
        <p class="api-docs-links">
          Machine-readable specification:
          <a href="/openapi.json"><code>/openapi.json</code></a>
        </p>
      </section>
      <div id="api-docs-app" data-openapi-url="/openapi.json" aria-live="polite">
        <p class="api-docs-loading">Loading API specification…</p>
      </div>
      <noscript>
        <p class="api-docs-noscript">
          JavaScript is required to render the interactive documentation. The raw OpenAPI document
          is available at <a href="/openapi.json">/openapi.json</a>.
        </p>
      </noscript>
    </main>
  </body>
</html>
`;

export function openapiHandler(context: Context<{ Bindings: ApplicationBindings }>): Response {
  context.header("Cache-Control", "no-store");
  context.header("X-Content-Type-Options", "nosniff");
  return context.body(OPENAPI_JSON, 200, {
    "Content-Type": "application/json; charset=utf-8",
  });
}

export function apiDocsPageHandler(context: Context<{ Bindings: ApplicationBindings }>): Response {
  secureHtmlHeaders(context);
  return context.html(API_DOCS_HTML, 200, { "Cache-Control": "no-store" });
}
