import { parentCanonicalPath } from "../../domain/path";
import type { PublishedFile, PublishOutcome, UploadOperation } from "../../domain/publication";
import type { CanonicalPath, PublishOutcomeKind, UploadState } from "../../domain/types";

export interface UploadOperationRow {
  readonly id: string;
  readonly repository_id: string;
  readonly path: string;
  readonly object_key: string;
  readonly actor_token_id: string;
  readonly repository_revision: number;
  readonly state: UploadState;
  readonly multipart_id: string | null;
  readonly created_at: number;
  readonly expires_at: number;
  readonly retired_at: number | null;
  readonly outcome: PublishOutcomeKind | null;
  readonly stored_size: number | null;
  readonly stored_r2_etag: string | null;
  readonly stored_md5: string | null;
  readonly stored_sha1: string | null;
  readonly stored_sha256: string | null;
  readonly stored_sha512: string | null;
  readonly outcome_path: string | null;
  readonly outcome_upload_id: string | null;
  readonly outcome_object_key: string | null;
  readonly outcome_size: number | null;
  readonly outcome_md5: string | null;
  readonly outcome_sha1: string | null;
  readonly outcome_sha256: string | null;
  readonly outcome_sha512: string | null;
  readonly outcome_content_type: string | null;
  readonly outcome_committed_at: number | null;
  readonly outcome_revision: number | null;
}

export interface PublishedFileRow {
  readonly repository_id: string;
  readonly path: string;
  readonly parent_path: string;
  readonly name: string;
  readonly upload_id: string;
  readonly object_key: string;
  readonly size: number;
  readonly md5: string;
  readonly sha1: string;
  readonly sha256: string;
  readonly sha512: string;
  readonly content_type: string;
  readonly committed_at: number;
  readonly revision: number;
}

export interface PublishSnapshotRow {
  readonly outcome: PublishOutcomeKind;
  readonly outcome_path: string;
  readonly outcome_upload_id: string;
  readonly outcome_object_key: string;
  readonly outcome_size: number;
  readonly outcome_md5: string;
  readonly outcome_sha1: string;
  readonly outcome_sha256: string;
  readonly outcome_sha512: string;
  readonly outcome_content_type: string;
  readonly outcome_committed_at: number;
  readonly outcome_revision: number;
}

export function toUploadOperation(row: UploadOperationRow): UploadOperation {
  return {
    id: row.id,
    repositoryId: row.repository_id,
    path: row.path as CanonicalPath,
    objectKey: row.object_key,
    actorTokenId: row.actor_token_id,
    repositoryRevision: row.repository_revision,
    state: row.state,
    multipartId: row.multipart_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    retiredAt: row.retired_at,
    outcome: publishOutcomeFromRow(row),
    storedObject:
      row.stored_size === null ||
      row.stored_r2_etag === null ||
      row.stored_md5 === null ||
      row.stored_sha1 === null ||
      row.stored_sha256 === null ||
      row.stored_sha512 === null
        ? null
        : {
            key: row.object_key,
            size: row.stored_size,
            digests: {
              md5: row.stored_md5,
              sha1: row.stored_sha1,
              sha256: row.stored_sha256,
              sha512: row.stored_sha512,
            },
            r2Etag: row.stored_r2_etag,
          },
  };
}

function publishOutcomeFromRow(row: UploadOperationRow): PublishOutcome | null {
  const outcomePath = row.outcome_path;
  if (
    row.outcome === null ||
    outcomePath === null ||
    row.outcome_upload_id === null ||
    row.outcome_object_key === null ||
    row.outcome_size === null ||
    row.outcome_md5 === null ||
    row.outcome_sha1 === null ||
    row.outcome_sha256 === null ||
    row.outcome_sha512 === null ||
    row.outcome_content_type === null ||
    row.outcome_committed_at === null ||
    row.outcome_revision === null
  ) {
    return null;
  }
  const path = outcomePath as CanonicalPath;
  return {
    kind: row.outcome,
    file: {
      repositoryId: row.repository_id,
      path,
      parentPath: parentCanonicalPath(path),
      name: outcomePath.slice(outcomePath.lastIndexOf("/") + 1),
      uploadId: row.outcome_upload_id,
      objectKey: row.outcome_object_key,
      size: row.outcome_size,
      digests: {
        md5: row.outcome_md5,
        sha1: row.outcome_sha1,
        sha256: row.outcome_sha256,
        sha512: row.outcome_sha512,
      },
      contentType: row.outcome_content_type,
      committedAt: row.outcome_committed_at,
      revision: row.outcome_revision,
    },
  };
}

export function toPublishedFile(row: PublishedFileRow): PublishedFile {
  return {
    repositoryId: row.repository_id,
    path: row.path as CanonicalPath,
    parentPath: row.parent_path as CanonicalPath,
    name: row.name,
    uploadId: row.upload_id,
    objectKey: row.object_key,
    size: row.size,
    digests: {
      md5: row.md5,
      sha1: row.sha1,
      sha256: row.sha256,
      sha512: row.sha512,
    },
    contentType: row.content_type,
    committedAt: row.committed_at,
    revision: row.revision,
  };
}

export function toPublishOutcome(row: PublishSnapshotRow, repositoryId: string): PublishOutcome {
  const outcomePath = row.outcome_path as CanonicalPath;
  return {
    kind: row.outcome,
    file: {
      repositoryId,
      path: outcomePath,
      parentPath: parentCanonicalPath(outcomePath),
      name: row.outcome_path.slice(row.outcome_path.lastIndexOf("/") + 1),
      uploadId: row.outcome_upload_id,
      objectKey: row.outcome_object_key,
      size: row.outcome_size,
      digests: {
        md5: row.outcome_md5,
        sha1: row.outcome_sha1,
        sha256: row.outcome_sha256,
        sha512: row.outcome_sha512,
      },
      contentType: row.outcome_content_type,
      committedAt: row.outcome_committed_at,
      revision: row.outcome_revision,
    },
  };
}
