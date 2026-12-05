import type { Child } from "hono/jsx";

import type { SiteSettings } from "../env";
import { THEME_STYLESHEET_PATH } from "../theme";
import { browserAssets } from "./assets";

export interface PageOptions {
  readonly title: string;
  readonly children: Child;
  readonly site: SiteSettings;
  readonly showNavigation?: boolean;
  readonly currentSection?: NavigationSection;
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
    <section class="site-identity">
      <SiteIcon site={site} className="site-identity-icon" />
      <div class="site-identity-copy">
        <h1>{site.title}</h1>
        {site.subtitle === "" ? null : <p class="lede">{site.subtitle}</p>}
        {site.link === "" ? null : (
          <a class="site-identity-link" href={site.link} target="_blank" rel="noopener noreferrer">
            Organization website <span aria-hidden="true">↗</span>
          </a>
        )}
      </div>
    </section>
  );
}

export function WorkspaceNavigation({
  current = "repositories",
}: {
  readonly current?: NavigationSection;
}) {
  return (
    <nav aria-label="Primary navigation" class="workspace-navigation">
      <a
        href="/"
        aria-current={current === "repositories" ? "page" : undefined}
        data-content-navigation
      >
        Repositories
      </a>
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
            <div class="session-actions">
              <a href="/login" data-session-sign-in>
                Sign in
              </a>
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
                  <WorkspaceNavigation current={currentSection ?? "repositories"} />
                  <div class="tab-content" data-workspace-content tabindex={-1}>
                    {children}
                  </div>
                </section>
              ) : (
                children
              )}
            </main>
          </div>
          <footer class="site-footer">Private by default. Maven compatible by design.</footer>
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
