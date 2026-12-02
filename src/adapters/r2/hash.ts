import type { Digests } from "../../domain/types";
import { artifactStoreError, isArtifactStoreError } from "./errors";

const DIGEST_ALGORITHMS = [
  ["md5", "MD5"],
  ["sha1", "SHA-1"],
  ["sha256", "SHA-256"],
  ["sha512", "SHA-512"],
] as const;

type DigestAlgorithm = (typeof DIGEST_ALGORITHMS)[number][0];

function toLowerHex(buffer: ArrayBuffer): string {
  let output = "";
  for (const byte of new Uint8Array(buffer)) {
    output += byte.toString(16).padStart(2, "0");
  }
  return output;
}

export class RunningDigests {
  readonly #streams: Record<DigestAlgorithm, DigestStream>;
  readonly #writers: Record<
    DigestAlgorithm,
    WritableStreamDefaultWriter<ArrayBuffer | ArrayBufferView>
  >;
  readonly #digestPromises: Record<DigestAlgorithm, Promise<ArrayBuffer>>;
  #terminal = false;

  private constructor() {
    this.#streams = {
      md5: new crypto.DigestStream("MD5"),
      sha1: new crypto.DigestStream("SHA-1"),
      sha256: new crypto.DigestStream("SHA-256"),
      sha512: new crypto.DigestStream("SHA-512"),
    };
    this.#writers = {
      md5: this.#streams.md5.getWriter(),
      sha1: this.#streams.sha1.getWriter(),
      sha256: this.#streams.sha256.getWriter(),
      sha512: this.#streams.sha512.getWriter(),
    };
    this.#digestPromises = {
      md5: this.#streams.md5.digest,
      sha1: this.#streams.sha1.digest,
      sha256: this.#streams.sha256.digest,
      sha512: this.#streams.sha512.digest,
    };
  }

  static create(): RunningDigests {
    return new RunningDigests();
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.#terminal) {
      throw artifactStoreError("DIGEST_ERROR", "Digest streams are already closed");
    }
    if (chunk.byteLength === 0) {
      return;
    }
    try {
      await Promise.all(DIGEST_ALGORITHMS.map(([name]) => this.#writers[name].write(chunk)));
    } catch (error) {
      throw isArtifactStoreError(error)
        ? error
        : artifactStoreError("DIGEST_ERROR", "Could not hash the request body", error);
    }
  }

  async finish(): Promise<Digests> {
    if (this.#terminal) {
      throw artifactStoreError("DIGEST_ERROR", "Digest streams are already finished");
    }
    this.#terminal = true;
    try {
      await Promise.all(DIGEST_ALGORITHMS.map(([name]) => this.#writers[name].close()));
      const [md5, sha1, sha256, sha512] = await Promise.all([
        this.#digestPromises.md5,
        this.#digestPromises.sha1,
        this.#digestPromises.sha256,
        this.#digestPromises.sha512,
      ]);
      return {
        md5: toLowerHex(md5),
        sha1: toLowerHex(sha1),
        sha256: toLowerHex(sha256),
        sha512: toLowerHex(sha512),
      };
    } catch (error) {
      await this.abort();
      throw artifactStoreError("DIGEST_ERROR", "Could not finalize request digests", error);
    } finally {
      this.#releaseLocks();
    }
  }

  async abort(): Promise<void> {
    if (!this.#terminal) {
      this.#terminal = true;
    }
    const reason = new Error("Artifact upload was aborted");
    await Promise.allSettled(DIGEST_ALGORITHMS.map(([name]) => this.#writers[name].abort(reason)));
    await Promise.allSettled([
      this.#digestPromises.md5,
      this.#digestPromises.sha1,
      this.#digestPromises.sha256,
      this.#digestPromises.sha512,
    ]);
    this.#releaseLocks();
  }

  #releaseLocks(): void {
    for (const [name] of DIGEST_ALGORITHMS) {
      try {
        this.#writers[name].releaseLock();
      } catch {
        // A failed stream operation can already release the writer lock.
      }
    }
  }
}
