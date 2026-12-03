import type {
  AuthorizedUpload,
  PublishedFile,
  PublishOutcome,
  StoredObject,
  UploadAdmission,
  UploadOperation,
  WriteConditions,
} from "../../domain/publication";
import type { CanonicalPath } from "../../domain/types";
import { type D1CatalogOptions, reservationTtl, sourceLeaseTtl } from "./clock";
import { D1CatalogDiagnostics } from "./diagnostics";
import { D1Operations } from "./operations";
import { D1Publication } from "./publication";

export type { D1CatalogOptions } from "./clock";

export class D1Catalog {
  readonly #operations: D1Operations;
  readonly #publication: D1Publication;

  constructor(db: D1Database, options: D1CatalogOptions = {}) {
    const now = options.now ?? Date.now;
    const ttl = reservationTtl(options);
    const sourceLeaseMs = sourceLeaseTtl(options);
    const diagnostics = new D1CatalogDiagnostics(db);
    this.#operations = new D1Operations(db, now, ttl, sourceLeaseMs, diagnostics);
    this.#publication = new D1Publication(db, now, diagnostics);
  }

  reserve(
    input: AuthorizedUpload,
    signal?: AbortSignal,
    admission?: UploadAdmission,
  ): Promise<UploadOperation> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    return this.#operations.reserve(input, admission);
  }

  markUploading(id: string, multipartId: string | null): Promise<void> {
    return this.#operations.markUploading(id, multipartId);
  }

  renewUploadLease(id: string): Promise<void> {
    return this.#operations.renewUploadLease(id);
  }

  recordMultipartId(id: string, multipartId: string): Promise<void> {
    return this.#operations.recordMultipartId(id, multipartId);
  }

  markObjectReady(id: string, object: StoredObject): Promise<void> {
    return this.#operations.markObjectReady(id, object);
  }

  markFailed(id: string): Promise<void> {
    return this.#operations.markFailed(id);
  }

  publish(id: string, conditions: WriteConditions): Promise<PublishOutcome> {
    return this.#publication.publish(id, conditions);
  }

  findFile(repositoryId: string, path: CanonicalPath): Promise<PublishedFile | null> {
    return this.#operations.findFile(repositoryId, path);
  }

  findOperation(id: string): Promise<UploadOperation | null> {
    return this.#operations.findOperation(id);
  }
}
