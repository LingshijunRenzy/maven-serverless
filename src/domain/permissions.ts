import type { CanonicalPath, Capability } from "./types";

export interface PermissionGrant {
  readonly repositoryId: string;
  readonly prefix: CanonicalPath;
  readonly capability: Capability;
}

export interface PermissionRequest {
  readonly repositoryId: string;
  readonly path: CanonicalPath;
  readonly capability: Capability;
}

export interface PermissionCoverVector {
  readonly name: string;
  readonly prefix: string;
  readonly path: string;
  readonly expected: boolean;
}

export interface CapabilityIndependenceVector {
  readonly name: string;
  readonly granted: readonly Capability[];
  readonly required: Capability;
  readonly expected: boolean;
}

export const PERMISSION_COVER_VECTORS = [
  {
    name: "repository root covers every descendant",
    prefix: "",
    path: "com/acme/demo/1.0/demo-1.0.jar",
    expected: true,
  },
  {
    name: "an exact canonical prefix is covered",
    prefix: "com/acme",
    path: "com/acme",
    expected: true,
  },
  {
    name: "a complete descendant segment is covered",
    prefix: "com/acme",
    path: "com/acme/demo/1.0/demo-1.0.jar",
    expected: true,
  },
  {
    name: "com/acme does not cover com/acmecorp",
    prefix: "com/acme",
    path: "com/acmecorp/demo/1.0/demo-1.0.jar",
    expected: false,
  },
  {
    name: "path comparison is case sensitive",
    prefix: "com/Acme",
    path: "com/acme/demo/1.0/demo-1.0.jar",
    expected: false,
  },
  {
    name: "a descendant prefix does not cover its parent",
    prefix: "com/acme/demo",
    path: "com/acme",
    expected: false,
  },
] as const satisfies readonly PermissionCoverVector[];

export const CAPABILITY_INDEPENDENCE_VECTORS = [
  {
    name: "read is satisfied by read",
    granted: ["read"],
    required: "read",
    expected: true,
  },
  {
    name: "read does not imply deploy",
    granted: ["read"],
    required: "deploy",
    expected: false,
  },
  {
    name: "read does not imply delete",
    granted: ["read"],
    required: "delete",
    expected: false,
  },
  {
    name: "deploy does not imply read",
    granted: ["deploy"],
    required: "read",
    expected: false,
  },
  {
    name: "deploy does not imply delete",
    granted: ["deploy"],
    required: "delete",
    expected: false,
  },
  {
    name: "delete does not imply read",
    granted: ["delete"],
    required: "read",
    expected: false,
  },
  {
    name: "delete does not imply deploy",
    granted: ["delete"],
    required: "deploy",
    expected: false,
  },
  {
    name: "delete is satisfied by delete",
    granted: ["delete"],
    required: "delete",
    expected: true,
  },
  {
    name: "multiple independent grants can satisfy a requested capability",
    granted: ["read", "deploy"],
    required: "deploy",
    expected: true,
  },
] as const satisfies readonly CapabilityIndependenceVector[];

export const CHECKSUM_PARENT_AUTHORIZATION_VECTOR = {
  name: "checksum authorization uses the parent file path",
  grantPrefix: "com/acme/demo/1.0/demo-1.0.jar",
  checksumPath: "com/acme/demo/1.0/demo-1.0.jar.sha1",
  authorizationPath: "com/acme/demo/1.0/demo-1.0.jar",
  capability: "deploy",
  parentAuthorized: true,
  directChecksumAuthorized: false,
} as const satisfies {
  readonly name: string;
  readonly grantPrefix: string;
  readonly checksumPath: string;
  readonly authorizationPath: string;
  readonly capability: Capability;
  readonly parentAuthorized: boolean;
  readonly directChecksumAuthorized: boolean;
};

export function covers(prefix: CanonicalPath, path: CanonicalPath): boolean {
  return prefix === "" || path === prefix || path.startsWith(`${prefix}/`);
}

export function hasCapability(
  grantedCapabilities: readonly Capability[],
  requiredCapability: Capability,
): boolean {
  return grantedCapabilities.includes(requiredCapability);
}

export function isAllowed(grant: PermissionGrant, request: PermissionRequest): boolean {
  return (
    grant.repositoryId === request.repositoryId &&
    grant.capability === request.capability &&
    covers(grant.prefix, request.path)
  );
}
