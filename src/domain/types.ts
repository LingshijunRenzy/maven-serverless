declare const canonicalPathBrand: unique symbol;

export type CanonicalPath = string & {
  readonly [canonicalPathBrand]: true;
};

export const CAPABILITIES = ["read", "deploy", "delete"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface Digests {
  readonly md5: string;
  readonly sha1: string;
  readonly sha256: string;
  readonly sha512: string;
}

export const REPOSITORY_VISIBILITIES = ["public", "private"] as const;
export type RepositoryVisibility = (typeof REPOSITORY_VISIBILITIES)[number];

export const REPOSITORY_STATUSES = ["active", "disabled", "archived"] as const;
export type RepositoryStatus = (typeof REPOSITORY_STATUSES)[number];

export const VERSION_POLICIES = ["release", "snapshot", "mixed"] as const;
export type VersionPolicy = (typeof VERSION_POLICIES)[number];

export const FILE_KINDS = ["artifact", "metadata", "checksum", "signature"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const UPLOAD_STATES = [
  "reserved",
  "uploading",
  "object_ready",
  "failed",
  "published",
  "retired",
  "gc_claimed",
  "collected",
] as const;
export type UploadState = (typeof UPLOAD_STATES)[number];

export const PUBLISH_OUTCOME_KINDS = ["created", "replaced", "identical"] as const;
export type PublishOutcomeKind = (typeof PUBLISH_OUTCOME_KINDS)[number];
