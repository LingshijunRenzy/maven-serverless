import { constantTimeDigestEqual, createTokenMaterial, type RandomBytes } from "./tokens";

const MINIMUM_BOOTSTRAP_SECRET_BYTES = 32;
const MAXIMUM_BOOTSTRAP_SECRET_BYTES = 512;
const ADMIN_TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;
const textEncoder = new TextEncoder();

export interface BootstrapRepository {
  readonly id: string;
  readonly slug: "releases" | "snapshots" | "private";
  readonly displayName: string;
  readonly versionPolicy: "release" | "snapshot" | "mixed";
  readonly allowRedeploy: boolean;
}

export interface BootstrapInstallation {
  readonly initializedAt: number;
  readonly adminToken: {
    readonly id: string;
    readonly label: string;
    readonly secretHash: string;
    readonly expiresAt: number;
  };
  readonly repositories: readonly BootstrapRepository[];
  readonly audit: {
    readonly requestId: string;
    readonly action: "bootstrap";
    readonly outcome: "created";
  };
}

export interface BootstrapStore {
  isInitialized(): Promise<boolean>;
  install(input: BootstrapInstallation): Promise<void>;
}

export interface BootstrapSuccess {
  readonly initializedAt: number;
  readonly token: {
    readonly tokenId: string;
    readonly secret: string;
    readonly role: "admin";
    readonly expiresAt: number;
  };
}

export interface BootstrapServiceOptions {
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly randomBytes?: RandomBytes;
}

export class BootstrapAlreadyInitializedError extends Error {
  constructor() {
    super("Installation is already initialized");
    this.name = "BootstrapAlreadyInitializedError";
  }
}

export class BootstrapAuthenticationError extends Error {
  constructor() {
    super("Bootstrap secret is invalid");
    this.name = "BootstrapAuthenticationError";
  }
}

export class BootstrapConfigurationError extends Error {
  constructor() {
    super("Bootstrap configuration is unavailable");
    this.name = "BootstrapConfigurationError";
  }
}

export class BootstrapStorageError extends Error {
  constructor() {
    super("Bootstrap storage is unavailable");
    this.name = "BootstrapStorageError";
  }
}

function decodeBootstrapSecret(value: string): Uint8Array | null {
  const bytes = textEncoder.encode(value);
  if (
    bytes.byteLength < MINIMUM_BOOTSTRAP_SECRET_BYTES ||
    bytes.byteLength > MAXIMUM_BOOTSTRAP_SECRET_BYTES ||
    Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  ) {
    return null;
  }
  if (new Set(bytes).size < 16) {
    return null;
  }
  return bytes;
}

export function isHighEntropyBootstrapSecret(value: string): boolean {
  return decodeBootstrapSecret(value) !== null;
}

async function digestSecret(secret: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(secret)));
}

export async function compareBootstrapSecrets(actual: string, expected: string): Promise<boolean> {
  if (!isHighEntropyBootstrapSecret(actual) || !isHighEntropyBootstrapSecret(expected)) {
    return false;
  }
  const [actualDigest, expectedDigest] = await Promise.all([
    digestSecret(actual),
    digestSecret(expected),
  ]);
  return constantTimeDigestEqual(actualDigest, expectedDigest);
}

export const DEFAULT_BOOTSTRAP_REPOSITORIES = [
  {
    slug: "releases",
    displayName: "Releases",
    versionPolicy: "release",
    allowRedeploy: false,
  },
  {
    slug: "snapshots",
    displayName: "Snapshots",
    versionPolicy: "snapshot",
    allowRedeploy: true,
  },
  {
    slug: "private",
    displayName: "Private",
    versionPolicy: "mixed",
    allowRedeploy: false,
  },
] as const satisfies readonly Omit<BootstrapRepository, "id">[];

function validRequestId(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 200 &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  );
}

export class BootstrapService {
  readonly #store: BootstrapStore;
  readonly #configuredBootstrapSecret: string | undefined;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #randomBytes: RandomBytes | undefined;

  constructor(
    store: BootstrapStore,
    configuredBootstrapSecret: string | undefined,
    options: BootstrapServiceOptions = {},
  ) {
    this.#store = store;
    this.#configuredBootstrapSecret = configuredBootstrapSecret;
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? (() => crypto.randomUUID());
    this.#randomBytes = options.randomBytes;
  }

  async isInitialized(): Promise<boolean> {
    try {
      return await this.#store.isInitialized();
    } catch {
      throw new BootstrapStorageError();
    }
  }

  async initialize(requestSecret: string, requestId: string): Promise<BootstrapSuccess> {
    if (await this.isInitialized()) {
      throw new BootstrapAlreadyInitializedError();
    }
    if (!validRequestId(requestId)) {
      throw new BootstrapConfigurationError();
    }
    const expectedSecret = this.#configuredBootstrapSecret;
    if (expectedSecret === undefined || !isHighEntropyBootstrapSecret(expectedSecret)) {
      throw new BootstrapConfigurationError();
    }
    if (!(await compareBootstrapSecrets(requestSecret, expectedSecret))) {
      throw new BootstrapAuthenticationError();
    }

    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new BootstrapConfigurationError();
    }
    const adminToken = await createTokenMaterial(
      this.#randomBytes === undefined ? {} : { randomBytes: this.#randomBytes },
    );
    const repositories: readonly BootstrapRepository[] = DEFAULT_BOOTSTRAP_REPOSITORIES.map(
      (repository) => ({ ...repository, id: this.#newId() }),
    );
    const expiresAt = now + ADMIN_TOKEN_LIFETIME_MS;
    const installation: BootstrapInstallation = {
      initializedAt: now,
      adminToken: {
        id: adminToken.tokenId,
        label: "Initial administrator",
        secretHash: adminToken.secretHash,
        expiresAt,
      },
      repositories,
      audit: {
        requestId,
        action: "bootstrap",
        outcome: "created",
      },
    };

    try {
      await this.#store.install(installation);
    } catch {
      try {
        if (await this.#store.isInitialized()) {
          throw new BootstrapAlreadyInitializedError();
        }
      } catch (error) {
        if (error instanceof BootstrapAlreadyInitializedError) {
          throw error;
        }
        throw new BootstrapStorageError();
      }
      throw new BootstrapStorageError();
    }

    return {
      initializedAt: now,
      token: {
        tokenId: adminToken.tokenId,
        secret: adminToken.secret,
        role: "admin",
        expiresAt,
      },
    };
  }
}
