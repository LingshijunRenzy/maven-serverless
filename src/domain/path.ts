import { DomainError } from "./errors";
import type { CanonicalPath } from "./types";

export const MAX_PATH_UTF8_BYTES = 1_024;
export const MAX_SEGMENT_UTF8_BYTES = 255;
export const MAX_PATH_SEGMENTS = 32;

export interface LogicalPathParseOptions {
  readonly allowRoot?: boolean;
}

const textEncoder = new TextEncoder();
const encodedPathSeparatorPattern = /%(?:2f|5c)/i;
const controlCharacterPattern = /\p{Cc}/u;
const maximumEncodedPathLength = MAX_PATH_UTF8_BYTES * 3 + (MAX_PATH_SEGMENTS - 1);

function invalidPath(): never {
  throw new DomainError("INVALID_PATH");
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);

    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      if (index + 1 >= value.length) {
        return true;
      }
      const followingCodeUnit = value.charCodeAt(index + 1);
      if (followingCodeUnit < 0xdc00 || followingCodeUnit > 0xdfff) {
        return true;
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return true;
    }
  }

  return false;
}

function validateSegment(segment: string): number {
  if (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("\\") ||
    segment.includes("%") ||
    controlCharacterPattern.test(segment) ||
    hasUnpairedSurrogate(segment)
  ) {
    invalidPath();
  }

  const byteLength = textEncoder.encode(segment).byteLength;
  if (byteLength > MAX_SEGMENT_UTF8_BYTES) {
    invalidPath();
  }

  return byteLength;
}

function addPathByteLength(
  currentByteLength: number,
  segmentByteLength: number,
  index: number,
): number {
  const separatorByteLength = index === 0 ? 0 : 1;
  const nextByteLength = currentByteLength + separatorByteLength + segmentByteLength;
  if (nextByteLength > MAX_PATH_UTF8_BYTES) {
    invalidPath();
  }
  return nextByteLength;
}

export function rootCanonicalPath(): CanonicalPath {
  return "" as CanonicalPath;
}

export function parseDecodedLogicalPath(
  input: string,
  options: LogicalPathParseOptions = {},
): CanonicalPath {
  if (typeof input !== "string") {
    invalidPath();
  }
  if (input === "") {
    return options.allowRoot === true ? rootCanonicalPath() : invalidPath();
  }
  if (input.length > MAX_PATH_UTF8_BYTES) {
    invalidPath();
  }

  const segments = input.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) {
    invalidPath();
  }

  let totalByteLength = 0;
  for (const [index, segment] of segments.entries()) {
    const segmentByteLength = validateSegment(segment);
    totalByteLength = addPathByteLength(totalByteLength, segmentByteLength, index);
  }

  return input as CanonicalPath;
}

export function parseEncodedLogicalPath(
  input: string,
  options: LogicalPathParseOptions = {},
): CanonicalPath {
  if (typeof input !== "string") {
    invalidPath();
  }
  if (input === "") {
    return options.allowRoot === true ? rootCanonicalPath() : invalidPath();
  }
  if (input.length > maximumEncodedPathLength || encodedPathSeparatorPattern.test(input)) {
    invalidPath();
  }

  const encodedSegments = input.split("/");
  if (encodedSegments.length > MAX_PATH_SEGMENTS) {
    invalidPath();
  }

  const decodedSegments: string[] = [];
  let totalByteLength = 0;

  for (const [index, encodedSegment] of encodedSegments.entries()) {
    let decodedSegment: string;
    try {
      decodedSegment = decodeURIComponent(encodedSegment);
    } catch {
      invalidPath();
    }

    const segmentByteLength = validateSegment(decodedSegment);
    totalByteLength = addPathByteLength(totalByteLength, segmentByteLength, index);
    decodedSegments.push(decodedSegment);
  }

  return decodedSegments.join("/") as CanonicalPath;
}

export function canonicalPathSegments(path: CanonicalPath): readonly string[] {
  return path === "" ? [] : path.split("/");
}

export function canonicalPathToUrlPath(path: CanonicalPath): string {
  return canonicalPathSegments(path).map(encodeURIComponent).join("/");
}

export function parentCanonicalPath(path: CanonicalPath): CanonicalPath {
  if (path === "") {
    return path;
  }

  const lastSeparatorIndex = path.lastIndexOf("/");
  if (lastSeparatorIndex < 0) {
    return rootCanonicalPath();
  }

  return path.slice(0, lastSeparatorIndex) as CanonicalPath;
}

export function ancestorCanonicalPaths(path: CanonicalPath): readonly CanonicalPath[] {
  const segments = canonicalPathSegments(path);
  if (segments.length === 0) {
    return [];
  }

  return Array.from({ length: segments.length }, (_, index) =>
    index === 0 ? rootCanonicalPath() : (segments.slice(0, index).join("/") as CanonicalPath),
  );
}
