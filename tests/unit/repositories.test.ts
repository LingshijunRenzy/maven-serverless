import { describe, expect, it } from "vitest";

import {
  REPOSITORY_DEFAULT_PAGE_LIMIT,
  RepositoryManagementService,
  type RepositoryRecord,
  RepositoryServiceError,
  type RepositoryStore,
  repositoryEtag,
} from "../../src/application/repositories";
import type { Principal } from "../../src/application/tokens";

const REPOSITORY_ID = "11111111-1111-4111-8111-111111111111";
const ADMIN_TOKEN_ID = "t_AQIDBAUGBwgJCgsM";
const SERVICE_TOKEN_ID = "t_BQIDBAUGBwgJCgsM";

const admin: Principal = {
  kind: "admin",
  tokenId: ADMIN_TOKEN_ID,
  role: "admin",
};

const servicePrincipal: Principal = {
  kind: "service",
  tokenId: SERVICE_TOKEN_ID,
  role: "service",
};

function repository(overrides: Partial<RepositoryRecord> = {}): RepositoryRecord {
  return {
    id: REPOSITORY_ID,
    slug: "releases",
    displayName: "Releases",
    visibility: "private",
    versionPolicy: "release",
    allowRedeploy: false,
    status: "active",
    revision: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

class MemoryRepositoryStore implements RepositoryStore {
  readonly items = new Map<string, RepositoryRecord>();
  readonly calls: string[] = [];
  updateFailure: RepositoryServiceError | null = null;

  async listVisible(input: Parameters<RepositoryStore["listVisible"]>[0]) {
    this.calls.push("list");
    const visible = [...this.items.values()].filter((item) => {
      if (!input.includeInactive && item.status !== "active") {
        return false;
      }
      if (input.principal.kind === "admin") {
        return true;
      }
      return item.status === "active" && item.visibility === "public";
    });
    return {
      items: visible.slice(0, input.limit),
      nextCursor: null,
    };
  }

  async findVisibleById(input: Parameters<RepositoryStore["findVisibleById"]>[0]) {
    this.calls.push("get");
    const item = this.items.get(input.id);
    if (
      item === undefined ||
      (input.principal.kind !== "admin" && item.status !== "active") ||
      (input.principal.kind === "anonymous" && item.visibility !== "public") ||
      (input.principal.kind === "service" && item.visibility !== "public")
    ) {
      return null;
    }
    return item;
  }

  async findVisibleBySlug(input: Parameters<RepositoryStore["findVisibleBySlug"]>[0]) {
    this.calls.push("find-by-slug");
    const item = [...this.items.values()].find((candidate) => candidate.slug === input.slug);
    if (item === undefined || (input.principal.kind !== "admin" && item.status !== "active")) {
      return null;
    }
    if (
      input.principal.kind === "anonymous" &&
      (item.status !== "active" || item.visibility !== "public")
    ) {
      return null;
    }
    if (
      input.principal.kind === "service" &&
      (item.status !== "active" || item.visibility !== "public")
    ) {
      return null;
    }
    return item;
  }

  async create(input: Parameters<RepositoryStore["create"]>[0]) {
    this.calls.push("create");
    this.items.set(input.repository.id, input.repository);
    return input.repository;
  }

  async update(input: Parameters<RepositoryStore["update"]>[0]) {
    this.calls.push("update");
    if (this.updateFailure !== null) {
      throw this.updateFailure;
    }
    const current = this.items.get(input.id);
    if (current === undefined) {
      throw new RepositoryServiceError("NOT_FOUND");
    }
    if (current.revision !== input.expectedRevision) {
      throw new RepositoryServiceError("PRECONDITION_FAILED");
    }
    const updated = {
      ...current,
      ...input.changes,
      revision: current.revision + 1,
      updatedAt: input.now,
    };
    this.items.set(updated.id, updated);
    return updated;
  }
}

describe("repository management application service", () => {
  it("creates a private repository by default and preserves the immutable identity", async () => {
    const store = new MemoryRepositoryStore();
    const service = new RepositoryManagementService(store, {
      now: () => 2_000,
      randomUUID: () => REPOSITORY_ID,
    });

    const created = await service.create(
      admin,
      {
        slug: "releases",
        displayName: "Releases",
        versionPolicy: "release",
        allowRedeploy: false,
      },
      "req_create",
    );

    expect(created).toMatchObject({
      id: REPOSITORY_ID,
      slug: "releases",
      visibility: "private",
      status: "active",
      revision: 1,
      createdAt: 2_000,
      updatedAt: 2_000,
    });
    expect(repositoryEtag(created)).toBe('"repo-r1"');
  });

  it("rejects non-admin mutation and non-admin includeInactive requests", async () => {
    const store = new MemoryRepositoryStore();
    const service = new RepositoryManagementService(store);

    await expect(
      service.create(
        servicePrincipal,
        {
          slug: "releases",
          displayName: "Releases",
          visibility: "private",
          versionPolicy: "release",
          allowRedeploy: false,
        },
        "req_create",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      service.list(servicePrincipal, {
        includeInactive: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(store.calls).toEqual([]);
  });

  it("strictly validates create fields and rejects client-supplied identity", async () => {
    const store = new MemoryRepositoryStore();
    const service = new RepositoryManagementService(store, {
      randomUUID: () => REPOSITORY_ID,
    });

    await expect(
      service.create(
        admin,
        {
          id: REPOSITORY_ID,
          slug: "releases",
          displayName: "Releases",
          versionPolicy: "release",
          allowRedeploy: false,
        },
        "req_create",
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    await expect(
      service.create(
        admin,
        {
          slug: "Release_Repo",
          displayName: "Releases",
          versionPolicy: "release",
          allowRedeploy: false,
        },
        "req_create",
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    expect(store.calls).toEqual([]);
  });

  it("requires If-Match and maps stale revisions without mutating", async () => {
    const store = new MemoryRepositoryStore();
    store.items.set(REPOSITORY_ID, repository());
    const service = new RepositoryManagementService(store, {
      now: () => 2_000,
    });

    await expect(
      service.patch(admin, REPOSITORY_ID, { displayName: "Next" }, null, "req_missing"),
    ).rejects.toMatchObject({ code: "PRECONDITION_REQUIRED" });

    await expect(
      service.patch(admin, REPOSITORY_ID, { displayName: "Next" }, '"repo-r0"', "req_malformed"),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    await expect(
      service.patch(admin, REPOSITORY_ID, { displayName: "Next" }, '"repo-r2"', "req_stale"),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(store.items.get(REPOSITORY_ID)?.displayName).toBe("Releases");
  });

  it("updates editable fields and increments revision monotonically", async () => {
    const store = new MemoryRepositoryStore();
    store.items.set(REPOSITORY_ID, repository());
    const service = new RepositoryManagementService(store, {
      now: () => 2_000,
    });

    const updated = await service.patch(
      admin,
      REPOSITORY_ID,
      {
        displayName: "Stable",
        visibility: "public",
        versionPolicy: "mixed",
        allowRedeploy: true,
        status: "disabled",
      },
      '"repo-r1"',
      "req_update",
    );

    expect(updated).toMatchObject({
      id: REPOSITORY_ID,
      slug: "releases",
      displayName: "Stable",
      visibility: "public",
      versionPolicy: "mixed",
      allowRedeploy: true,
      status: "disabled",
      revision: 2,
      updatedAt: 2_000,
    });
    expect(repositoryEtag(updated)).toBe('"repo-r2"');
  });

  it("rejects id, slug, unknown, null, and empty PATCH fields", async () => {
    const store = new MemoryRepositoryStore();
    const service = new RepositoryManagementService(store);
    const invalidInputs: readonly unknown[] = [
      { id: REPOSITORY_ID },
      { slug: "renamed" },
      { unknown: true },
      { displayName: null },
      {},
    ];

    for (const input of invalidInputs) {
      await expect(
        service.patch(admin, REPOSITORY_ID, input, '"repo-r1"', "req_invalid"),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(store.calls).toEqual([]);
  });

  it("delegates slug lookup with validation", async () => {
    const store = new MemoryRepositoryStore();
    const record = repository({ visibility: "public" });
    store.items.set(record.id, record);
    const service = new RepositoryManagementService(store);
    const anonymous = { kind: "anonymous", tokenId: null, role: null } as const;

    await expect(service.findVisibleBySlug(anonymous, "releases")).resolves.toEqual(record);
    await expect(service.findVisibleBySlug(anonymous, "missing")).resolves.toBeNull();
    await expect(service.findVisibleBySlug(anonymous, "Bad_Slug")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(store.calls).toEqual(["find-by-slug", "find-by-slug"]);
  });

  it("uses bounded paging defaults for visible repositories", async () => {
    const store = new MemoryRepositoryStore();
    store.items.set(REPOSITORY_ID, repository({ visibility: "public" }));
    const service = new RepositoryManagementService(store);

    const anonymous = { kind: "anonymous", tokenId: null, role: null } as const;
    const page = await service.list(anonymous, {});
    expect(page.items).toHaveLength(1);

    await expect(service.list(anonymous, { limit: 0 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(service.list(anonymous, { limit: 101 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(REPOSITORY_DEFAULT_PAGE_LIMIT).toBe(50);
  });
});
