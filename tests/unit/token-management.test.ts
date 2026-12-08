import { describe, expect, it } from "vitest";

import {
  TOKEN_MANAGEMENT_ERROR_CODES,
  TokenManagementError,
  TokenManagementService,
  type TokenManagementStore,
  type TokenRevokeInput,
  type TokenWriteInput,
} from "../../src/application/token-management";
import { parseDecodedLogicalPath } from "../../src/domain/path";

const TOKEN_ID = "t_AAECAwQFBgcICQoL";
const ACTOR_ID = "t_CQoLCw0ODxAREhMU";
const REPOSITORY_ID = "6df2f7c2-ace5-4e6f-8a60-7433355ea9b8";

class RecordingStore implements TokenManagementStore {
  readonly writes: TokenWriteInput[] = [];
  readonly revokes: TokenRevokeInput[] = [];

  async listTokens() {
    return [
      {
        tokenId: TOKEN_ID,
        tag: "CI",
        role: "service" as const,
        expiresAt: 1_000,
        revokedAt: null,
        createdAt: 500,
        grants: [
          {
            repositoryId: REPOSITORY_ID,
            prefix: parseDecodedLogicalPath("com/acme"),
            capability: "read" as const,
          },
        ],
      },
    ];
  }

  async createToken(input: TokenWriteInput): Promise<void> {
    this.writes.push(input);
  }

  async revokeToken(input: TokenRevokeInput): Promise<void> {
    this.revokes.push(input);
  }
}

function randomBytes(length: number, offset = 0): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index + offset) % 256);
}

describe("token management application service", () => {
  it("issues a service token with the 90-day default and exposes public metadata only", async () => {
    const store = new RecordingStore();
    const service = new TokenManagementService(store, {
      now: () => 10_000,
      randomBytes: randomBytes,
    });

    const issued = await service.issue(
      {
        tag: "CI publisher",
        role: "service",
        grants: [
          {
            repositoryId: REPOSITORY_ID,
            prefix: "com/acme",
            capability: "deploy",
          },
        ],
      },
      ACTOR_ID,
      "req_issue",
    );

    expect(issued.token).toMatchObject({
      tokenId: TOKEN_ID,
      tag: "CI publisher",
      role: "service",
      expiresAt: 10_000 + 90 * 24 * 60 * 60 * 1_000,
      revokedAt: null,
      createdAt: 10_000,
      status: "active",
    });
    expect(issued.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(issued.token)).not.toContain(issued.secret);
    expect(JSON.stringify(issued.token)).not.toContain("secretHash");
    expect(store.writes).toHaveLength(1);
    expect(store.writes[0]?.secretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(store.writes[0]?.secretHash).not.toContain(issued.secret);
  });

  it("uses 365 days for admin by default and rejects admin grants", async () => {
    const store = new RecordingStore();
    const service = new TokenManagementService(store, {
      now: () => 10_000,
      randomBytes,
    });

    const issued = await service.issue(
      { tag: "Replacement admin", role: "admin" },
      ACTOR_ID,
      "req_admin",
    );
    expect(issued.token.expiresAt).toBe(10_000 + 365 * 24 * 60 * 60 * 1_000);
    expect(issued.token.grants).toEqual([]);

    await expect(
      service.issue(
        {
          tag: "Invalid admin",
          role: "admin",
          grants: [
            {
              repositoryId: REPOSITORY_ID,
              prefix: "",
              capability: "read",
            },
          ],
        },
        ACTOR_ID,
        "req_admin_invalid",
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("accepts a custom token ID with an hour-based expiry", async () => {
    const store = new RecordingStore();
    const service = new TokenManagementService(store, { now: () => 10_000, randomBytes });
    const tokenId = "t_KuayueMavenCi001";
    const issued = await service.issue(
      { tokenId, tag: "CI publisher", role: "service", expiresIn: 2, expiresUnit: "hour" },
      ACTOR_ID,
      "req_custom_id",
    );

    expect(issued.token.tokenId).toBe(tokenId);
    expect(issued.token.tag).toBe("CI publisher");
    expect(issued.token.expiresAt).toBe(10_000 + 2 * 60 * 60 * 1_000);
    expect(store.writes[0]?.tokenId).toBe(tokenId);
    expect(store.writes[0]?.secretHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("represents a zero expiry as permanent", async () => {
    const store = new RecordingStore();
    const service = new TokenManagementService(store, { now: () => 10_000, randomBytes });
    const issued = await service.issue(
      { tag: "Permanent service", role: "service", expiresIn: 0, expiresUnit: "year" },
      ACTOR_ID,
      "req_permanent",
    );

    expect(issued.token.expiresAt).toBeNull();
    expect(issued.token.status).toBe("active");
    expect(store.writes[0]?.expiresAt).toBeNull();
  });

  it("rejects unknown roles, unsafe expiry, oversized/duplicate grants, and non-canonical prefixes", async () => {
    const service = new TokenManagementService(new RecordingStore(), {
      now: () => 10_000,
      randomBytes,
    });
    const validGrant = {
      repositoryId: REPOSITORY_ID,
      prefix: "com/acme",
      capability: "read",
    } as const;

    const invalidInputs: unknown[] = [
      { tag: "Owner", role: "owner" },
      { tag: "Too long", role: "service", expiresIn: 9, expiresUnit: "year" },
      { tag: "Incomplete duration", role: "service", expiresIn: 1 },
      { tag: "Incomplete permanent duration", role: "service", expiresIn: 0 },
      { tag: "Invalid ID", tokenId: "custom", role: "service" },
      { tag: "Oversized ID", tokenId: `t_${"a".repeat(31)}`, role: "service" },
      { tag: "", role: "service" },
      { tag: "\uD800", role: "service" },
      { tag: "x".repeat(201), role: "service" },
      { tag: "Trailing", role: "service", extra: true },
      { label: "Legacy field", role: "service" },
      { tag: "Legacy expiry", role: "service", expiresInDays: 30 },
      {
        tag: "Thirty-three",
        role: "service",
        grants: Array.from({ length: 33 }, (_, index) => ({
          ...validGrant,
          repositoryId: `repository-${index.toString().padStart(4, "0")}`,
        })),
      },
      { tag: "Duplicate", role: "service", grants: [validGrant, validGrant] },
      {
        tag: "Non-canonical",
        role: "service",
        grants: [{ ...validGrant, prefix: "/com/acme" }],
      },
    ];

    for (const input of invalidInputs) {
      await expect(service.issue(input, ACTOR_ID, "req_invalid")).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }
  });

  it("lists computed status and grants without private fields", async () => {
    const service = new TokenManagementService(new RecordingStore(), { now: () => 1_000 });
    const listed = await service.list();

    expect(listed.items).toEqual([
      {
        tokenId: TOKEN_ID,
        tag: "CI",
        role: "service",
        expiresAt: 1_000,
        revokedAt: null,
        createdAt: 500,
        status: "expired",
        grants: [
          {
            repositoryId: REPOSITORY_ID,
            prefix: "com/acme",
            capability: "read",
          },
        ],
      },
    ]);
    expect(JSON.stringify(listed)).not.toMatch(/secret|hash/i);
  });

  it("accepts the exact tag and grant-count boundaries", async () => {
    const store = new RecordingStore();
    const service = new TokenManagementService(store, {
      now: () => 10_000,
      randomBytes,
    });
    const grants = Array.from({ length: 32 }, (_, index) => ({
      repositoryId: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
      prefix: "",
      capability: "read" as const,
    }));

    const issued = await service.issue(
      {
        tag: "a".repeat(200),
        role: "service",
        grants,
      },
      ACTOR_ID,
      "req_boundary",
    );

    expect(issued.token.tag).toHaveLength(200);
    expect(issued.token.grants).toHaveLength(32);
    expect(store.writes[0]?.grants).toHaveLength(32);
  });

  it("delegates revoke exactly and preserves a typed policy outcome", async () => {
    const store = new RecordingStore();
    store.revokeToken = async (input) => {
      store.revokes.push(input);
      throw new TokenManagementError("LAST_ADMIN");
    };
    const service = new TokenManagementService(store, { now: () => 1_000 });

    await expect(service.revoke(TOKEN_ID, ACTOR_ID, "req_revoke")).rejects.toMatchObject({
      code: "LAST_ADMIN",
    });
    expect(store.revokes).toEqual([
      {
        tokenId: TOKEN_ID,
        actorTokenId: ACTOR_ID,
        requestId: "req_revoke",
        revokedAt: 1_000,
      },
    ]);
  });

  it("exports a stable error code set", () => {
    expect(TOKEN_MANAGEMENT_ERROR_CODES).toEqual([
      "INVALID_INPUT",
      "INVALID_GRANT_REPOSITORY",
      "TOKEN_ID_TAKEN",
      "TOKEN_NOT_FOUND",
      "LAST_ADMIN",
      "ACTOR_NOT_AUTHORIZED",
      "STORAGE_UNAVAILABLE",
    ]);
  });
});
