import type { Child } from "hono/jsx";

import { browserAssets } from "./assets";

export interface PageOptions {
  readonly title: string;
  readonly children: Child;
}

export function Page({ title, children }: PageOptions) {
  return (
    <html lang="en" data-theme="system">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <title>{title} · maven-serverless</title>
        {browserAssets.styles.map((href) => (
          <link rel="stylesheet" href={href} />
        ))}
        <script type="module" src={browserAssets.script}></script>
      </head>
      <body>
        <header class="site-header">
          <a class="brand" href="/" aria-label="maven-serverless home">
            <span class="brand-mark" aria-hidden="true">
              m
            </span>
            <span>maven-serverless</span>
          </a>
          <nav aria-label="Primary navigation" class="site-nav" data-session-navigation>
            <a href="/">Repositories</a>
            <a href="/upload" data-session-service hidden>
              Upload
            </a>
            <a href="/admin/repositories" data-session-admin hidden>
              Manage repositories
            </a>
            <a href="/admin/tokens" data-session-admin hidden>
              Tokens
            </a>
            <a href="/admin/audit" data-session-admin hidden>
              Audit
            </a>
            <a href="/login" data-session-sign-in>
              Sign in
            </a>
            <button type="button" data-session-sign-out hidden>
              Sign out
            </button>
            <span data-session-status role="status" aria-live="polite" aria-atomic="true" hidden />
            <button type="button" data-theme-toggle aria-pressed="false">
              Toggle theme
            </button>
          </nav>
        </header>
        <div class="page-shell">
          <main id="main-content">{children}</main>
        </div>
        <footer class="site-footer">Private by default. Maven compatible by design.</footer>
      </body>
    </html>
  );
}

export function secureHtmlHeaders(context: { header(name: string, value: string): unknown }): void {
  context.header(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  context.header("X-Content-Type-Options", "nosniff");
  context.header("Referrer-Policy", "no-referrer");
  context.header("X-Frame-Options", "DENY");
}
