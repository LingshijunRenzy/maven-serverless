import type { Context } from "hono";

import openapiDocument from "../../docs/openapi.json";
import type { ApplicationBindings } from "../application/tokens";

const OPENAPI_JSON = JSON.stringify(openapiDocument);

export function openapiHandler(context: Context<{ Bindings: ApplicationBindings }>): Response {
  context.header("Cache-Control", "no-store");
  context.header("X-Content-Type-Options", "nosniff");
  return context.body(OPENAPI_JSON, 200, {
    "Content-Type": "application/json; charset=utf-8",
  });
}
