import type { WriteConditions } from "../../domain/publication";
import { invalidArgument } from "./errors";

export type ParsedIfMatch =
  | { readonly kind: "none" }
  | { readonly kind: "any" }
  | { readonly kind: "strong"; readonly tag: string };

export function parseIfMatch(conditions: WriteConditions): ParsedIfMatch {
  if (conditions.ifMatch === null) {
    return { kind: "none" };
  }
  if (conditions.ifMatch === "*") {
    return { kind: "any" };
  }
  const match = /^"([\x21\x23-\x7E\x80-\xFF]*)"$/.exec(conditions.ifMatch);
  const tag = match?.[1];
  if (tag === undefined) {
    invalidArgument();
  }
  return { kind: "strong", tag };
}

export function createOnlyConditionSql(conditions: WriteConditions): string {
  return conditions.createOnly
    ? `NOT EXISTS (
        SELECT 1
        FROM upload_operations o
        JOIN files f
          ON f.repository_id = o.repository_id AND f.path = o.path
        WHERE o.id = ?
      )`
    : "1";
}

export function ifMatchConditionSql(ifMatch: ParsedIfMatch): string {
  switch (ifMatch.kind) {
    case "none":
      return "1";
    case "any":
      return `EXISTS (
        SELECT 1
        FROM upload_operations o
        JOIN files f
          ON f.repository_id = o.repository_id AND f.path = o.path
        WHERE o.id = ?
      )`;
    case "strong":
      return `EXISTS (
        SELECT 1
        FROM upload_operations o
        JOIN files f
          ON f.repository_id = o.repository_id AND f.path = o.path
        WHERE o.id = ? AND f.sha256 = ?
      )`;
  }
}

export function ifMatchParameters(id: string, ifMatch: ParsedIfMatch): readonly unknown[] {
  switch (ifMatch.kind) {
    case "none":
      return [];
    case "any":
      return [id];
    case "strong":
      return [id, ifMatch.tag];
  }
}
