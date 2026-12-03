import { describe, expect, it } from "vitest";

import { parseDecodedLogicalPath, rootCanonicalPath } from "../../src/domain/path";
import {
  CAPABILITY_INDEPENDENCE_VECTORS,
  CHECKSUM_PARENT_AUTHORIZATION_VECTOR,
  covers,
  hasCapability,
  isAllowed,
  PERMISSION_COVER_VECTORS,
} from "../../src/domain/permissions";
import { CAPABILITIES } from "../../src/domain/types";

function canonicalPath(value: string) {
  return value === "" ? rootCanonicalPath() : parseDecodedLogicalPath(value);
}

describe("capability and canonical-prefix permissions", () => {
  it("keeps the shared capability vocabulary independent and stable", () => {
    expect(CAPABILITIES).toEqual(["read", "deploy", "delete"]);

    for (const vector of CAPABILITY_INDEPENDENCE_VECTORS) {
      expect(hasCapability(vector.granted, vector.required), vector.name).toBe(vector.expected);
    }
  });

  it.each(PERMISSION_COVER_VECTORS)("evaluates $name", (vector) => {
    expect(covers(canonicalPath(vector.prefix), canonicalPath(vector.path)), vector.name).toBe(
      vector.expected,
    );
  });

  it("requires an exact repository ID and does not infer one capability from another", () => {
    const grant = {
      repositoryId: "repo-a",
      prefix: parseDecodedLogicalPath("com/acme"),
      capability: "read",
    } as const;
    const path = parseDecodedLogicalPath("com/acme/demo/1.0/demo-1.0.jar");

    expect(isAllowed(grant, { repositoryId: "repo-a", path, capability: "read" })).toBe(true);
    expect(isAllowed(grant, { repositoryId: "repo-b", path, capability: "read" })).toBe(false);
    expect(isAllowed(grant, { repositoryId: "repo-a", path, capability: "deploy" })).toBe(false);
    expect(isAllowed(grant, { repositoryId: "repo-a", path, capability: "delete" })).toBe(false);
  });

  it("authorizes a checksum sidecar through its parent file path", () => {
    const vector = CHECKSUM_PARENT_AUTHORIZATION_VECTOR;
    const prefix = parseDecodedLogicalPath(vector.grantPrefix);
    const parentAuthorizationPath = parseDecodedLogicalPath(vector.authorizationPath);
    const directChecksumPath = parseDecodedLogicalPath(vector.checksumPath);

    expect(covers(prefix, parentAuthorizationPath)).toBe(true);
    expect(covers(prefix, directChecksumPath)).toBe(false);
    expect(vector.parentAuthorized).toBe(true);
    expect(vector.directChecksumAuthorized).toBe(false);
  });
});
