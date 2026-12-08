import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  compareBootstrapSecrets,
  isHighEntropyBootstrapSecret,
} from "../../src/application/bootstrap";
import {
  type AuthorizationRepository,
  AuthorizationService,
  createTokenMaterial,
  parseAuthorization,
  tokenSecretHash,
} from "../../src/application/tokens";
import { parseDecodedLogicalPath } from "../../src/domain/path";

function deterministicBytes(length: number, offset = 0): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index + offset) % 256);
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function basic(tokenId: string, secret: string): string {
  return `Basic ${Buffer.from(`${tokenId}:${secret}`, "utf8").toString("base64")}`;
}

describe("token material", () => {
  it("creates the exact ID/secret format and domain-separated digest", async () => {
    const material = await createTokenMaterial({
      randomBytes: deterministicBytes,
    });

    expect(material.tokenId).toBe("t_AAECAwQFBgcICQoL");
    expect(material.secret).toBe("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
    expect(material.tokenId).toMatch(/^t_[A-Za-z0-9_-]{16}$/);
    expect(material.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const expectedDigest = createHash("sha256")
      .update(Buffer.from(`${material.tokenId}\0${material.secret}`, "utf8"))
      .digest("hex");
    expect(material.secretHash).toBe(expectedDigest);
    expect(await tokenSecretHash(material.tokenId, material.secret)).toBe(expectedDigest);
    expect(material.secretHash).not.toContain(material.secret);
  });

  it("produces distinct high-entropy credentials", async () => {
    const first = await createTokenMaterial();
    const second = await createTokenMaterial();

    expect(first.tokenId).not.toBe(second.tokenId);
    expect(first.secret).not.toBe(second.secret);
    expect(first.secretHash).not.toBe(second.secretHash);
  });

  it.each(["t_x", `t_${"a".repeat(30)}`])(
    "accepts a custom token ID with no extra minimum length: %s",
    async (tokenId) => {
      const material = await createTokenMaterial({
        randomBytes: deterministicBytes,
        tokenId,
      });
      expect(material.tokenId).toBe(tokenId);
    },
  );

  it.each(["custom", `t_${"a".repeat(31)}`, "t_bad space", "t_é"])(
    "rejects an invalid custom token ID: %s",
    async (tokenId) => {
      await expect(
        createTokenMaterial({ randomBytes: deterministicBytes, tokenId }),
      ).rejects.toThrow(/Token ID is invalid/u);
    },
  );
});

describe("Authorization parser", () => {
  const tokenId = "t_AAECAwQFBgcICQoL";
  const secret = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

  it("treats Basic and Bearer as the same credential", () => {
    const basicCredential = parseAuthorization(basic(tokenId, secret));
    const bearerCredential = parseAuthorization(`Bearer ${tokenId}.${secret}`);

    expect(basicCredential).toEqual({
      kind: "valid",
      credential: { tokenId, secret },
    });
    expect(bearerCredential).toEqual(basicCredential);
  });

  it("authorizes a short custom token ID", () => {
    expect(parseAuthorization(basic("t_x", secret))).toEqual({
      kind: "valid",
      credential: { tokenId: "t_x", secret },
    });
    expect(parseAuthorization(`Bearer t_x.${secret}`)).toEqual({
      kind: "valid",
      credential: { tokenId: "t_x", secret },
    });
  });

  it("accepts scheme names case-insensitively", () => {
    expect(parseAuthorization(basic(tokenId, secret).replace("Basic", "bAsIc"))).toEqual({
      kind: "valid",
      credential: { tokenId, secret },
    });
    expect(parseAuthorization(`bEaReR ${tokenId}.${secret}`)).toEqual({
      kind: "valid",
      credential: { tokenId, secret },
    });
  });

  it("distinguishes a missing header from a present invalid header", () => {
    expect(parseAuthorization(null)).toEqual({ kind: "none" });
    expect(parseAuthorization("")).toEqual({ kind: "invalid" });
  });

  it.each([
    "Basic",
    "Basic ",
    " Basic abc",
    "Basic  abc",
    "Digest abc",
    "Basic abc",
    `Basic ${Buffer.from(`${tokenId}:${secret}:extra`).toString("base64")}`,
    `Basic ${Buffer.from(`${tokenId}:${secret}\n`, "utf8").toString("base64")}`,
    `Bearer ${tokenId}.${secret}.extra`,
    `Bearer ${tokenId}:${secret}`,
    `Bearer ${tokenId}.${secret} extra`,
    `Bearer ${tokenId}.${secret}, Basic ${Buffer.from(`${tokenId}:${secret}`).toString("base64")}`,
    `Bearer ${tokenId.replace("t_", "x_")}.${secret}`,
    `Bearer ${tokenId}.${secret.slice(0, -1)}`,
    `Bearer ${tokenId}.\t${secret}`,
    `Bearer ${tokenId}.${secret}\u0000`,
  ])("rejects ambiguous or non-canonical header %j", (header) => {
    expect(parseAuthorization(header)).toEqual({ kind: "invalid" });
  });
});

describe("unknown token handling", () => {
  it("performs the same fixed-length hash path before returning 401", async () => {
    let hashCalls = 0;
    let repositoryCalls = 0;
    const repository: AuthorizationRepository = {
      findTokenById: async () => null,
      findRepositoryBySlug: async () => {
        repositoryCalls += 1;
        return null;
      },
      hasGrant: async () => false,
    };
    const service = new AuthorizationService(repository, {
      now: () => 1_000,
      tokenHasher: async () => {
        hashCalls += 1;
        return "0".repeat(64);
      },
    });

    const decision = await service.authorize(
      {
        tokenId: "t_AAECAwQFBgcICQoL",
        secret: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
      },
      {
        repositorySlug: "private",
        path: parseDecodedLogicalPath("com/acme/demo.jar"),
        capability: "read",
      },
    );

    expect(decision).toEqual({ kind: "unauthenticated" });
    expect(hashCalls).toBe(1);
    expect(repositoryCalls).toBe(0);
  });
});

describe("custom token authorization", () => {
  it("authorizes a short custom token ID after credential verification", async () => {
    const tokenId = "t_x";
    const secret = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const repository: AuthorizationRepository = {
      findTokenById: async (id) => ({
        id,
        label: "custom",
        secretHash: await tokenSecretHash(tokenId, secret),
        role: "service",
        expiresAt: 2_000,
        revokedAt: null,
      }),
      findRepositoryBySlug: async (slug) => ({
        id: "repository-id-0001",
        slug,
        visibility: "private",
        status: "active",
        versionPolicy: "release",
        allowRedeploy: false,
        revision: 1,
      }),
      hasGrant: async () => true,
    };
    const service = new AuthorizationService(repository, { now: () => 1_000 });

    await expect(
      service.authorize(
        { tokenId, secret },
        {
          repositorySlug: "private",
          path: parseDecodedLogicalPath("com/acme/demo.jar"),
          capability: "read",
        },
      ),
    ).resolves.toMatchObject({
      kind: "authorized",
      identity: {
        principal: { kind: "service", tokenId, role: "service" },
      },
    });
  });
});

describe("bootstrap secret", () => {
  const first = toBase64Url(deterministicBytes(32, 1));
  const second = toBase64Url(deterministicBytes(32, 2));

  it("requires at least 32 high-entropy bytes and compares digests", async () => {
    expect(isHighEntropyBootstrapSecret(first)).toBe(true);
    expect(
      isHighEntropyBootstrapSecret(Buffer.from(deterministicBytes(32, 3)).toString("hex")),
    ).toBe(true);
    expect(await compareBootstrapSecrets(first, first)).toBe(true);
    expect(await compareBootstrapSecrets(first, second)).toBe(false);
    expect(await compareBootstrapSecrets(first, `${first}A`)).toBe(false);
  });

  it.each(["", "short", "A".repeat(43), "AB".repeat(32), `${first}\n`])(
    "rejects a low-entropy or non-canonical value %j",
    (value) => {
      expect(isHighEntropyBootstrapSecret(value)).toBe(false);
    },
  );
});
