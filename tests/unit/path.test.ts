import { describe, expect, it } from "vitest";

import { DomainError } from "../../src/domain/errors";
import {
  ancestorCanonicalPaths,
  canonicalPathSegments,
  canonicalPathToUrlPath,
  MAX_PATH_SEGMENTS,
  MAX_PATH_UTF8_BYTES,
  MAX_SEGMENT_UTF8_BYTES,
  parentCanonicalPath,
  parseDecodedLogicalPath,
  parseEncodedLogicalPath,
  rootCanonicalPath,
} from "../../src/domain/path";

function expectInvalidPath(run: () => unknown, reflectedInput?: string): void {
  let caught: unknown;

  try {
    run();
  } catch (error: unknown) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(DomainError);
  if (!(caught instanceof DomainError)) {
    throw new Error("Path parsing should throw DomainError");
  }
  expect(caught.code).toBe("INVALID_PATH");
  expect(caught.message).toBe("Invalid logical path");
  if (reflectedInput !== undefined) {
    expect(caught.message).not.toContain(reflectedInput);
  }
}

function pathWithUtf8Bytes(totalBytes: number): string {
  const segmentCount = MAX_PATH_SEGMENTS;
  const separatorBytes = segmentCount - 1;
  const baseBytes = Math.floor((totalBytes - separatorBytes) / segmentCount);
  const remainder = totalBytes - separatorBytes - baseBytes * segmentCount;

  return Array.from({ length: segmentCount }, (_, index) =>
    "a".repeat(baseBytes + (index < remainder ? 1 : 0)),
  ).join("/");
}

describe("canonical logical paths", () => {
  it("requires an explicit root construction path", () => {
    expectInvalidPath(() => parseDecodedLogicalPath(""));
    expectInvalidPath(() => parseEncodedLogicalPath(""));

    expect(rootCanonicalPath()).toBe("");
    expect(parseDecodedLogicalPath("", { allowRoot: true })).toBe("");
    expect(parseEncodedLogicalPath("", { allowRoot: true })).toBe("");
  });

  it.each([
    "/com/acme",
    "com/acme/",
    "com//acme",
    "./com/acme",
    "com/../acme",
    "com/%2e/acme",
    "com/%2E%2E/acme",
    "com/acme%5Cdemo",
    "com/acme\\demo",
    "com/acme%2Fdemo",
    "com/acme%2fdemo",
    "com/acme%5cdemo",
    "com/acme%252Fdemo",
    "com/percent%",
    "com/percent%2",
    "com/percent%GG",
    "com/invalid%C0%AF",
    "com/invalid%E2%28%A1",
    "com/invalid%ED%A0%80",
    "com/nul%00",
    "com/newline%0A",
    "com/delete%7F",
    "com/c1-control%C2%85",
    "com/literal-percent%25",
  ])("rejects the invalid encoded URL logical path %s", (input) => {
    expectInvalidPath(() => parseEncodedLogicalPath(input), input);
  });

  it.each([
    "/com/acme",
    "com/acme/",
    "com//acme",
    "./com/acme",
    "com/../acme",
    "com/acme\\demo",
    "com/acme%2Fdemo",
    "com/acme%5Cdemo",
    "com/acme%252Fdemo",
    "com/literal-percent%",
    "com/nul\u0000",
    "com/newline\n",
    "com/delete\u007f",
    "com/c1-control\u0085",
    "\ud800",
  ])("rejects decoded input without decoding it a second time: %j", (input) => {
    expectInvalidPath(() => parseDecodedLogicalPath(input), input);
  });

  it("rejects non-string runtime input without numeric or object coercion", () => {
    const numericInput = 123 as unknown as string;
    const objectInput = { path: "com/acme" } as unknown as string;

    expectInvalidPath(() => parseDecodedLogicalPath(numericInput));
    expectInvalidPath(() => parseEncodedLogicalPath(objectInput));
  });

  it("preserves Unicode, plus signs, and distinct normalization forms", () => {
    const encoded = "com/acme+demo/caf%C3%A9/%E2%9C%93";
    const decoded = parseEncodedLogicalPath(encoded);
    const composed = parseDecodedLogicalPath("caf\u00e9");
    const decomposed = parseDecodedLogicalPath("cafe\u0301");

    expect(decoded).toBe("com/acme+demo/café/✓");
    expect(canonicalPathToUrlPath(decoded)).toBe("com/acme%2Bdemo/caf%C3%A9/%E2%9C%93");
    expect(composed).not.toBe(decomposed);
    expect(canonicalPathSegments(composed)).toEqual(["café"]);
    expect(canonicalPathSegments(decomposed)).toEqual(["cafe\u0301"]);
    expect(canonicalPathToUrlPath(decomposed)).toBe("cafe%CC%81");
  });

  it("enforces segment count and UTF-8 byte limits before accepting a path", () => {
    expect(parseDecodedLogicalPath(pathWithUtf8Bytes(MAX_PATH_UTF8_BYTES))).toBe(
      pathWithUtf8Bytes(MAX_PATH_UTF8_BYTES),
    );
    expectInvalidPath(() => parseDecodedLogicalPath(pathWithUtf8Bytes(MAX_PATH_UTF8_BYTES + 1)));

    const maximumByteSegment = `${"é".repeat(127)}a`;
    expect(maximumByteSegment.length).toBeLessThan(MAX_SEGMENT_UTF8_BYTES);
    expect(parseDecodedLogicalPath(maximumByteSegment)).toBe(maximumByteSegment);
    expectInvalidPath(() => parseDecodedLogicalPath(`${maximumByteSegment}a`));

    const maximumSegmentCount = Array.from({ length: MAX_PATH_SEGMENTS }, () => "a").join("/");
    expect(parseDecodedLogicalPath(maximumSegmentCount)).toBe(maximumSegmentCount);
    expectInvalidPath(() => parseDecodedLogicalPath(`${maximumSegmentCount}/a`));
  });

  it("applies byte limits after decoding an encoded URL logical path", () => {
    const maximumDecodedBytes = pathWithUtf8Bytes(MAX_PATH_UTF8_BYTES);
    const maximumEncodedBytes = maximumDecodedBytes
      .split("/")
      .map((segment) => segment.replaceAll("a", "%61"))
      .join("/");

    expect(maximumEncodedBytes.length).toBeGreaterThan(MAX_PATH_UTF8_BYTES);
    expect(parseEncodedLogicalPath(maximumEncodedBytes)).toBe(maximumDecodedBytes);
    expectInvalidPath(() => parseEncodedLogicalPath(`${maximumEncodedBytes}%61`));
  });

  it("computes parents and ancestors from complete segments without normalization", () => {
    const file = parseDecodedLogicalPath("com/acme/demo/1.0/demo-1.0.jar");
    const parent = parentCanonicalPath(file);

    expect(parent).toBe("com/acme/demo/1.0");
    expect(parentCanonicalPath(parent)).toBe("com/acme/demo");
    expect(ancestorCanonicalPaths(file)).toEqual([
      "",
      "com",
      "com/acme",
      "com/acme/demo",
      "com/acme/demo/1.0",
    ]);

    const root = rootCanonicalPath();
    expect(parentCanonicalPath(root)).toBe(root);
    expect(ancestorCanonicalPaths(root)).toEqual([]);
  });
});
