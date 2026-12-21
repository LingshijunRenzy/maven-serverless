import { Hono } from "hono";

import { D1GcCatalog } from "./adapters/d1/gc";
import { D1MaintenanceStore } from "./adapters/d1/maintenance";
import { R2ArtifactStore } from "./adapters/r2/store";
import { emitApplicationDiagnostic } from "./application/diagnostics";
import { GarbageCollectionService, type GarbageObjectStore } from "./application/gc";
import type { ApplicationBindings } from "./application/tokens";
import { isTrustedHttpsRequest, parseRuntimeConfig, type RuntimeConfig } from "./env";
import { createApiRouter } from "./http/api/router";
import { apiDocsPageHandler, openapiHandler } from "./http/api-docs";
import { createMavenRouter } from "./http/maven";
import { createMavenDeleteRouter } from "./http/maven-delete";
import { requestId } from "./http/middleware/authenticate";
import {
  applyCorsActualHeaders,
  applyCorsPreflightHeaders,
  evaluateCorsRequest,
} from "./http/middleware/cors";
import { createUiRouter } from "./ui/router";

type ApplicationEnv = { Bindings: ApplicationBindings };

function applySecurityHeaders(headers: Headers, config: RuntimeConfig): void {
  headers.set("Cache-Control", "no-store");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  if (config.environment !== "local") {
    headers.set(
      "Strict-Transport-Security",
      `max-age=${config.hstsMaxAgeSeconds}; includeSubDomains`,
    );
  }
}

function safeDiagnosticErrorCode(error: unknown, fallback: string): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.code)
    ? error.code
    : fallback;
}

function createDiagnosticGarbageStore(store: GarbageObjectStore, id: string): GarbageObjectStore {
  async function run<T>(fallbackErrorCode: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      emitApplicationDiagnostic({
        event: "gc.scheduled.failure",
        errorCode: safeDiagnosticErrorCode(error, fallbackErrorCode),
        requestId: id,
        repositoryId: null,
        repositorySlug: null,
        canonicalPath: null,
        operationId: null,
      });
      throw error;
    }
  }
  return {
    head: (key) => run("GC_STORAGE_HEAD_FAILED", () => store.head(key)),
    delete: (key) => run("GC_STORAGE_DELETE_FAILED", () => store.delete(key)),
    abortMultipart: (key, multipartId) =>
      run("GC_STORAGE_ABORT_FAILED", () => store.abortMultipart(key, multipartId)),
  };
}

export interface ApplicationOptions {
  readonly mavenRouter?: Hono<ApplicationEnv>;
}

export function createApplication(options: ApplicationOptions = {}): Hono<ApplicationEnv> {
  const app = new Hono<ApplicationEnv>();

  app.use("*", async (context, next) => {
    const config = parseRuntimeConfig(context.env);
    if (config.environment !== "local") {
      if (!isTrustedHttpsRequest(context.req.raw)) {
        const id = requestId();
        context.header("Cache-Control", "no-store");
        context.header("Cross-Origin-Resource-Policy", "same-origin");
        context.header("X-Content-Type-Options", "nosniff");
        context.header("X-Request-ID", id);
        return context.text(`HTTPS_REQUIRED: HTTPS is required request=${id}\n`, 400);
      }
    }
    const cors = evaluateCorsRequest(context.req.raw, config.corsAllowedOrigins);
    if (cors.kind === "preflight" || cors.kind === "reject-preflight") {
      const id = requestId();
      const headers = new Headers();
      applySecurityHeaders(headers, config);
      headers.set("X-Request-ID", id);
      if (cors.kind === "reject-preflight") {
        headers.set("Content-Type", "text/plain; charset=utf-8");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response("FORBIDDEN: Cross-origin preflight is not allowed\n", {
          status: 403,
          headers,
        });
      }
      applyCorsPreflightHeaders(headers, cors.origin);
      return new Response(null, { status: 204, headers });
    }
    await next();
    applySecurityHeaders(context.res.headers, config);
    if (cors.kind === "actual") {
      applyCorsActualHeaders(context.res.headers, cors.origin);
    }
  });

  app.get("/healthz", (context) => context.json({ status: "ok" }));
  app.get("/openapi.json", openapiHandler);
  app.get("/api-docs", apiDocsPageHandler);
  app.get("/api-docs/", apiDocsPageHandler);

  app.route("/", createUiRouter());
  app.route("/api/v1", createApiRouter());
  app.route("/maven", createMavenDeleteRouter());
  app.route("/maven", options.mavenRouter ?? createMavenRouter());

  app.get("/assets/*", async (context) => {
    const response = await context.env.ASSETS.fetch(context.req.raw);
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  });

  app.onError((error, context) => {
    context.header("Cache-Control", "no-store");
    context.header("Cross-Origin-Resource-Policy", "same-origin");
    const status = error.name === "RuntimeConfigError" ? 503 : 500;
    const id = requestId();
    context.header("X-Request-ID", id);
    emitApplicationDiagnostic({
      event: status === 503 ? "http.configuration.failure" : "http.unknown.failure",
      errorCode: status === 503 ? "CONFIGURATION_UNAVAILABLE" : "INTERNAL_ERROR",
      requestId: id,
      repositoryId: null,
      repositorySlug: null,
      canonicalPath: null,
      operationId: null,
    });
    return context.json(
      {
        error: {
          code: status === 503 ? "CONFIGURATION_UNAVAILABLE" : "INTERNAL_ERROR",
          message:
            status === 503 ? "Service configuration is unavailable" : "Internal server error",
          requestId: id,
        },
      },
      status,
    );
  });

  app.notFound((context) => context.text("Not Found", 404));
  return app;
}

const app = createApplication();

export async function scheduled(
  controller: ScheduledController,
  env: ApplicationBindings,
  _context: ExecutionContext,
): Promise<void> {
  const id = requestId();
  try {
    const config = parseRuntimeConfig(env);
    await new D1MaintenanceStore(env.DB).cleanup({
      now: controller.scheduledTime,
      limit: config.cleanupBatchLimit,
    });
    const catalog = new D1GcCatalog(env.DB);
    const backlogDue = await catalog.countGarbageBacklog({
      now: controller.scheduledTime,
      maximum: config.gcBacklogLimit + 1,
    });
    if (backlogDue > config.gcBacklogLimit) {
      emitApplicationDiagnostic({
        event: "gc.backlog",
        errorCode: "GC_BACKLOG_LIMIT_EXCEEDED",
        requestId: id,
        repositoryId: null,
        repositorySlug: null,
        canonicalPath: null,
        operationId: null,
        backlogDue,
        backlogLimit: config.gcBacklogLimit,
      });
    }
    const service = new GarbageCollectionService({
      catalog,
      store: createDiagnosticGarbageStore(new R2ArtifactStore(env.R2_ARTIFACTS), id),
      batchLimit: config.gcBatchLimit,
      concurrency: config.gcConcurrency,
    });
    await service.run(controller.scheduledTime);
  } catch (error) {
    emitApplicationDiagnostic({
      event: "gc.scheduled.failure",
      errorCode: safeDiagnosticErrorCode(error, "GC_RUN_FAILED"),
      requestId: id,
      repositoryId: null,
      repositorySlug: null,
      canonicalPath: null,
      operationId: null,
    });
    throw error;
  }
}

export default {
  fetch: app.fetch.bind(app),
  scheduled,
};
