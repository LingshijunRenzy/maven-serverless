import { type Context, Hono } from "hono";

import { D1Repositories } from "../../adapters/d1/repositories";
import { BrowseServiceError } from "../../application/browse";
import {
  isRepositoryServiceError,
  RepositoryManagementService,
} from "../../application/repositories";
import type {
  ApplicationBindings,
  AuthorizationDecision,
  Principal,
} from "../../application/tokens";
import {
  type ApiAuthOptions,
  type ApiAuthVariables,
  createApiAuthMiddleware,
  getApiPrincipal,
} from "../middleware/api-auth";
import { apiErrorBody, requestId } from "../middleware/authenticate";
import { createAuditApi } from "./audit";
import { bootstrapHandler } from "./bootstrap";
import { createBrowseApi } from "./browse";
import { createFileDeleteApi } from "./delete";
import { createRepositoryApi } from "./repositories";
import { createSessionApiRouter } from "./session";
import { createTokensRouter } from "./tokens";

type ApiEnv = {
  Bindings: ApplicationBindings;
  Variables: ApiAuthVariables;
};

type ApiContext = Context<ApiEnv>;

export interface ApiRouterOptions {
  readonly auth?: ApiAuthOptions;
}

function apiContext(context: unknown): ApiContext {
  return context as ApiContext;
}

function apiPrincipal(context: unknown): Principal {
  return getApiPrincipal(apiContext(context));
}

function adminActor(context: unknown) {
  const principal = apiPrincipal(context);
  return principal.kind === "admin" && principal.role === "admin"
    ? { tokenId: principal.tokenId }
    : null;
}

function forbidden(context: ApiContext): Response {
  const id = requestId();
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
  return context.json(apiErrorBody("FORBIDDEN", "Administrator access is required", id), 403);
}

export function createApiRouter(options: ApiRouterOptions = {}): Hono<ApiEnv> {
  const router = new Hono<ApiEnv>();
  const optionalAuth = createApiAuthMiddleware({
    ...(options.auth ?? {}),
    allowAnonymous: true,
  });
  const requiredAuth = createApiAuthMiddleware(options.auth);
  const repositoryService = (bindings: ApplicationBindings) =>
    new RepositoryManagementService(new D1Repositories(bindings.DB));

  router.use("*", async (context, next) => {
    context.header("Cache-Control", "no-store");
    context.header("X-Request-ID", requestId());
    await next();
  });

  router.post("/bootstrap", bootstrapHandler);
  router.route("/", createSessionApiRouter(options.auth));

  router.use("/tokens", requiredAuth);
  router.use("/tokens/*", requiredAuth);
  router.route(
    "/tokens",
    createTokensRouter({
      adminGuard: (context) => {
        const actor = adminActor(context);
        return actor ?? forbidden(apiContext(context));
      },
    }),
  );

  router.use("/audit", requiredAuth);
  router.route(
    "/",
    createAuditApi({
      adminGuard: async (context) => adminActor(context),
    }),
  );

  router.use("/repositories", optionalAuth);
  router.use("/repositories/*", optionalAuth);
  router.route(
    "/repositories",
    createRepositoryApi({
      service: repositoryService,
      resolvePrincipal: (context) => apiPrincipal(context),
    }),
  );
  router.route(
    "/",
    createFileDeleteApi({
      resolvePrincipal: (context) => apiPrincipal(context),
    }),
  );
  router.route(
    "/",
    createBrowseApi({
      resolveIdentity: async (context, repositoryId) => {
        const principal = apiPrincipal(context);
        try {
          const repository = await repositoryService(context.env).get(principal, repositoryId);
          return {
            kind: "authorized",
            identity: {
              principal,
              repository: {
                id: repository.id,
                slug: repository.slug,
                visibility: repository.visibility,
                status: repository.status,
                versionPolicy: repository.versionPolicy,
                allowRedeploy: repository.allowRedeploy,
                revision: repository.revision,
              },
            },
          } satisfies AuthorizationDecision;
        } catch (error) {
          if (isRepositoryServiceError(error)) {
            if (error.code === "NOT_FOUND" || error.code === "INVALID_INPUT") {
              return { kind: "not_found" } satisfies AuthorizationDecision;
            }
            if (error.code === "FORBIDDEN") {
              return { kind: "forbidden" } satisfies AuthorizationDecision;
            }
          }
          if (error instanceof BrowseServiceError) {
            return { kind: "forbidden" } satisfies AuthorizationDecision;
          }
          return { kind: "unavailable" } satisfies AuthorizationDecision;
        }
      },
    }),
  );

  return router;
}
