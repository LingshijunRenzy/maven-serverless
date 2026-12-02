import type { Handler } from "hono";
import { z } from "zod";
import { D1TokenRepository } from "../../adapters/d1/tokens";
import {
  BootstrapAlreadyInitializedError,
  BootstrapAuthenticationError,
  BootstrapConfigurationError,
  BootstrapService,
  BootstrapStorageError,
} from "../../application/bootstrap";
import type { AuthFailureDecision } from "../../application/session";
import type { ApplicationBindings } from "../../application/tokens";
import { type AuthFailureGuard, createAuthFailureGuard } from "../middleware/api-auth";
import { apiErrorBody, requestId } from "../middleware/authenticate";

const MAX_BOOTSTRAP_BODY_BYTES = 2_048;
const bootstrapBodySchema = z.strictObject({
  secret: z.string().min(1).max(512),
});
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

type BoundedBody =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "too_large" }
  | { readonly kind: "invalid" };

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
  if (mediaType !== "application/json") {
    return false;
  }
  return parameters.every((parameter) => parameter === "" || parameter === "charset=utf-8");
}

function fail(
  context: Parameters<
    Handler<{
      Bindings: ApplicationBindings;
    }>
  >[0],
  status: 400 | 401 | 409 | 413 | 429 | 503,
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
  return context.json(apiErrorBody(code, message, id), status);
}

type BootstrapContext = Parameters<
  Handler<{
    Bindings: ApplicationBindings;
  }>
>[0];

export interface BootstrapHandlerOptions {
  readonly authFailure?: (env: ApplicationBindings) => AuthFailureGuard;
}

async function recordBootstrapAuthenticationFailure(
  context: BootstrapContext,
  options: BootstrapHandlerOptions,
): Promise<Response> {
  let failureGuard: AuthFailureGuard;
  try {
    failureGuard = options.authFailure?.(context.env) ?? createAuthFailureGuard(context.env);
  } catch {
    return fail(
      context,
      503,
      "BOOTSTRAP_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
    );
  }
  let decision: AuthFailureDecision;
  try {
    decision = await failureGuard.record(context.req.raw);
  } catch {
    return fail(
      context,
      503,
      "BOOTSTRAP_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
    );
  }
  if (decision.kind === "limited") {
    return fail(
      context,
      429,
      "AUTHENTICATION_RATE_LIMITED",
      "Too many authentication failures",
      decision.retryAfterSeconds,
    );
  }
  if (decision.kind === "unavailable") {
    return fail(
      context,
      503,
      "BOOTSTRAP_UNAVAILABLE",
      "Authentication rate limiting is unavailable",
    );
  }
  return fail(context, 401, "INVALID_BOOTSTRAP_SECRET", "Bootstrap secret is invalid");
}

export function createBootstrapHandler(options: BootstrapHandlerOptions = {}): Handler<{
  Bindings: ApplicationBindings;
}> {
  return async (context) => {
    const store = new D1TokenRepository(context.env.DB);
    const service = new BootstrapService(store, context.env.BOOTSTRAP_SECRET);

    try {
      if (await service.isInitialized()) {
        return fail(context, 409, "ALREADY_INITIALIZED", "Installation is already initialized");
      }
    } catch {
      return fail(context, 503, "BOOTSTRAP_UNAVAILABLE", "Bootstrap storage is unavailable");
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

    const bounded = await readBoundedBody(context.req.raw, MAX_BOOTSTRAP_BODY_BYTES);
    if (bounded.kind === "too_large") {
      return fail(context, 413, "BODY_TOO_LARGE", "Bootstrap request body is too large");
    }
    if (bounded.kind === "invalid") {
      return fail(context, 400, "INVALID_BODY", "Bootstrap request body is invalid");
    }

    let input: unknown;
    try {
      input = JSON.parse(textDecoder.decode(bounded.bytes));
    } catch {
      return fail(context, 400, "INVALID_JSON", "Bootstrap request body must be valid JSON");
    }
    const parsed = bootstrapBodySchema.safeParse(input);
    if (!parsed.success) {
      return fail(
        context,
        400,
        "INVALID_BODY",
        "Bootstrap request body must contain only the secret field",
      );
    }

    try {
      const result = await service.initialize(parsed.data.secret, requestId());
      context.header("Cache-Control", "no-store");
      return context.json(
        {
          installed: true,
          installation: { initializedAt: result.initializedAt },
          token: {
            tokenId: result.token.tokenId,
            secret: result.token.secret,
            role: result.token.role,
            expiresAt: result.token.expiresAt,
          },
        },
        201,
      );
    } catch (error) {
      if (error instanceof BootstrapAlreadyInitializedError) {
        return fail(context, 409, "ALREADY_INITIALIZED", "Installation is already initialized");
      }
      if (error instanceof BootstrapAuthenticationError) {
        return recordBootstrapAuthenticationFailure(context, options);
      }
      if (error instanceof BootstrapConfigurationError || error instanceof BootstrapStorageError) {
        return fail(context, 503, "BOOTSTRAP_UNAVAILABLE", "Bootstrap is unavailable");
      }
      return fail(context, 503, "BOOTSTRAP_UNAVAILABLE", "Bootstrap storage is unavailable");
    }
  };
}

export const bootstrapHandler = createBootstrapHandler();
