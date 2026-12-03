import { describe, expect, it } from "vitest";

import {
  evaluateReadPreconditions,
  parseMavenContentLength,
  parseSingleRange,
  parseUploadConditions,
  shouldApplyRange,
} from "../../src/domain/http-conditions";

const ETAG = `"${"a".repeat(64)}"`;
const COMMITTED_AT = Date.UTC(2026, 11, 1, 12, 0, 0, 789);

describe("Maven Content-Length parsing", () => {
  it("accepts exact decimal lengths and treats Transfer-Encoding as unknown", () => {
    expect(parseMavenContentLength(new Headers())).toBeNull();
    expect(parseMavenContentLength(new Headers({ "Content-Length": "0" }))).toBe(0);
    expect(parseMavenContentLength(new Headers({ "Content-Length": "5242880" }))).toBe(5_242_880);
    expect(
      parseMavenContentLength(
        new Headers({ "Content-Length": "5", "Transfer-Encoding": "chunked" }),
      ),
    ).toBeNull();
  });

  it.each(["-1", "+5", "01", "5, 5", "9007199254740992", "1.5", "NaN"])(
    "rejects unsafe or ambiguous value %j",
    (value) => {
      expect(() => parseMavenContentLength(new Headers({ "Content-Length": value }))).toThrowError(
        expect.objectContaining({ code: "INVALID_CONDITION" }),
      );
    },
  );
});

describe("Maven upload conditions", () => {
  it("accepts one strong If-Match or wildcard and create-only If-None-Match", () => {
    expect(parseUploadConditions(new Headers({ "If-Match": ETAG }))).toEqual({
      ifMatch: ETAG,
      createOnly: false,
    });
    expect(parseUploadConditions(new Headers({ "If-Match": "*" }))).toEqual({
      ifMatch: "*",
      createOnly: false,
    });
    expect(parseUploadConditions(new Headers({ "If-None-Match": "*" }))).toEqual({
      ifMatch: null,
      createOnly: true,
    });
    expect(parseUploadConditions(new Headers({ "If-Match": ETAG, "If-None-Match": "*" }))).toEqual({
      ifMatch: ETAG,
      createOnly: true,
    });
    expect(parseUploadConditions(new Headers({ "If-None-Match": "  *  " }))).toEqual({
      ifMatch: null,
      createOnly: true,
    });
    expect(parseUploadConditions(new Headers({ "If-Match": '"opaque,TAG"' }))).toEqual({
      ifMatch: '"opaque,TAG"',
      createOnly: false,
    });
  });

  it.each([
    { "If-Match": `W/${ETAG}` },
    { "If-Match": `${ETAG}, ${ETAG}` },
    { "If-Match": '"bad tag"' },
    { "If-None-Match": ETAG },
    { "If-None-Match": 'W/"weak"' },
  ])("rejects unsupported upload conditions %j", (headers) => {
    expect(() => parseUploadConditions(new Headers(headers))).toThrowError(
      expect.objectContaining({ code: "INVALID_CONDITION" }),
    );
  });
});

describe("Maven read preconditions", () => {
  const immutable = {
    etag: ETAG,
    committedAt: COMMITTED_AT,
    dateConditionsAllowed: true,
  };
  const mutable = { ...immutable, dateConditionsAllowed: false };

  it("handles strong If-Match and weak/list If-None-Match", () => {
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: ETAG,
        ifNoneMatch: null,
        ifModifiedSince: null,
      }),
    ).toBe("ok");
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: `"${"b".repeat(64)}"`,
        ifNoneMatch: null,
        ifModifiedSince: null,
      }),
    ).toBe("precondition_failed");
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: null,
        ifNoneMatch: `"other", W/${ETAG}`,
        ifModifiedSince: null,
      }),
    ).toBe("not_modified");
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: `"opaque,tag", ${ETAG}`,
        ifNoneMatch: `"opaque,tag", W/${ETAG}`,
        ifModifiedSince: null,
      }),
    ).toBe("not_modified");
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: null,
        ifNoneMatch: "*",
        ifModifiedSince: null,
      }),
    ).toBe("not_modified");
  });

  it("gives If-None-Match precedence over If-Modified-Since", () => {
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: null,
        ifNoneMatch: `"${"b".repeat(64)}"`,
        ifModifiedSince: new Date(COMMITTED_AT).toUTCString(),
      }),
    ).toBe("ok");
  });

  it("applies If-Unmodified-Since only when If-Match is absent", () => {
    const earlier = new Date(COMMITTED_AT - 1_000).toUTCString();
    const later = new Date(COMMITTED_AT + 1_000).toUTCString();
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: null,
        ifUnmodifiedSince: earlier,
        ifNoneMatch: null,
        ifModifiedSince: null,
      }),
    ).toBe("precondition_failed");
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: null,
        ifUnmodifiedSince: later,
        ifNoneMatch: null,
        ifModifiedSince: null,
      }),
    ).toBe("ok");
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: ETAG,
        ifUnmodifiedSince: earlier,
        ifNoneMatch: null,
        ifModifiedSince: null,
      }),
    ).toBe("ok");
  });

  it("uses dates only for immutable representations", () => {
    const request = {
      ifMatch: null,
      ifNoneMatch: null,
      ifModifiedSince: new Date(COMMITTED_AT).toUTCString(),
    };
    expect(evaluateReadPreconditions(immutable, request)).toBe("not_modified");
    expect(evaluateReadPreconditions(mutable, request)).toBe("ok");
    expect(
      evaluateReadPreconditions(immutable, {
        ...request,
        ifModifiedSince: "not-a-date",
      }),
    ).toBe("ok");
  });

  it.each([{ "If-Match": "weak" }, { "If-None-Match": 'W/"broken' }])(
    "rejects malformed read conditions %j",
    (headers) => {
      const request = {
        ifMatch: headers["If-Match"] ?? null,
        ifNoneMatch: headers["If-None-Match"] ?? null,
        ifModifiedSince: null,
      };
      expect(() => evaluateReadPreconditions(immutable, request)).toThrowError(
        expect.objectContaining({ code: "INVALID_CONDITION" }),
      );
    },
  );

  it("treats syntactically valid weak If-Match as a strong comparison miss", () => {
    expect(
      evaluateReadPreconditions(immutable, {
        ifMatch: `W/${ETAG}`,
        ifNoneMatch: null,
        ifModifiedSince: null,
      }),
    ).toBe("precondition_failed");
  });
});

describe("Maven Range selection", () => {
  it.each([
    { header: "bytes=0-3", size: 10, expected: { kind: "range", offset: 0, length: 4 } },
    { header: "bytes=6-", size: 10, expected: { kind: "range", offset: 6, length: 4 } },
    { header: "bytes=-3", size: 10, expected: { kind: "range", offset: 7, length: 3 } },
    { header: "bytes=8-99", size: 10, expected: { kind: "range", offset: 8, length: 2 } },
    { header: "bytes=99-", size: 10, expected: { kind: "unsatisfiable" } },
    { header: "bytes=-0", size: 10, expected: { kind: "unsatisfiable" } },
    { header: "bytes=0-0", size: 0, expected: { kind: "unsatisfiable" } },
    { header: "bytes=-1", size: 0, expected: { kind: "unsatisfiable" } },
    { header: "bytes=5-3", size: 0, expected: { kind: "ignore" } },
    { header: "bytes=5-3", size: 10, expected: { kind: "ignore" } },
    { header: "bytes=0-1,3-4", size: 10, expected: { kind: "ignore" } },
    { header: "items=0-1", size: 10, expected: { kind: "ignore" } },
    { header: "bytes=bad", size: 10, expected: { kind: "ignore" } },
  ])("parses or ignores $header", ({ header, size, expected }) => {
    expect(parseSingleRange(header, size)).toEqual(expected);
  });

  it("ignores empty Range and applies If-Range only on strong ETag or immutable valid date", () => {
    expect(parseSingleRange(null, 10)).toEqual({ kind: "ignore" });
    expect(
      shouldApplyRange(
        { etag: ETAG, committedAt: COMMITTED_AT, dateConditionsAllowed: true },
        ETAG,
      ),
    ).toBe(true);
    expect(
      shouldApplyRange(
        { etag: ETAG, committedAt: COMMITTED_AT, dateConditionsAllowed: true },
        `W/${ETAG}`,
      ),
    ).toBe(false);
    expect(
      shouldApplyRange(
        { etag: ETAG, committedAt: COMMITTED_AT, dateConditionsAllowed: true },
        new Date(Math.floor(COMMITTED_AT / 1_000) * 1_000).toUTCString(),
      ),
    ).toBe(true);
    expect(
      shouldApplyRange(
        { etag: ETAG, committedAt: COMMITTED_AT, dateConditionsAllowed: true },
        new Date(Math.floor(COMMITTED_AT / 1_000) * 1_000 - 1_000).toUTCString(),
      ),
    ).toBe(false);
    expect(
      shouldApplyRange(
        { etag: ETAG, committedAt: COMMITTED_AT, dateConditionsAllowed: true },
        new Date(Math.floor(COMMITTED_AT / 1_000) * 1_000 + 1_000).toUTCString(),
      ),
    ).toBe(false);
    expect(
      shouldApplyRange(
        { etag: ETAG, committedAt: COMMITTED_AT, dateConditionsAllowed: false },
        new Date(COMMITTED_AT).toUTCString(),
      ),
    ).toBe(false);
  });

  it("ignores non-HTTP-date If-Range values", () => {
    expect(
      shouldApplyRange(
        { etag: ETAG, committedAt: COMMITTED_AT, dateConditionsAllowed: true },
        new Date(COMMITTED_AT).toISOString(),
      ),
    ).toBe(false);
    expect(
      shouldApplyRange(
        { etag: ETAG, committedAt: COMMITTED_AT, dateConditionsAllowed: true },
        "Sun, 31 Feb 2027 12:00:00 GMT",
      ),
    ).toBe(false);
  });

  it("uses BigInt semantics for oversized range numbers", () => {
    expect(parseSingleRange("bytes=0-999999999999999999999999", 10)).toEqual({
      kind: "range",
      offset: 0,
      length: 10,
    });
    expect(parseSingleRange("bytes=-999999999999999999999999", 10)).toEqual({
      kind: "range",
      offset: 0,
      length: 10,
    });
    expect(parseSingleRange("bytes=999999999999999999999999-", 10)).toEqual({
      kind: "unsatisfiable",
    });
  });
});
