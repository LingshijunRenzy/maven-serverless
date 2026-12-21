import { type Context, Hono, type MiddlewareHandler } from "hono";
import { D1Audit } from "../adapters/d1/audit";
import { D1Browse, HmacAuditCursorCodec } from "../adapters/d1/browse";
import { D1Catalog } from "../adapters/d1/catalog";
import { D1Delete } from "../adapters/d1/delete";
import { D1CursorSigningKeyStore } from "../adapters/d1/directories";
import { isCatalogError } from "../adapters/d1/errors";
import { D1Repositories } from "../adapters/d1/repositories";
import { D1TokenManagementStore } from "../adapters/d1/token-management";
import { R2ArtifactStore } from "../adapters/r2/store";
import { AuditService } from "../application/audit";
import { BrowseService } from "../application/browse";
import {
  isRepositoryServiceError,
  RepositoryManagementService,
  type RepositoryRecord,
  UploadRepositoryService,
} from "../application/repositories";
import { TokenManagementService } from "../application/token-management";
import type { ApplicationBindings, Principal } from "../application/tokens";
import { DomainError } from "../domain/errors";
import { MAVEN_METADATA_BASENAME } from "../domain/maven-path";
import {
  MAVEN_METADATA_MAX_BYTES,
  type MetadataXmlObject,
  parseMavenMetadata,
} from "../domain/metadata";
import { parentCanonicalPath, parseEncodedLogicalPath, rootCanonicalPath } from "../domain/path";
import type { CanonicalPath } from "../domain/types";
import { parseRuntimeConfig } from "../env";
import {
  type ApiAuthOptions,
  type ApiAuthVariables,
  createApiAuthMiddleware,
  getApiPrincipal,
} from "../http/middleware/api-auth";
import { THEME_STYLESHEET_PATH, themeStylesheet } from "../theme";
import { AdminAuditPage, AdminRepositoriesPage, AdminTokensPage, UploadPage } from "./admin-pages";
import { secureHtmlHeaders } from "./layout";
import { ErrorPage, FilePage, HomePage, type ImportCoordinate, SetupPage } from "./pages";

type UiEnvironment = {
  readonly Bindings: ApplicationBindings;
  readonly Variables: ApiAuthVariables;
};
type UiContext = Context<UiEnvironment>;
type HtmlStatus = 200 | 400 | 401 | 403 | 404 | 500 | 503;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const MAX_CURSOR_LENGTH = 8_192;

class InvalidPageRequest extends Error {
  constructor() {
    super("Page request is invalid");
    this.name = "InvalidPageRequest";
  }
}

function html(context: UiContext, page: ReturnType<typeof HomePage>, status: HtmlStatus = 200) {
  secureHtmlHeaders(context);
  return context.html(page, status);
}

function repositoryService(bindings: ApplicationBindings): RepositoryManagementService {
  return new RepositoryManagementService(new D1Repositories(bindings.DB));
}

function uploadRepositoryService(bindings: ApplicationBindings): UploadRepositoryService {
  return new UploadRepositoryService(new D1Repositories(bindings.DB));
}

function browseService(bindings: ApplicationBindings): BrowseService {
  return new BrowseService({ repository: new D1Browse(bindings.DB) });
}

function queryValue(url: string, key: string): string | null {
  const parameters = new URL(url).searchParams;
  const seen = new Set<string>();
  for (const name of parameters.keys()) {
    if (name !== key || seen.has(name)) {
      throw new InvalidPageRequest();
    }
    seen.add(name);
  }
  return parameters.get(key);
}

function parseCursor(url: string): string | null {
  const value = queryValue(url, "cursor");
  if (value !== null && (value.length === 0 || value.length > MAX_CURSOR_LENGTH)) {
    throw new InvalidPageRequest();
  }
  return value;
}

function browsePath(context: UiContext, slug: string): CanonicalPath {
  const pathname = new URL(context.req.raw.url).pathname;
  const prefix = `/browse/${slug}`;
  if (!pathname.startsWith(prefix)) {
    throw new InvalidPageRequest();
  }
  const rawSuffix = pathname.slice(prefix.length);
  if (rawSuffix !== "" && !rawSuffix.startsWith("/")) {
    throw new InvalidPageRequest();
  }
  const rawPath = rawSuffix === "" ? "" : rawSuffix.slice(1);
  const normalized = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  if (normalized === "") {
    return rootCanonicalPath();
  }
  return parseEncodedLogicalPath(normalized, { allowRoot: true });
}

async function findVisibleRepository(
  service: RepositoryManagementService,
  principal: Principal,
  slug: string,
): Promise<RepositoryRecord | null> {
  let cursor: string | null = null;
  do {
    const page = await service.list(principal, { cursor, limit: 100 });
    for (const repository of page.items) {
      if (repository.slug === slug) {
        return repository;
      }
      if (repository.slug > slug) {
        return null;
      }
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return null;
}

async function canDeleteExactFile(
  bindings: ApplicationBindings,
  principal: Principal,
  repositoryId: string,
  path: CanonicalPath,
): Promise<boolean> {
  if (principal.kind === "anonymous") {
    return false;
  }
  try {
    await new D1Delete(bindings.DB).authorize({
      actorTokenId: principal.tokenId,
      actorRole: principal.role,
      repositoryId,
      path,
      requiredCapabilities: ["read", "delete"],
    });
    return true;
  } catch {
    return false;
  }
}

async function deleteEligibleFilePaths(
  bindings: ApplicationBindings,
  principal: Principal,
  repositoryId: string,
  entries: readonly { readonly kind: "directory" | "file"; readonly path: CanonicalPath }[],
): Promise<ReadonlySet<CanonicalPath>> {
  if (principal.kind === "anonymous") {
    return new Set<CanonicalPath>();
  }
  const paths = entries.filter((entry) => entry.kind === "file").map((entry) => entry.path);
  if (paths.length === 0) {
    return new Set<CanonicalPath>();
  }
  try {
    return await new D1Delete(bindings.DB).authorizePaths({
      actorTokenId: principal.tokenId,
      actorRole: principal.role,
      repositoryId,
      paths,
    });
  } catch {
    return new Set<CanonicalPath>();
  }
}

function metadataText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function metadataObject(value: unknown): MetadataXmlObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as MetadataXmlObject)
    : null;
}

async function metadataImportCoordinate(
  bindings: ApplicationBindings,
  repository: RepositoryRecord,
  file: { readonly name: string; readonly path: CanonicalPath; readonly size: number },
): Promise<ImportCoordinate | undefined> {
  if (file.name !== MAVEN_METADATA_BASENAME || file.size > MAVEN_METADATA_MAX_BYTES) {
    return undefined;
  }
  try {
    const published = await new D1Catalog(bindings.DB).findFile(repository.id, file.path);
    if (published === null) {
      return undefined;
    }
    const stored = await new R2ArtifactStore(bindings.R2_ARTIFACTS).read(published.objectKey);
    if (stored === null) {
      return undefined;
    }
    const document = parseMavenMetadata(await new Response(stored.body).arrayBuffer());
    const root = metadataObject(document.view.metadata);
    if (root === null) {
      return undefined;
    }
    const groupId = metadataText(root.groupId);
    const artifactId = metadataText(root.artifactId);
    if (groupId === null || artifactId === null) {
      return undefined;
    }
    const versioning = metadataObject(root.versioning);
    const directVersion = metadataText(root.version);
    const release = metadataText(versioning?.release);
    const latest = metadataText(versioning?.latest);
    const version = directVersion ?? release ?? latest;
    if (version === null) {
      return undefined;
    }

    const expectedPath = `${groupId.replaceAll(".", "/")}/${artifactId}`;
    const parent = parentCanonicalPath(file.path);
    if (parent !== expectedPath && parent !== `${expectedPath}/${version}`) {
      return undefined;
    }
    if (parent === `${expectedPath}/${version}` && directVersion === null) {
      return undefined;
    }
    return { groupId, artifactId, version };
  } catch {
    return undefined;
  }
}

async function visibleDirectoryExists(
  service: BrowseService,
  repository: RepositoryRecord,
  principal: Principal,
  path: CanonicalPath,
): Promise<boolean> {
  const parent = parentCanonicalPath(path);
  let cursor: string | null = null;
  do {
    const page = await service.listEntries({
      actorTokenId: principal.tokenId,
      actorRole: principal.role,
      repositoryId: repository.id,
      prefix: parent,
      cursor,
      limit: 100,
    });
    if (page.items.some((entry) => entry.kind === "directory" && entry.path === path)) {
      return true;
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return false;
}

function routeSlug(context: UiContext): string {
  const slug = context.req.param("slug") ?? "";
  if (!SLUG_PATTERN.test(slug)) {
    throw new InvalidPageRequest();
  }
  const pathname = new URL(context.req.raw.url).pathname;
  const rawSlug = pathname.slice("/browse/".length).split("/", 1)[0];
  if (rawSlug !== slug) {
    throw new InvalidPageRequest();
  }
  return slug;
}

function errorPage(context: UiContext, status: HtmlStatus, title: string, message: string) {
  const { site } = parseRuntimeConfig(context.env);
  return html(
    context,
    <ErrorPage status={status} title={title} message={message} site={site} />,
    status,
  );
}

function loginNavigationPage(response: Response, siteTitle: string): Response {
  const headers = new Headers(response.headers);
  headers.set("Location", "/login");
  headers.set("Content-Type", "text/html; charset=UTF-8");
  headers.set("Cache-Control", "no-store");
  headers.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Sign in · ${siteTitle.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</title></head><body><main><h1>Sign in</h1><p>Your session ended. Sign in again to continue.</p><a href="/login">Continue to sign in</a></main></body></html>`,
    { status: 303, headers },
  );
}

function createUiAuthMiddleware(options: ApiAuthOptions): MiddlewareHandler<UiEnvironment> {
  const authenticate = createApiAuthMiddleware({ ...options, allowAnonymous: true });
  return async (context, next) => {
    const response = await authenticate(context, next);
    if (
      response instanceof Response &&
      response.status === 401 &&
      response.headers.has("Set-Cookie")
    ) {
      return loginNavigationPage(response, parseRuntimeConfig(context.env).site.title);
    }
    return response;
  };
}

function mapError(context: UiContext, error: unknown) {
  if (error instanceof InvalidPageRequest || error instanceof DomainError) {
    return errorPage(context, 400, "Invalid page address", "Check the path and try again.");
  }
  if (isRepositoryServiceError(error)) {
    if (error.code === "NOT_FOUND") {
      return errorPage(context, 404, "Repository not found", "This repository is unavailable.");
    }
    if (error.code === "INVALID_CURSOR" || error.code === "INVALID_INPUT") {
      return errorPage(context, 400, "Invalid page request", "Check the address and try again.");
    }
    if (error.code === "FORBIDDEN") {
      return errorPage(context, 403, "Access denied", "Your identity cannot browse this page.");
    }
  }
  if (isCatalogError(error) && error.code === "INVALID_CURSOR") {
    return errorPage(
      context,
      400,
      "Invalid page cursor",
      "Open the directory again to restart pagination.",
    );
  }
  return errorPage(
    context,
    503,
    "Browse is unavailable",
    "The repository index could not be read.",
  );
}

async function renderHome(context: UiContext, loginDialogOpen = false) {
  try {
    const principal = getApiPrincipal(context);
    const cursor = parseCursor(context.req.url);
    const page = await repositoryService(context.env).list(principal, { cursor, limit: 50 });
    const { appOrigin, site } = parseRuntimeConfig(context.env);
    return html(
      context,
      <HomePage
        repositories={page.items}
        nextCursor={page.nextCursor}
        site={site}
        appOrigin={appOrigin}
        loginDialogOpen={loginDialogOpen}
      />,
    );
  } catch (error) {
    return mapError(context, error);
  }
}

async function renderBrowse(context: UiContext) {
  try {
    const slug = routeSlug(context);
    const prefix = browsePath(context, slug);
    const cursor = parseCursor(context.req.url);
    const principal = getApiPrincipal(context);
    const config = parseRuntimeConfig(context.env);
    const repoService = repositoryService(context.env);
    const repository = await findVisibleRepository(repoService, principal, slug);
    if (repository === null) {
      return errorPage(context, 404, "Repository not found", "This repository is unavailable.");
    }

    const service = browseService(context.env);
    if (prefix !== "") {
      const file = await service.getFileInfo({
        actorTokenId: principal.tokenId,
        actorRole: principal.role,
        repositoryId: repository.id,
        path: prefix,
      });
      if (file !== null) {
        if (cursor !== null) {
          throw new InvalidPageRequest();
        }
        const canDelete = await canDeleteExactFile(
          context.env,
          principal,
          repository.id,
          file.path,
        );
        const dependency = await metadataImportCoordinate(context.env, repository, file);
        const repositoriesPage = await repoService.list(principal, { limit: 50 });
        const sidebarRepositories = repositoriesPage.items.some(
          (candidate) => candidate.id === repository.id,
        )
          ? repositoriesPage.items
          : [repository, ...repositoriesPage.items];
        return html(
          context,
          <FilePage
            repository={repository}
            repositories={sidebarRepositories}
            nextRepositoryCursor={repositoriesPage.nextCursor}
            file={file}
            appOrigin={config.appOrigin}
            canDelete={canDelete}
            site={config.site}
            {...(dependency === undefined ? {} : { dependency })}
          />,
        );
      }
    }

    const entries = await service.listEntries({
      actorTokenId: principal.tokenId,
      actorRole: principal.role,
      repositoryId: repository.id,
      prefix,
      cursor,
      limit: 50,
    });
    if (
      prefix !== "" &&
      entries.items.length === 0 &&
      !(await visibleDirectoryExists(service, repository, principal, prefix))
    ) {
      return errorPage(context, 404, "Directory not found", "This directory is unavailable.");
    }
    const [uploadRepositories, deletablePaths] = await Promise.all([
      principal.kind !== "anonymous" &&
      (await uploadRepositoryService(context.env).canUploadUnder(principal, repository.id, prefix))
        ? Promise.resolve([repository])
        : Promise.resolve([]),
      deleteEligibleFilePaths(context.env, principal, repository.id, entries.items),
    ]);
    const repositories = await repositoryService(context.env).list(principal, { limit: 50 });
    const repositoryItems = repositories.items.some((candidate) => candidate.id === repository.id)
      ? repositories.items
      : [repository, ...repositories.items];
    return html(
      context,
      <HomePage
        repositories={repositoryItems}
        nextCursor={repositories.nextCursor}
        site={config.site}
        appOrigin={config.appOrigin}
        selectedDirectory={{
          repository,
          prefix,
          entries,
          uploadRepositories,
          deletablePaths,
          appOrigin: config.appOrigin,
        }}
      />,
    );
  } catch (error) {
    return mapError(context, error);
  }
}

async function requireAdministrator(context: UiContext): Promise<Response | null> {
  const principal = getApiPrincipal(context);
  if (principal.kind === "admin" && principal.role === "admin") {
    return null;
  }
  return await errorPage(
    context,
    403,
    "Administrator access required",
    "This page is only available to administrators.",
  );
}

async function renderAdminRepositories(context: UiContext) {
  const denied = await requireAdministrator(context);
  if (denied !== null) {
    return denied;
  }
  try {
    const principal = getApiPrincipal(context);
    const service = repositoryService(context.env);
    const [page, navigationPage] = await Promise.all([
      service.list(principal, {
        includeInactive: true,
        cursor: parseCursor(context.req.url),
        limit: 100,
      }),
      service.list(principal, { limit: 50 }),
    ]);
    return html(
      context,
      <AdminRepositoriesPage
        repositories={page.items}
        navigationRepositories={navigationPage.items}
        nextCursor={page.nextCursor}
        nextNavigationCursor={navigationPage.nextCursor}
        site={parseRuntimeConfig(context.env).site}
      />,
    );
  } catch (error) {
    return mapError(context, error);
  }
}

async function listAllAdminRepositories(
  service: RepositoryManagementService,
  principal: Principal,
): Promise<readonly RepositoryRecord[]> {
  const repositories: RepositoryRecord[] = [];
  let cursor: string | null = null;
  do {
    const page = await service.list(principal, {
      includeInactive: true,
      cursor,
      limit: 100,
    });
    repositories.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return repositories;
}

async function renderAdminTokens(context: UiContext) {
  const denied = await requireAdministrator(context);
  if (denied !== null) {
    return denied;
  }
  try {
    const principal = getApiPrincipal(context);
    const repositoryListing = repositoryService(context.env);
    const [tokens, repositories, navigationPage] = await Promise.all([
      new TokenManagementService(new D1TokenManagementStore(context.env.DB)).list(),
      listAllAdminRepositories(repositoryListing, principal),
      repositoryListing.list(principal, { limit: 50 }),
    ]);
    return html(
      context,
      <AdminTokensPage
        tokens={tokens.items}
        repositories={repositories}
        navigationRepositories={navigationPage.items}
        nextNavigationCursor={navigationPage.nextCursor}
        site={parseRuntimeConfig(context.env).site}
      />,
    );
  } catch {
    return errorPage(
      context,
      503,
      "Token administration unavailable",
      "Token data could not be read.",
    );
  }
}

async function renderAdminAudit(context: UiContext) {
  const denied = await requireAdministrator(context);
  if (denied !== null) {
    return denied;
  }
  try {
    const service = new AuditService({
      store: new D1Audit(context.env.DB),
      cursorCodec: new HmacAuditCursorCodec(new D1CursorSigningKeyStore(context.env.DB)),
    });
    const [page, navigationPage] = await Promise.all([
      service.listPage({ cursor: parseCursor(context.req.url), limit: 50 }),
      repositoryService(context.env).list(getApiPrincipal(context), { limit: 50 }),
    ]);
    return html(
      context,
      <AdminAuditPage
        events={page.items}
        nextCursor={page.nextCursor}
        repositories={navigationPage.items}
        nextRepositoryCursor={navigationPage.nextCursor}
        site={parseRuntimeConfig(context.env).site}
      />,
    );
  } catch (error) {
    return mapError(context, error);
  }
}

async function renderUpload(context: UiContext) {
  const principal = getApiPrincipal(context);
  if (principal.kind === "anonymous") {
    return errorPage(context, 401, "Sign in to upload", "A scoped publishing token is required.");
  }
  try {
    const repositories = await uploadRepositoryService(context.env).list(principal);
    if (repositories.length === 0) {
      return errorPage(
        context,
        403,
        "Upload access denied",
        "No active repository has overlapping read and deploy grants for this token.",
      );
    }
    const { site } = parseRuntimeConfig(context.env);
    return html(context, <UploadPage repositories={repositories} site={site} />);
  } catch (error) {
    return mapError(context, error);
  }
}

export function createUiRouter(options: ApiAuthOptions = {}): Hono<UiEnvironment> {
  const router = new Hono<UiEnvironment>();
  const optionalAuth = createUiAuthMiddleware(options);

  router.get(THEME_STYLESHEET_PATH, (context) =>
    context.body(themeStylesheet(parseRuntimeConfig(context.env).site.brandColor), 200, {
      "Cache-Control": "no-store",
      "Content-Type": "text/css; charset=UTF-8",
      "X-Content-Type-Options": "nosniff",
    }),
  );
  router.get("/", optionalAuth, (context) => renderHome(context));
  router.get("/browse/:slug", optionalAuth, renderBrowse);
  router.get("/browse/:slug/", optionalAuth, renderBrowse);
  router.get("/browse/:slug/*", optionalAuth, renderBrowse);
  router.get("/login", optionalAuth, (context) => renderHome(context, true));
  router.get("/setup", (context) =>
    html(context, <SetupPage site={parseRuntimeConfig(context.env).site} />),
  );
  router.get("/upload", optionalAuth, renderUpload);
  router.get("/admin/repositories", optionalAuth, renderAdminRepositories);
  router.get("/admin/tokens", optionalAuth, renderAdminTokens);
  router.get("/admin/audit", optionalAuth, renderAdminAudit);

  router.notFound((context) =>
    html(
      context,
      <ErrorPage
        status={404}
        title="Page not found"
        message="The requested page is unavailable."
        site={parseRuntimeConfig(context.env).site}
      />,
      404,
    ),
  );
  return router;
}
