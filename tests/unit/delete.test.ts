import { describe, expect, it, vi } from "vitest";

import {
  type DeleteCatalogPort,
  type DeleteCommitInput,
  type DeleteRequest,
  type DeleteResult,
  DeleteService,
  type DeleteServiceError,
  DIRECTORY_DELETE_MAX_FILES,
  type DirectoryDeleteCommitInput,
  type DirectoryDeleteRequest,
  type DirectoryDeleteResult,
  type DirectorySnapshot,
} from "../../src/application/delete";
import { parseDecodedLogicalPath } from "../../src/domain/path";
import {
  directoryEtag,
  type PublishedFile,
  type RepositorySnapshot,
} from "../../src/domain/publication";
import type { CanonicalPath } from "../../src/domain/types";

const repository: RepositorySnapshot = {
  id: "11111111-1111-4111-8111-111111111111",
  slug: "releases",
  visibility: "private",
  versionPolicy: "release",
  allowRedeploy: false,
  status: "active",
  revision: 7,
};

const file: PublishedFile = {
  repositoryId: repository.id,
  path: parseDecodedLogicalPath("com/acme/demo/1.0/demo-1.0.jar"),
  parentPath: parseDecodedLogicalPath("com/acme/demo/1.0"),
  name: "demo-1.0.jar",
  uploadId: "upload-current",
  objectKey: "repositories/repo/objects/upload-current",
  size: 123,
  digests: {
    md5: "a".repeat(32),
    sha1: "a".repeat(40),
    sha256: "a".repeat(64),
    sha512: "a".repeat(128),
  },
  contentType: "application/java-archive",
  committedAt: 1_800_000_000_000,
  revision: 4,
};

function request(overrides: Partial<DeleteRequest> = {}): DeleteRequest {
  return {
    actorTokenId: "t_abcdefghijklmnop",
    actorRole: "service",
    repositoryId: repository.id,
    path: file.path,
    ifMatch: null,
    requiredCapabilities: ["read", "delete"],
    requirePrecondition: false,
    requestId: "req_delete_test",
    ...overrides,
  };
}

const directory: DirectorySnapshot = {
  repositoryId: repository.id,
  path: parseDecodedLogicalPath("com/acme/demo"),
  revision: 3,
  createdAt: 1_700_000_000_000,
  fileCount: 4,
};

function directoryRequest(overrides: Partial<DirectoryDeleteRequest> = {}): DirectoryDeleteRequest {
  return {
    actorTokenId: "t_abcdefghijklmnop",
    actorRole: "service",
    repositoryId: repository.id,
    path: directory.path,
    ifMatch: directoryEtag(directory.revision, directory.createdAt),
    requiredCapabilities: ["read", "delete"],
    requirePrecondition: true,
    requestId: "req_directory_delete_test",
    ...overrides,
  };
}

function catalog(overrides: Partial<DeleteCatalogPort> = {}): DeleteCatalogPort {
  return {
    authorize: vi.fn(async () => repository),
    findFile: vi.fn(async () => file),
    findRetiredFile: vi.fn(async () => null),
    deleteFile: vi.fn(
      async (input: DeleteCommitInput): Promise<DeleteResult> => ({
        kind: "deleted",
        file: input.expectedFile,
      }),
    ),
    findDirectory: vi.fn(async () => directory),
    deleteDirectory: vi.fn(
      async (input: DirectoryDeleteCommitInput): Promise<DirectoryDeleteResult> => ({
        kind: "deleted",
        directory: input.expectedDirectory,
        deletedFiles: input.expectedDirectory.fileCount,
      }),
    ),
    ...overrides,
  };
}

describe("DeleteService", () => {
  it("requires a file precondition only after path authorization succeeds", async () => {
    const port = catalog();
    const service = new DeleteService({ catalog: port });

    await expect(
      service.delete(request({ requirePrecondition: true, ifMatch: null })),
    ).rejects.toMatchObject({
      code: "PRECONDITION_REQUIRED",
    } satisfies Partial<DeleteServiceError>);
    expect(port.authorize).toHaveBeenCalledWith({
      actorTokenId: "t_abcdefghijklmnop",
      actorRole: "service",
      repositoryId: repository.id,
      path: file.path,
      requiredCapabilities: ["read", "delete"],
    });
    expect(port.findFile).not.toHaveBeenCalled();
    expect(port.deleteFile).not.toHaveBeenCalled();
  });

  it("treats a missing file as an idempotent no-op when no precondition was supplied", async () => {
    const port = catalog({ findFile: vi.fn(async () => null) });
    const service = new DeleteService({ catalog: port });

    await expect(
      service.delete(request({ requirePrecondition: false, ifMatch: null })),
    ).resolves.toEqual({ kind: "missing" });
    expect(port.deleteFile).not.toHaveBeenCalled();
  });

  it("returns missing for a never-published path even when If-Match is present", async () => {
    const port = catalog({ findFile: vi.fn(async () => null) });
    const service = new DeleteService({ catalog: port });
    const ifMatch = `"${"f".repeat(64)}"`;

    await expect(service.delete(request({ requirePrecondition: true, ifMatch }))).resolves.toEqual({
      kind: "missing",
    });
    expect(port.findRetiredFile).toHaveBeenCalledWith(repository.id, file.path, "f".repeat(64));
    expect(port.deleteFile).not.toHaveBeenCalled();
  });

  it("reconciles a matching retired outcome after a committed delete response is lost", async () => {
    const port = catalog({
      findFile: vi.fn(async () => null),
      findRetiredFile: vi.fn(async () => file),
    });
    const service = new DeleteService({ catalog: port });
    const ifMatch = `"${file.digests.sha256}"`;

    await expect(service.delete(request({ requirePrecondition: true, ifMatch }))).resolves.toEqual({
      kind: "deleted",
      file,
    });
    expect(port.findRetiredFile).toHaveBeenCalledWith(
      repository.id,
      file.path,
      file.digests.sha256,
    );
    expect(port.deleteFile).not.toHaveBeenCalled();
  });

  it("rejects a stale strong file tag without reaching the atomic delete", async () => {
    const port = catalog();
    const service = new DeleteService({ catalog: port });

    await expect(
      service.delete(
        request({
          requirePrecondition: true,
          ifMatch: `"${"f".repeat(64)}"`,
        }),
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    } satisfies Partial<DeleteServiceError>);
    expect(port.deleteFile).not.toHaveBeenCalled();
  });

  it("delegates the exact current file identity to the atomic adapter", async () => {
    const port = catalog();
    const service = new DeleteService({ catalog: port });
    const ifMatch = `"${file.digests.sha256}"`;

    await expect(service.delete(request({ requirePrecondition: true, ifMatch }))).resolves.toEqual({
      kind: "deleted",
      file,
    });
    expect(port.deleteFile).toHaveBeenCalledWith({
      actorTokenId: "t_abcdefghijklmnop",
      actorRole: "service",
      repository,
      expectedFile: file,
      ifMatch,
      requiredCapabilities: ["read", "delete"],
      requestId: "req_delete_test",
    });
  });

  it("validates the canonical path at the application boundary", async () => {
    const service = new DeleteService({ catalog: catalog() });
    const invalidPath = "../secret.jar" as CanonicalPath;

    await expect(service.delete(request({ path: invalidPath }))).rejects.toMatchObject({
      code: "INVALID_INPUT",
    } satisfies Partial<DeleteServiceError>);
  });
});

describe("DeleteService recursive directory deletion", () => {
  it("requires a directory precondition only after directory authorization succeeds", async () => {
    const port = catalog();
    const service = new DeleteService({ catalog: port });

    await expect(
      service.deleteDirectory(directoryRequest({ ifMatch: null, requirePrecondition: true })),
    ).rejects.toMatchObject({
      code: "PRECONDITION_REQUIRED",
    } satisfies Partial<DeleteServiceError>);
    expect(port.authorize).toHaveBeenCalledWith({
      actorTokenId: "t_abcdefghijklmnop",
      actorRole: "service",
      repositoryId: repository.id,
      path: directory.path,
      requiredCapabilities: ["read", "delete"],
    });
    expect(port.findDirectory).not.toHaveBeenCalled();
    expect(port.deleteDirectory).not.toHaveBeenCalled();
  });

  it("rejects the repository root, wildcard, checksum, and non-canonical directory paths", async () => {
    const port = catalog();
    const service = new DeleteService({ catalog: port });
    const invalidPaths = [
      "",
      ".",
      "..",
      "../secret",
      "/com/acme",
      "com/acme/",
      "com//acme",
      "com/acme/*",
      "com/acme/demo.jar.sha1",
      "com/acme/demo.md5",
      "com\\acme",
      "com/%2e%2e/acme",
    ] as const;

    for (const path of invalidPaths) {
      await expect(
        service.deleteDirectory(directoryRequest({ path: path as CanonicalPath })),
        path,
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
      } satisfies Partial<DeleteServiceError>);
    }
    expect(port.authorize).not.toHaveBeenCalled();
    expect(port.deleteDirectory).not.toHaveBeenCalled();
  });

  it("returns missing for a directory that does not exist", async () => {
    const port = catalog({ findDirectory: vi.fn(async () => null) });
    const service = new DeleteService({ catalog: port });

    await expect(service.deleteDirectory(directoryRequest())).resolves.toEqual({
      kind: "missing",
    });
    expect(port.deleteDirectory).not.toHaveBeenCalled();
  });

  it("rejects stale directory tags and wildcard tags still bind the snapshot", async () => {
    const port = catalog();
    const service = new DeleteService({ catalog: port });

    await expect(
      service.deleteDirectory(directoryRequest({ ifMatch: `"${"f".repeat(64)}"` })),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    } satisfies Partial<DeleteServiceError>);
    expect(port.deleteDirectory).not.toHaveBeenCalled();

    await expect(
      service.deleteDirectory(directoryRequest({ ifMatch: "*" })),
    ).resolves.toMatchObject({ kind: "deleted" });
    expect(port.deleteDirectory).toHaveBeenCalledTimes(1);
  });

  it("rejects directories above the recursive delete file limit before mutation", async () => {
    const port = catalog({
      findDirectory: vi.fn(async () => ({
        ...directory,
        fileCount: DIRECTORY_DELETE_MAX_FILES + 1,
      })),
    });
    const service = new DeleteService({ catalog: port });

    await expect(service.deleteDirectory(directoryRequest())).rejects.toMatchObject({
      code: "DIRECTORY_TOO_LARGE",
    } satisfies Partial<DeleteServiceError>);
    expect(port.deleteDirectory).not.toHaveBeenCalled();
  });

  it("delegates the exact directory snapshot and metadata to the atomic adapter", async () => {
    const port = catalog();
    const service = new DeleteService({ catalog: port });
    const ifMatch = directoryEtag(directory.revision, directory.createdAt);

    await expect(service.deleteDirectory(directoryRequest())).resolves.toEqual({
      kind: "deleted",
      directory,
      deletedFiles: directory.fileCount,
    });
    expect(port.deleteDirectory).toHaveBeenCalledWith({
      actorTokenId: "t_abcdefghijklmnop",
      actorRole: "service",
      repository,
      expectedDirectory: directory,
      ifMatch,
      requiredCapabilities: ["read", "delete"],
      requestId: "req_directory_delete_test",
    });
  });
});
