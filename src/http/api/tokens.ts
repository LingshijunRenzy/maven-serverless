import { type Context, Hono } from "hono";
import { z } from "zod";
import { D1TokenManagementStore } from "../../adapters/d1/token-management";
import { getIsolateAdmission } from "../../application/admission";
import {
  type ManagedToken,
  type ManagedTokenGrant,
  TokenManagementError,
  TokenManagementService,
  type TokenManagementServiceOptions,
} from "../../application/token-management";
import { type ApplicationBindings, isTokenId, type Principal } from "../../application/tokens";
import { CAPABILITIES } from "../../domain/types";
import { parseRuntimeConfig } from "../../env";
import { BoundedBodyError, boundedBodySource, readBoundedBody } from "../bounded-body";
import { apiErrorBody, requestId } from "../middleware/authenticate";
import { emitApiFailureDiagnostic } from "./diagnostics";

const MAX_ISSUE_BODY_BYTES = 32 * 1_024;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const tagSchema = z
  .string()
  .min(1)
  .refine((value) => Array.from(value).length <= 200)
  .refine((value) => value.trim() === value && !/\p{Cc}/u.test(value));
const tokenIdSchema = z.string().refine(isTokenId);

const grantSchema = z.strictObject({
  repositoryId: z.string().min(16).max(128),
  prefix: z.string().max(1_024),
  capability: z.enum(CAPABILITIES),
});

const issueTokenSchema = z
  .strictObject({
    tokenId: tokenIdSchema.optional(),
    tag: tagSchema,
    role: z.enum(["admin", "service"]),
    expiresIn: z.number().int().min(0).optional(),
    expiresUnit: z.enum(["hour", "day", "week", "month", "year"]).optional(),
    grants: z.array(grantSchema).max(32).optional(),
  })
  .refine(
    (value) =>
      (value.expiresIn === undefined && value.expiresUnit === undefined) ||
      (value.expiresIn !== undefined && value.expiresUnit !== undefined),
    {
      path: ["expiresIn"],
      message: "Provide both Expires in and Unit, or leave both unset.",
    },
  );

function issueSchemaErrorMessage(error: z.ZodError): string {
  const first = error.issues[0];
  switch (first?.path[0]) {
    case "tokenId":
      return "Token ID must start with t_ and contain at most 32 characters using only letters, numbers, underscores, or hyphens.";
    case "tag":
      return "Tag must contain 1 to 200 characters, with no leading or trailing spaces or control characters.";
    case "role":
      return "Role must be admin or service.";
    case "expiresIn":
      return first.message.startsWith("Provide both")
        ? first.message
        : "Expires in must be a whole number from 0 through 365 days expressed in the selected unit.";
    case "expiresUnit":
      return "Expiry unit must be hour, day, week, month, or year.";
    case "grants":
      return "Repository grants must use a known repository ID, a canonical path prefix, and a valid capability.";
    default:
      return "Token request contains an invalid or unsupported field.";
  }
}

export interface TokenManagementVariables {
  readonly apiPrincipal: Principal;
}

type AppEnv = {
  Bindings: ApplicationBindings;
  Variables: TokenManagementVariables;
};

type AppContext = Context<AppEnv>;

export interface TokenAdminActor {
  readonly tokenId: string;
}

export type TokenAdminGuard = (
  context: AppContext,
) => TokenAdminActor | Response | Promise<TokenAdminActor | Response>;

export interface TokensRouterOptions extends TokenManagementServiceOptions {
  readonly adminGuard: TokenAdminGuard;
}

type AdminCheck =
  | { readonly kind: "authorized"; readonly actorTokenId: string }
  | { readonly kind: "response"; readonly response: Response };

function acceptsJson(contentType: string | undefined): boolean {
  if (contentType === undefined) {
    return false;
  }
  const [mediaType, ...parameters] = contentType
    .split(";")
    .map((part) => part.trim().toLowerCase());
  return (
    mediaType === "application/json" &&
    parameters.every((parameter) => parameter === "" || parameter === "charset=utf-8")
  );
}

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function fail(
  context: AppContext,
  status: 400 | 403 | 404 | 408 | 409 | 413 | 429 | 503,
  code: string,
  message: string,
  retryAfterSeconds?: number,
): Response {
  const id = requestId();
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
  if (retryAfterSeconds !== undefined) {
    context.header("Retry-After", String(retryAfterSeconds));
  }
  if (status === 503) {
    emitApiFailureDiagnostic("authentication.storage.failure", code, id);
  }
  if (status === 408 || status === 429) {
    emitApiFailureDiagnostic("resource_budget.rejection", code, id);
  }
  return context.json(apiErrorBody(code, message, id), status);
}

function publicGrant(grant: ManagedTokenGrant): ManagedTokenGrant {
  return {
    repositoryId: grant.repositoryId,
    prefix: grant.prefix,
    capability: grant.capability,
  };
}

function publicToken(token: ManagedToken): ManagedToken {
  return {
    tokenId: token.tokenId,
    tag: token.tag,
    role: token.role,
    expiresAt: token.expiresAt,
    revokedAt: token.revokedAt,
    createdAt: token.createdAt,
    status: token.status,
    grants: token.grants.map(publicGrant),
  };
}

async function checkAdmin(context: AppContext, guard: TokenAdminGuard): Promise<AdminCheck> {
  try {
    const result = await guard(context);
    if (result instanceof Response) {
      return { kind: "response", response: withNoStore(result) };
    }
    if (typeof result.tokenId !== "string" || !isTokenId(result.tokenId)) {
      return {
        kind: "response",
        response: fail(context, 403, "ADMIN_REQUIRED", "An active administrator is required"),
      };
    }
    return { kind: "authorized", actorTokenId: result.tokenId };
  } catch {
    return {
      kind: "response",
      response: fail(
        context,
        503,
        "ADMIN_GUARD_UNAVAILABLE",
        "Administrator authorization is unavailable",
      ),
    };
  }
}

function tokenErrorResponse(context: AppContext, error: TokenManagementError): Response {
  switch (error.code) {
    case "INVALID_INPUT":
      return fail(context, 400, "INVALID_TOKEN_INPUT", "Token input is invalid");
    case "INVALID_GRANT_REPOSITORY":
      return fail(context, 400, "INVALID_GRANT_REPOSITORY", "A grant repository does not exist");
    case "TOKEN_ID_TAKEN":
      return fail(context, 409, "TOKEN_ID_TAKEN", "The requested token ID is already in use");
    case "TOKEN_NOT_FOUND":
      return fail(context, 404, "TOKEN_NOT_FOUND", "Token was not found");
    case "LAST_ADMIN":
      return fail(
        context,
        409,
        "LAST_ADMIN",
        "The last current valid administrator cannot be revoked",
      );
    case "ACTOR_NOT_AUTHORIZED":
      return fail(context, 403, "ADMIN_REQUIRED", "An active administrator is required");
    case "STORAGE_UNAVAILABLE":
      return fail(context, 503, "TOKEN_STORAGE_UNAVAILABLE", "Token storage is unavailable");
  }
}

function serviceFor(context: AppContext, options: TokensRouterOptions): TokenManagementService {
  return new TokenManagementService(new D1TokenManagementStore(context.env.DB), {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.randomBytes === undefined ? {} : { randomBytes: options.randomBytes }),
  });
}

export function createTokensRouter(options: TokensRouterOptions): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.use("*", async (context, next) => {
    context.header("Cache-Control", "no-store");
    await next();
  });

  router.get("/", async (context) => {
    const admin = await checkAdmin(context, options.adminGuard);
    if (admin.kind === "response") {
      return admin.response;
    }

    try {
      const listed = await serviceFor(context, options).list();
      return context.json({ items: listed.items.map(publicToken) }, 200);
    } catch (error) {
      return error instanceof TokenManagementError
        ? tokenErrorResponse(context, error)
        : fail(context, 503, "TOKEN_STORAGE_UNAVAILABLE", "Token storage is unavailable");
    }
  });

  router.post("/", async (context) => {
    const admin = await checkAdmin(context, options.adminGuard);
    if (admin.kind === "response") {
      return admin.response;
    }
    if (!acceptsJson(context.req.header("Content-Type"))) {
      return fail(context, 400, "INVALID_CONTENT_TYPE", "Content-Type must be application/json");
    }
    const contentEncoding = context.req.header("Content-Encoding");
    if (contentEncoding !== undefined && contentEncoding.toLowerCase() !== "identity") {
      return fail(
        context,
        400,
        "INVALID_CONTENT_ENCODING",
        "Encoded request bodies are not accepted",
      );
    }

    const config = parseRuntimeConfig(context.env);
    let body: Uint8Array;
    try {
      body = await readBoundedBody(boundedBodySource(context.req.raw), {
        maxBytes: MAX_ISSUE_BODY_BYTES,
        deadlineMs: config.requestBodyReadDeadlineMs,
        admission: getIsolateAdmission("bounded-request-body", config.maxRequestBodiesPerIsolate),
      });
    } catch (error) {
      if (!(error instanceof BoundedBodyError)) {
        throw error;
      }
      const status =
        error.code === "BODY_TOO_LARGE"
          ? 413
          : error.code === "BODY_READ_TIMEOUT"
            ? 408
            : error.code === "BODY_ADMISSION_EXCEEDED"
              ? 429
              : 400;
      const code =
        error.code === "BODY_INVALID" || error.code === "BODY_ABORTED"
          ? "INVALID_BODY"
          : error.code;
      return fail(
        context,
        status,
        code,
        error.code === "BODY_TOO_LARGE"
          ? "Token request body is too large"
          : error.code === "BODY_READ_TIMEOUT"
            ? "Token request body read deadline exceeded"
            : error.code === "BODY_ADMISSION_EXCEEDED"
              ? "Too many request bodies are being read"
              : "Token request body is invalid",
        status === 429 ? 1 : undefined,
      );
    }

    let input: unknown;
    try {
      input = JSON.parse(textDecoder.decode(body));
    } catch {
      return fail(context, 400, "INVALID_JSON", "Token request body must be valid JSON");
    }
    const parsed = issueTokenSchema.safeParse(input);
    if (!parsed.success) {
      return fail(context, 400, "INVALID_TOKEN_INPUT", issueSchemaErrorMessage(parsed.error));
    }

    try {
      const issued = await serviceFor(context, options).issue(
        parsed.data,
        admin.actorTokenId,
        requestId(),
      );
      return context.json(
        {
          token: publicToken(issued.token),
          secret: issued.secret,
        },
        201,
      );
    } catch (error) {
      return error instanceof TokenManagementError
        ? tokenErrorResponse(context, error)
        : fail(context, 503, "TOKEN_STORAGE_UNAVAILABLE", "Token storage is unavailable");
    }
  });

  router.post("/:id/revoke", async (context) => {
    const admin = await checkAdmin(context, options.adminGuard);
    if (admin.kind === "response") {
      return admin.response;
    }

    try {
      await serviceFor(context, options).revoke(
        context.req.param("id"),
        admin.actorTokenId,
        requestId(),
      );
      context.header("Cache-Control", "no-store");
      return context.body(null, 204);
    } catch (error) {
      return error instanceof TokenManagementError
        ? tokenErrorResponse(context, error)
        : fail(context, 503, "TOKEN_STORAGE_UNAVAILABLE", "Token storage is unavailable");
    }
  });

  return router;
}
