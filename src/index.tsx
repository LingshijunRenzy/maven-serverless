import { Hono } from "hono";

import { D1GcCatalog } from "./adapters/d1/gc";
import { R2ArtifactStore } from "./adapters/r2/store";
import { GarbageCollectionService } from "./application/gc";
import type { ApplicationBindings } from "./application/tokens";
import { parseRuntimeConfig } from "./env";
import { createApiRouter } from "./http/api/router";
import { createMavenDeleteRouter } from "./http/maven-delete";
import { createMavenRouter } from "./http/maven";

type ApplicationEnv = { Bindings: ApplicationBindings };

export interface ApplicationOptions {
  readonly mavenRouter?: Hono<ApplicationEnv>;
}

export function createApplication(options: ApplicationOptions = {}): Hono<ApplicationEnv> {
  const app = new Hono<ApplicationEnv>();

  app.use("*", async (context, next) => {
    parseRuntimeConfig(context.env);
    context.header("Cache-Control", "no-store");
    await next();
  });

  app.get("/healthz", (context) => context.json({ status: "ok" }));

  app.get("/", (context) =>
    context.html(
      <main>
        <h1>maven-serverless</h1>
        <p>Hono Worker baseline is ready.</p>
      </main>,
    ),
  );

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
    const status = error.name === "RuntimeConfigError" ? 503 : 500;
    return context.json(
      {
        error: {
          code: status === 503 ? "CONFIGURATION_UNAVAILABLE" : "INTERNAL_ERROR",
          message:
            status === 503 ? "Service configuration is unavailable" : "Internal server error",
          requestId: `req_${crypto.randomUUID()}`,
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
  const service = new GarbageCollectionService({
    catalog: new D1GcCatalog(env.DB),
    store: new R2ArtifactStore(env.R2_ARTIFACTS),
  });
  await service.run(controller.scheduledTime);
}

export default {
  fetch: app.fetch.bind(app),
  scheduled,
};
