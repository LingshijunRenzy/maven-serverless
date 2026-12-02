import type { WriteConditions } from "./publication";

const WEAK_ENTITY_TAG_PATTERN = /^(?:W\/)?"[\x21\x23-\x7E\x80-\xFF]*"$/;
const STRONG_ENTITY_TAG_PATTERN = /^"[\x21\x23-\x7E\x80-\xFF]*"$/;

export class HttpConditionError extends Error {
  readonly code = "INVALID_CONDITION";

  constructor() {
    super("Invalid HTTP condition");
    this.name = "HttpConditionError";
  }
}

export interface RepresentationMetadata {
  readonly etag: string;
  readonly committedAt: number;
  readonly dateConditionsAllowed: boolean;
}

export interface ReadConditionInput {
  readonly ifMatch: string | null;
  readonly ifUnmodifiedSince?: string | null;
  readonly ifNoneMatch: string | null;
  readonly ifModifiedSince: string | null;
}

export type ReadPreconditionResult = "ok" | "not_modified" | "precondition_failed";

export type RangeSelection =
  | { readonly kind: "ignore" }
  | { readonly kind: "unsatisfiable" }
  | { readonly kind: "range"; readonly offset: number; readonly length: number };

export function parseMavenContentLength(headers: Headers): number | null {
  if (headers.has("Transfer-Encoding")) {
    return null;
  }
  const raw = headers.get("Content-Length");
  if (raw === null) {
    return null;
  }
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) {
    return invalidCondition();
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    return invalidCondition();
  }
  return parsed;
}

function invalidCondition(): never {
  throw new HttpConditionError();
}

function splitEntityTags(value: string): readonly string[] {
  if (value.trim() === "") {
    return invalidCondition();
  }
  const tags: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '"') {
      quoted = !quoted;
    } else if (character === "," && !quoted) {
      const tag = value.slice(start, index).trim();
      if (tag === "") {
        return invalidCondition();
      }
      tags.push(tag);
      start = index + 1;
    }
  }
  if (quoted) {
    return invalidCondition();
  }
  const finalTag = value.slice(start).trim();
  if (finalTag === "") {
    return invalidCondition();
  }
  tags.push(finalTag);
  return tags;
}

function parseStrongIfMatch(value: string | null): readonly string[] | null {
  if (value === null) {
    return null;
  }
  if (value.trim() === "*") {
    return ["*"];
  }
  const tags = splitEntityTags(value);
  if (tags.some((tag) => !STRONG_ENTITY_TAG_PATTERN.test(tag))) {
    return invalidCondition();
  }
  return tags;
}

function parseIfNoneMatch(value: string | null): readonly string[] | null {
  if (value === null) {
    return null;
  }
  if (value.trim() === "*") {
    return ["*"];
  }
  const tags = splitEntityTags(value);
  if (tags.some((tag) => !WEAK_ENTITY_TAG_PATTERN.test(tag))) {
    return invalidCondition();
  }
  return tags;
}

function parseReadIfMatch(value: string | null): readonly string[] | null {
  if (value === null) {
    return null;
  }
  if (value.trim() === "*") {
    return ["*"];
  }
  const tags = splitEntityTags(value);
  if (tags.some((tag) => !WEAK_ENTITY_TAG_PATTERN.test(tag))) {
    return invalidCondition();
  }
  return tags;
}

function weakTagValue(value: string): string {
  return value.startsWith("W/") ? value.slice(2) : value;
}

function parseHttpDate(value: string): number | null {
  const trimmed = value.trim();
  const imfFixdate =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} (\d{2}):(\d{2}):(\d{2}) GMT$/;
  const rfc850 =
    /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} (\d{2}):(\d{2}):(\d{2}) GMT$/;
  const asctime =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: ([1-9])|([12][0-9])|(3[01])) (\d{2}):(\d{2}):(\d{2}) \d{4}$/;
  const imf = imfFixdate.exec(trimmed);
  const rfc = rfc850.exec(trimmed);
  const asc = asctime.exec(trimmed);
  if (imf === null && rfc === null && asc === null) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  const monthNames = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ] as const;
  const monthName = imf?.[2] ?? rfc?.[2] ?? asc?.[1] ?? "";
  const day = Number(imf?.[1] ?? rfc?.[1] ?? asc?.[2] ?? asc?.[3] ?? asc?.[4] ?? "");
  const hour = Number(imf?.[3] ?? rfc?.[3] ?? asc?.[5] ?? "");
  const minute = Number(imf?.[4] ?? rfc?.[4] ?? asc?.[6] ?? "");
  const second = Number(imf?.[5] ?? rfc?.[5] ?? asc?.[7] ?? "");
  const month = monthNames.indexOf(monthName as (typeof monthNames)[number]);
  const date = new Date(parsed);
  if (
    month < 0 ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }
  if (imf !== null && date.toUTCString() !== trimmed) {
    return null;
  }
  return parsed;
}

export function parseUploadConditions(headers: Headers): WriteConditions {
  const ifMatchHeader = headers.get("If-Match");
  const ifMatch = parseStrongIfMatch(ifMatchHeader);
  if (ifMatch !== null && (ifMatch.length !== 1 || ifMatch[0] === undefined)) {
    return invalidCondition();
  }
  const normalizedIfMatch = ifMatch?.[0] ?? null;

  const ifNoneMatch = headers.get("If-None-Match");
  const normalizedIfNoneMatch = ifNoneMatch?.trim() ?? null;
  if (normalizedIfNoneMatch !== null && normalizedIfNoneMatch !== "*") {
    return invalidCondition();
  }
  return {
    ifMatch: normalizedIfMatch,
    createOnly: normalizedIfNoneMatch === "*",
  };
}

export function evaluateReadPreconditions(
  representation: RepresentationMetadata,
  input: ReadConditionInput,
): ReadPreconditionResult {
  const ifMatch = parseReadIfMatch(input.ifMatch);
  if (
    ifMatch !== null &&
    !ifMatch.includes("*") &&
    !ifMatch.some((tag) => tag === representation.etag)
  ) {
    return "precondition_failed";
  }

  if (ifMatch === null && representation.dateConditionsAllowed) {
    const conditionTime =
      input.ifUnmodifiedSince === undefined || input.ifUnmodifiedSince === null
        ? null
        : parseHttpDate(input.ifUnmodifiedSince);
    const committedSecond = Math.floor(representation.committedAt / 1_000) * 1_000;
    if (conditionTime !== null && committedSecond > conditionTime) {
      return "precondition_failed";
    }
  }

  const ifNoneMatch = parseIfNoneMatch(input.ifNoneMatch);
  if (ifNoneMatch !== null) {
    const matched =
      ifNoneMatch.includes("*") ||
      ifNoneMatch.some((tag) => weakTagValue(tag) === representation.etag);
    return matched ? "not_modified" : "ok";
  }

  if (representation.dateConditionsAllowed && input.ifModifiedSince !== null) {
    const conditionTime = parseHttpDate(input.ifModifiedSince);
    const committedSecond = Math.floor(representation.committedAt / 1_000) * 1_000;
    if (conditionTime !== null && committedSecond <= conditionTime) {
      return "not_modified";
    }
  }
  return "ok";
}

export function shouldApplyRange(
  representation: RepresentationMetadata,
  ifRange: string | null,
): boolean {
  if (ifRange === null) {
    return true;
  }
  const value = ifRange.trim();
  if (STRONG_ENTITY_TAG_PATTERN.test(value)) {
    return value === representation.etag;
  }
  if (WEAK_ENTITY_TAG_PATTERN.test(value)) {
    return false;
  }
  if (!representation.dateConditionsAllowed) {
    return false;
  }
  const conditionTime = parseHttpDate(value);
  if (conditionTime === null) {
    return false;
  }
  const committedSecond = Math.floor(representation.committedAt / 1_000) * 1_000;
  return committedSecond === conditionTime;
}

export function parseSingleRange(header: string | null, fullSize: number): RangeSelection {
  if (!Number.isSafeInteger(fullSize) || fullSize < 0) {
    return invalidCondition();
  }
  if (header === null) {
    return { kind: "ignore" };
  }
  const match = /^bytes=(.*)$/i.exec(header.trim());
  const value = match?.[1]?.trim();
  if (value === undefined || value === "" || value.includes(",")) {
    return { kind: "ignore" };
  }

  const suffixMatch = /^-([0-9]+)$/.exec(value);
  if (suffixMatch !== null) {
    const suffixText = suffixMatch[1];
    if (suffixText === undefined) {
      return { kind: "ignore" };
    }
    const suffixLength = BigInt(suffixText);
    if (suffixLength === 0n) {
      return { kind: "unsatisfiable" };
    }
    if (fullSize === 0) {
      return { kind: "unsatisfiable" };
    }
    const length = suffixLength >= BigInt(fullSize) ? fullSize : Number(suffixLength);
    return { kind: "range", offset: fullSize - length, length };
  }

  const rangeMatch = /^([0-9]+)-([0-9]*)$/.exec(value);
  if (rangeMatch === null) {
    return { kind: "ignore" };
  }
  const startText = rangeMatch[1];
  const endText = rangeMatch[2] ?? "";
  if (startText === undefined) {
    return { kind: "ignore" };
  }
  const start = BigInt(startText);
  const size = BigInt(fullSize);
  const end = endText === "" ? null : BigInt(endText);
  if (end !== null && start > end) {
    return { kind: "ignore" };
  }
  if (start >= size) {
    return { kind: "unsatisfiable" };
  }
  const selectedEnd = end === null ? size - 1n : end >= size ? size - 1n : end;
  return {
    kind: "range",
    offset: Number(start),
    length: Number(selectedEnd - start + 1n),
  };
}
