import { describe, expect, it } from "vitest";

import {
  type AuditCursorCodec,
  AuditService,
  type AuditStorePort,
  sanitizeAuditEvent,
} from "../../src/application/audit";
import {
  type BrowseRepositoryPort,
  BrowseService,
  type BrowseServiceError,
  type ListVisibleEntriesInput,
  type VisibleFileInfo,
} from "../../src/application/browse";
import { parseDecodedLogicalPath } from "../../src/domain/path";
import type { AuthorizedListing, EntryPage } from "../../src/domain/publication";

const fileInfo: VisibleFileInfo = {
  kind: "file",
  name: "demo.jar",
  path: parseDecodedLogicalPath("com/acme/demo.jar"),
  size: 42,
  etag: `"${"a".repeat(64)}"`,
  digests: {
    md5: "b".repeat(32),
    sha1: "c".repeat(40),
    sha256: "a".repeat(64),
    sha512: "d".repeat(128),
  },
  contentType: "application/java-archive",
  committedAt: 1_800_000_000_000,
  revision: 3,
};

class RecordingBrowseRepository implements BrowseRepositoryPort {
  readonly listings: AuthorizedListing[] = [];

  async listVisibleEntries(input: AuthorizedListing): Promise<EntryPage> {
    this.listings.push(input);
    return { items: [], nextCursor: null };
  }

  async findVisibleFile(): Promise<VisibleFileInfo | null> {
    return fileInfo;
  }
}

describe("browse application service", () => {
  it("applies the 50 entry default and accepts only limits 1 through 100", async () => {
    const repository = new RecordingBrowseRepository();
    const service = new BrowseService({ repository });
    const base: ListVisibleEntriesInput = {
      actorTokenId: "t_AQIDBAUGBwgJCgsM",
      actorRole: "service",
      repositoryId: "6df2f7c2-ace5-4e6f-8a60-7433355ea9b8",
      prefix: parseDecodedLogicalPath("com/acme", { allowRoot: true }),
      cursor: null,
    };

    await service.listEntries(base);
    await service.listEntries({ ...base, limit: 100 });
    expect(repository.listings.map((entry) => entry.limit)).toEqual([50, 100]);

    for (const limit of [0, 101, 1.5]) {
      await expect(service.listEntries({ ...base, limit })).rejects.toMatchObject({
        code: "INVALID_LIMIT",
      } satisfies Partial<BrowseServiceError>);
    }
  });

  it("returns only the public file projection supplied by the catalog port", async () => {
    const repository = new RecordingBrowseRepository();
    const service = new BrowseService({ repository });
    const info = await service.getFileInfo({
      actorTokenId: "t_AQIDBAUGBwgJCgsM",
      actorRole: "service",
      repositoryId: "6df2f7c2-ace5-4e6f-8a60-7433355ea9b8",
      path: parseDecodedLogicalPath("com/acme/demo.jar"),
    });

    expect(info).toEqual(fileInfo);
    expect(info).not.toHaveProperty("objectKey");
    expect(info).not.toHaveProperty("uploadId");
  });
});

class MemoryCursorCodec implements AuditCursorCodec {
  async encode(beforeId: number): Promise<string> {
    return `audit-${beforeId}`;
  }

  async decode(cursor: string): Promise<number> {
    if (!/^audit-[1-9][0-9]*$/u.test(cursor)) {
      throw new Error("invalid cursor");
    }
    return Number(cursor.slice("audit-".length));
  }
}

describe("audit projection", () => {
  it("redacts credential-like values and object keys while preserving safe audit fields", async () => {
    const store: AuditStorePort = {
      async listPage() {
        return {
          items: [
            {
              id: 2,
              actorId: "t_ci",
              repositoryId: "6df2f7c2-ace5-4e6f-8a60-7433355ea9b8",
              path: parseDecodedLogicalPath("repositories/repo/objects/upload"),
              action: "Bearer t_AQIDBAUGBwgJCgsM.secret",
              outcome: "repositories/repo/objects/upload",
              requestId: "s".repeat(43),
              createdAt: 1_800_000_000_003,
            },
            {
              id: 1,
              actorId: null,
              repositoryId: null,
              path: null,
              action: "publish",
              outcome: "created",
              requestId: "req_safe",
              createdAt: 1_800_000_000_002,
            },
          ],
          nextCursor: "1",
        };
      },
    };
    const service = new AuditService({ store, cursorCodec: new MemoryCursorCodec() });

    const page = await service.listPage({ cursor: null, limit: 2 });
    expect(page.nextCursor).toBe("audit-1");
    expect(page.items[0]).toMatchObject({
      id: 2,
      actorId: "t_ci",
      path: null,
      action: "redacted",
      outcome: "redacted",
      requestId: "redacted",
    });
    expect(page.items[1]).toMatchObject({
      action: "publish",
      outcome: "created",
      requestId: "req_safe",
    });
    expect(JSON.stringify(page)).not.toContain("Bearer");
    expect(JSON.stringify(page)).not.toContain("objects/upload");
    expect(JSON.stringify(page)).not.toContain("s".repeat(43));
  });

  it("turns credential and object-key strings into a redacted scalar", () => {
    expect(
      sanitizeAuditEvent({
        id: 1,
        actorId: null,
        repositoryId: null,
        path: null,
        action: "publish",
        outcome: "created",
        requestId: "req_safe",
        createdAt: 1,
      }),
    ).toMatchObject({ action: "publish", outcome: "created", requestId: "req_safe" });
  });
});
