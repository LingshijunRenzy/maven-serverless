import type { ArtifactStore, PublishedFile } from "../domain/publication";
import type { CanonicalPath } from "../domain/types";

export const DOWNLOAD_SERVICE_ERROR_CODES = [
  "CATALOG_UNAVAILABLE",
  "R2_OBJECT_MISSING",
  "R2_OBJECT_INCONSISTENT",
] as const;

export type DownloadServiceErrorCode = (typeof DOWNLOAD_SERVICE_ERROR_CODES)[number];

export class DownloadServiceError extends Error {
  readonly code: DownloadServiceErrorCode;

  constructor(code: DownloadServiceErrorCode, message: string) {
    super(message);
    this.name = "DownloadServiceError";
    this.code = code;
  }
}

export interface DownloadServiceDependencies {
  readonly catalog: DownloadCatalogPort;
  readonly store: ArtifactStore;
}

export interface DownloadCatalogPort {
  findFile(repositoryId: string, path: CanonicalPath): Promise<PublishedFile | null>;
}

export class DownloadService {
  readonly #catalog: DownloadCatalogPort;
  readonly #store: ArtifactStore;

  constructor(dependencies: DownloadServiceDependencies) {
    this.#catalog = dependencies.catalog;
    this.#store = dependencies.store;
  }

  async findFile(repositoryId: string, path: CanonicalPath): Promise<PublishedFile | null> {
    try {
      return await this.#catalog.findFile(repositoryId, path);
    } catch {
      throw new DownloadServiceError("CATALOG_UNAVAILABLE", "Catalog storage is unavailable");
    }
  }

  async read(
    file: PublishedFile,
    range?: { readonly offset: number; readonly length: number },
  ): Promise<{ readonly body: ReadableStream<Uint8Array>; readonly fullSize: number }> {
    const object = await this.#store.read(file.objectKey, range);
    if (object === null) {
      throw new DownloadServiceError("R2_OBJECT_MISSING", "Published R2 object is missing");
    }
    if (object.fullSize !== file.size) {
      throw new DownloadServiceError(
        "R2_OBJECT_INCONSISTENT",
        "Published R2 object size does not match the catalog pointer",
      );
    }
    return object;
  }

  async verifyHead(file: PublishedFile): Promise<void> {
    const object = await this.#store.head(file.objectKey);
    if (object === null) {
      throw new DownloadServiceError("R2_OBJECT_MISSING", "Published R2 object is missing");
    }
    if (object.size !== file.size) {
      throw new DownloadServiceError(
        "R2_OBJECT_INCONSISTENT",
        "Published R2 object size does not match the catalog pointer",
      );
    }
  }
}
