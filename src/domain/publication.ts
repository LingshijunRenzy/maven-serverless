import type {
  CanonicalPath,
  Digests,
  PublishOutcomeKind,
  RepositoryStatus,
  RepositoryVisibility,
  UploadState,
  VersionPolicy,
} from "./types";

export type TokenRole = "admin" | "service";

export const UPLOAD_SOURCE_LEASE_TTL_MS = 5 * 60_000;
export const UPLOAD_SOURCE_LEASE_RENEWAL_MS = 2 * 60_000;

export interface RepositorySnapshot {
  readonly id: string;
  readonly slug: string;
  readonly visibility: RepositoryVisibility;
  readonly versionPolicy: VersionPolicy;
  readonly allowRedeploy: boolean;
  readonly status: RepositoryStatus;
  readonly revision: number;
}

export interface StoredObject {
  readonly key: string;
  readonly size: number;
  readonly digests: Digests;
  readonly r2Etag: string;
}

export interface ArtifactStoreWriteInput {
  readonly key: string;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly contentLength: number | null;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  /**
   * Called once after R2 creates an internal multipart upload and before part 1.
   * CP05 must first persist uploading+NULL, then use this callback to journal the uploadId.
   */
  readonly onMultipartCreated: (multipartId: string) => Promise<void>;
}

export interface ArtifactStore {
  write(input: ArtifactStoreWriteInput): Promise<StoredObject>;
  head(key: string): Promise<{ size: number; r2Etag: string } | null>;
  read(
    key: string,
    range?: { offset: number; length: number },
  ): Promise<{
    body: ReadableStream<Uint8Array>;
    fullSize: number;
  } | null>;
  delete(key: string): Promise<void>;
  abortMultipart(key: string, multipartId: string): Promise<void>;
}

export interface PublishedFile {
  readonly repositoryId: string;
  readonly path: CanonicalPath;
  readonly parentPath: CanonicalPath;
  readonly name: string;
  readonly uploadId: string;
  readonly objectKey: string;
  readonly size: number;
  readonly digests: Digests;
  readonly contentType: string;
  readonly committedAt: number;
  readonly revision: number;
}

export interface WriteConditions {
  readonly ifMatch: string | null;
  readonly createOnly: boolean;
}

export interface AuthorizedUpload {
  readonly actorTokenId: string;
  readonly actorRole: TokenRole;
  readonly repository: RepositorySnapshot;
  readonly path: CanonicalPath;
  readonly conditions: WriteConditions;
}

export interface AuthorizedDelete {
  readonly actorTokenId: string;
  readonly actorRole: TokenRole;
  readonly repository: RepositorySnapshot;
  readonly path: CanonicalPath;
  readonly ifMatch: string | null;
}

export interface AuthorizedListing {
  readonly actorTokenId: string | null;
  readonly actorRole: TokenRole | null;
  readonly repositoryId: string;
  readonly prefix: CanonicalPath;
  readonly cursor: string | null;
  readonly limit: number;
}

export interface UploadOperation {
  readonly id: string;
  readonly repositoryId: string;
  readonly path: CanonicalPath;
  readonly objectKey: string;
  readonly actorTokenId: string;
  readonly repositoryRevision: number;
  readonly state: UploadState;
  readonly multipartId: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly retiredAt: number | null;
  readonly outcome: PublishOutcome | null;
  readonly storedObject: StoredObject | null;
}

export interface UploadAdmission {
  readonly gcBacklogLimit: number;
}

export type PublishOutcome =
  | {
      readonly kind: Extract<PublishOutcomeKind, "created">;
      readonly file: PublishedFile;
    }
  | {
      readonly kind: Extract<PublishOutcomeKind, "replaced">;
      readonly file: PublishedFile;
    }
  | {
      readonly kind: Extract<PublishOutcomeKind, "identical">;
      readonly file: PublishedFile;
    };

export interface DirectoryEntry {
  readonly kind: "directory";
  readonly name: string;
  readonly path: CanonicalPath;
  readonly etag: string;
  readonly updatedAt: number;
}

export function directoryEtag(revision: number, createdAt: number): string {
  return `"dir-r${revision}-${createdAt}"`;
}

export interface FileEntry {
  readonly kind: "file";
  readonly name: string;
  readonly path: CanonicalPath;
  readonly size: number;
  readonly etag: string;
  readonly updatedAt: number;
}

export type CatalogEntry = DirectoryEntry | FileEntry;

export interface EntryPage {
  readonly items: readonly CatalogEntry[];
  readonly nextCursor: string | null;
}

export interface GarbageOperation {
  readonly id: string;
  readonly objectKey: string;
  readonly state: UploadState;
  readonly multipartId: string | null;
}

export interface PublicationCatalog {
  reserve(input: AuthorizedUpload): Promise<UploadOperation>;
  markUploading(id: string, multipartId: string | null): Promise<void>;
  renewUploadLease(id: string): Promise<void>;
  recordMultipartId(id: string, multipartId: string): Promise<void>;
  markObjectReady(id: string, object: StoredObject): Promise<void>;
  markFailed(id: string): Promise<void>;
  publish(id: string, conditions: WriteConditions): Promise<PublishOutcome>;
  findFile(repositoryId: string, path: CanonicalPath): Promise<PublishedFile | null>;
  deleteFile(input: AuthorizedDelete): Promise<void>;
  listVisibleEntries(input: AuthorizedListing): Promise<EntryPage>;
  claimGarbage(now: number, limit: number): Promise<readonly GarbageOperation[]>;
}
