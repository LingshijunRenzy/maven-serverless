import type { Child } from "hono/jsx";

import type { RepositoryRecord } from "../application/repositories";
import type { SiteSettings } from "../env";
import { THEME_STYLESHEET_PATH } from "../theme";
import { browserAssets } from "./assets";

export interface PageOptions {
  readonly title: string;
  readonly children: Child;
  readonly site: SiteSettings;
  readonly showNavigation?: boolean;
  readonly currentSection?: NavigationSection;
  readonly repositories?: readonly RepositoryRecord[];
  readonly nextRepositoryCursor?: string | null;
  readonly repositoryPagePath?: string;
  readonly selectedRepositorySlug?: string;
  readonly loginDialogOpen?: boolean;
}

export type NavigationSection = "repositories" | "admin-repositories" | "tokens" | "audit";

export function SiteIcon({
  site,
  className = "",
}: {
  readonly site: SiteSettings;
  readonly className?: string;
}) {
  const fallback = Array.from(site.title)[0]?.toLowerCase() ?? "m";
  if (site.icon === "") {
    return (
      <span class={`site-icon ${className}`.trim()} aria-hidden="true">
        {fallback}
      </span>
    );
  }
  return (
    <img
      class={`site-icon ${className}`.trim()}
      src={site.icon}
      alt=""
      referrerpolicy="no-referrer"
    />
  );
}

export function SiteIdentity({ site }: { readonly site: SiteSettings }) {
  return (
    <div class="site-identity">
      <a class="site-brand" href="/" data-content-navigation>
        <SiteIcon site={site} className="site-identity-icon" />
        <span class="site-brand-title">{site.title}</span>
      </a>
      <div class="site-identity-copy">
        {site.subtitle === "" ? null : <p class="site-subtitle">{site.subtitle}</p>}
        {site.link === "" ? null : (
          <a class="site-identity-link" href={site.link} target="_blank" rel="noopener noreferrer">
            Organization website <span aria-hidden="true">↗</span>
          </a>
        )}
      </div>
    </div>
  );
}

export function WorkspaceNavigation({
  current = "repositories",
  repositories = [],
  nextRepositoryCursor = null,
  repositoryPagePath = "/",
  selectedRepositorySlug,
}: {
  readonly current?: NavigationSection;
  readonly repositories?: readonly RepositoryRecord[];
  readonly nextRepositoryCursor?: string | null;
  readonly repositoryPagePath?: string;
  readonly selectedRepositorySlug?: string;
}) {
  return (
    <nav aria-label="Primary navigation" class="workspace-navigation">
      <section class="sidebar-section" aria-labelledby="sidebar-repositories-heading">
        <h2 id="sidebar-repositories-heading" class="sidebar-heading">
          Repositories
        </h2>
        <a
          class="sidebar-all-repositories"
          href="/"
          aria-current={
            current === "repositories" && selectedRepositorySlug === undefined ? "page" : undefined
          }
          data-content-navigation
        >
          All repositories
        </a>
        {repositories.length === 0 ? null : (
          <ul class="sidebar-repository-list">
            {repositories.map((repository) => (
              <li>
                <a
                  class="sidebar-repository-link"
                  href={`/browse/${repository.slug}/`}
                  aria-current={selectedRepositorySlug === repository.slug ? "page" : undefined}
                  data-content-navigation
                  data-sidebar-repository={repository.slug}
                >
                  <span class="sidebar-repository-name">{repository.displayName}</span>
                  <span class="sidebar-repository-visibility">{repository.visibility}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
        {nextRepositoryCursor === null ? null : (
          <a
            class="sidebar-more-repositories"
            href={`${repositoryPagePath}?cursor=${encodeURIComponent(nextRepositoryCursor)}`}
            data-content-navigation
          >
            More repositories
          </a>
        )}
      </section>
      <section
        class="sidebar-section sidebar-administration"
        aria-labelledby="sidebar-admin-heading"
      >
        <h2 id="sidebar-admin-heading" class="sidebar-heading" data-session-admin hidden>
          Administration
        </h2>
        <a
          href="/admin/repositories"
          aria-current={current === "admin-repositories" ? "page" : undefined}
          data-content-navigation
          data-session-admin
          hidden
        >
          Manage repositories
        </a>
        <a
          href="/admin/tokens"
          aria-current={current === "tokens" ? "page" : undefined}
          data-content-navigation
          data-session-admin
          hidden
        >
          Tokens
        </a>
        <a
          href="/admin/audit"
          aria-current={current === "audit" ? "page" : undefined}
          data-content-navigation
          data-session-admin
          hidden
        >
          Audit
        </a>
      </section>
      <section
        class="sidebar-section sidebar-documentation"
        aria-labelledby="sidebar-documentation-heading"
      >
        <h2 id="sidebar-documentation-heading" class="sidebar-heading">
          Documentation
        </h2>
        <a href="/api-docs">API documentation</a>
      </section>
    </nav>
  );
}

function ThemeIcon() {
  return (
    <svg class="theme-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <g class="theme-icon-sun">
        <circle cx="12" cy="12" r="4"></circle>
        <path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.66 6.34l1.41-1.41"></path>
      </g>
      <path
        class="theme-icon-moon"
        d="M20.5 15.1A8.5 8.5 0 0 1 8.9 3.5 8.5 8.5 0 1 0 20.5 15.1Z"
      ></path>
    </svg>
  );
}

export function Page({
  title,
  children,
  site,
  showNavigation = true,
  currentSection,
  repositories = [],
  nextRepositoryCursor = null,
  repositoryPagePath = "/",
  selectedRepositorySlug,
  loginDialogOpen = false,
}: PageOptions) {
  return (
    <html lang="en" data-theme="system">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <meta name="description" content={site.subtitle} />
        <title>
          {title} · {site.title}
        </title>
        {browserAssets.styles.map((href) => (
          <link rel="stylesheet" href={href} />
        ))}
        <link rel="stylesheet" href={THEME_STYLESHEET_PATH} />
        <script type="module" src={browserAssets.script}></script>
      </head>
      <body>
        <div class="app-frame" data-session-navigation>
          <header class="site-header">
            <button
              class="icon-button sidebar-toggle"
              type="button"
              data-sidebar-toggle
              aria-expanded="true"
              aria-label="Hide sidebar"
              title="Hide sidebar"
            >
              <svg
                class="sidebar-toggle-icon"
                viewBox="0 0 24 24"
                aria-hidden="true"
                focusable="false"
              >
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M9 4v16" />
              </svg>
            </button>
            <SiteIdentity site={site} />
            <button
              class="icon-button inspector-toggle"
              type="button"
              data-workspace-inspector-toggle
              aria-expanded="true"
              aria-controls="workspace-inspector"
              aria-label="Hide inspector"
              title="Hide inspector"
              hidden
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M15 4v16" />
              </svg>
            </button>
            <div class="session-actions">
              <button
                class="header-action"
                type="button"
                data-session-sign-in
                data-management-dialog-open="login-dialog"
                aria-haspopup="dialog"
                aria-controls="login-dialog"
              >
                Sign in
              </button>
              <button class="header-action" type="button" data-session-sign-out hidden>
                Sign out
              </button>
              <button
                class="icon-button theme-toggle"
                type="button"
                data-theme-toggle
                aria-pressed="false"
                aria-label="Switch to dark theme"
              >
                <ThemeIcon />
              </button>
              <span
                data-session-status
                role="status"
                aria-live="polite"
                aria-atomic="true"
                hidden
              />
            </div>
          </header>
          <div class="page-shell">
            <main id="main-content" tabindex={-1}>
              {showNavigation ? (
                <section class="tab-shell">
                  <WorkspaceNavigation
                    current={currentSection ?? "repositories"}
                    repositories={repositories}
                    nextRepositoryCursor={nextRepositoryCursor}
                    repositoryPagePath={repositoryPagePath}
                    {...(selectedRepositorySlug === undefined ? {} : { selectedRepositorySlug })}
                  />
                  <div class="tab-content" data-workspace-content tabindex={-1}>
                    {children}
                  </div>
                </section>
              ) : (
                children
              )}
            </main>
          </div>
          {site.footer === "" ? null : <footer class="site-footer">{site.footer}</footer>}
          <dialog
            class="form-dialog login-dialog"
            id="login-dialog"
            data-management-dialog
            data-light-dismiss-dialog
            data-login-auto-open={loginDialogOpen ? "true" : undefined}
            closedby="any"
            aria-labelledby="login-heading"
          >
            <div class="form-dialog-content">
              <header class="dialog-heading">
                <div>
                  <h1 id="login-heading">Sign in</h1>
                  <p>Use a repository token issued by an administrator.</p>
                </div>
                <form method="dialog" class="dialog-close-form">
                  <button
                    class="icon-button dialog-close"
                    type="submit"
                    value="close"
                    aria-label="Close sign-in form"
                  >
                    <span aria-hidden="true">×</span>
                  </button>
                </form>
              </header>
              <form
                method="post"
                action="/api/v1/session"
                data-login-form
                aria-labelledby="login-heading"
              >
                <label for="token-id">Token ID</label>
                <input
                  id="token-id"
                  name="tokenId"
                  autocomplete="username"
                  autocapitalize="off"
                  spellcheck={false}
                  required
                  autofocus
                />
                <label for="token-secret">Token secret</label>
                <input
                  id="token-secret"
                  name="secret"
                  type="password"
                  autocomplete="current-password"
                  required
                  enterkeyhint="done"
                />
                <button class="button button-primary" type="submit">
                  Sign in
                </button>
                <p data-form-status role="status" aria-live="polite" aria-atomic="true"></p>
              </form>
            </div>
          </dialog>
        </div>
      </body>
    </html>
  );
}

export function secureHtmlHeaders(context: { header(name: string, value: string): unknown }): void {
  context.header(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  context.header("X-Content-Type-Options", "nosniff");
  context.header("Referrer-Policy", "no-referrer");
  context.header("X-Frame-Options", "DENY");
}
