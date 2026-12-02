import { type Context, Hono } from "hono";
import { z } from "zod";
import { D1TokenManagementStore } from "../../adapters/d1/token-management";
import {
  type ManagedToken,
  type ManagedTokenGrant,
  TokenManagementError,
  TokenManagementService,
  type TokenManagementServiceOptions,
} from "../../application/token-management";
import type { ApplicationBindings, Principal } from "../../application/tokens";
import { CAPABILITIES } from "../../domain/types";
import { apiErrorBody, requestId } from "../middleware/authenticate";

const MAX_ISSUE_BODY_BYTES = 32 * 1_024;
const TOKEN_ID_PATTERN = /^t_[A-Za-z0-9_-]{16}$/;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const labelSchema = z
  .string()
  .min(1)
  .refine((value) => Array.from(value).length <= 200)
  .refine((value) => value.trim() === value && !/\p{Cc}/u.test(value));

const grantSchema = z.strictObject({
  repositoryId: z.string().min(16).max(128),
  prefix: z.string().max(1_024),
  capability: z.enum(CAPABILITIES),
});

const issueTokenSchema = z.strictObject({
  label: labelSchema,
  role: z.enum(["admin", "service"]),
  expiresInDays: z.number().int().min(1).max(365).optional(),
  grants: z.array(grantSchema).max(32).optional(),
});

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

type BoundedBody =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "too_large" }
  | { readonly kind: "invalid" };

type AdminCheck =
  | { readonly kind: "authorized"; readonly actorTokenId: string }
  | { readonly kind: "response"; readonly response: Response };

async function readBoundedBody(request: Request, maximum: number): Promise<BoundedBody> {
  const declaredLength = request.headers.get("Content-Length");
  if (declaredLength !== null) {
    if (!/^[0-9]+$/.test(declaredLength)) {
      return { kind: "invalid" };
    }
    if (Number(declaredLength) > maximum) {
      return { kind: "too_large" };
    }
  }
  if (request.body === null) {
    return { kind: "invalid" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maximum) {
        await reader.cancel();
        return { kind: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { kind: "invalid" };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "ok", bytes };
}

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
  status: 400 | 403 | 404 | 409 | 413 | 503,
  code: string,
  message: string,
): Response {
  const id = requestId();
  context.header("Cache-Control", "no-store");
  context.header("X-Request-ID", id);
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
    label: token.label,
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
    if (typeof result.tokenId !== "string" || !TOKEN_ID_PATTERN.test(result.tokenId)) {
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

    const bounded = await readBoundedBody(context.req.raw, MAX_ISSUE_BODY_BYTES);
    if (bounded.kind === "too_large") {
      return fail(context, 413, "BODY_TOO_LARGE", "Token request body is too large");
    }
    if (bounded.kind === "invalid") {
      return fail(context, 400, "INVALID_BODY", "Token request body is invalid");
    }

    let input: unknown;
    try {
      input = JSON.parse(textDecoder.decode(bounded.bytes));
    } catch {
      return fail(context, 400, "INVALID_JSON", "Token request body must be valid JSON");
    }
    const parsed = issueTokenSchema.safeParse(input);
    if (!parsed.success) {
      return fail(
        context,
        400,
        "INVALID_TOKEN_INPUT",
        "Token request does not match the strict schema",
      );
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
