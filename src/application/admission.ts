export interface AdmissionLease {
  release(): void;
}

export class IsolateAdmission {
  readonly #name: string;
  readonly #capacity: number;
  #active = 0;

  constructor(name: string, capacity: number) {
    if (name.length === 0 || !Number.isSafeInteger(capacity) || capacity < 1) {
      throw new Error("Isolate admission configuration is invalid");
    }
    this.#name = name;
    this.#capacity = capacity;
  }

  get name(): string {
    return this.#name;
  }

  get activeCount(): number {
    return this.#active;
  }

  tryAcquire(): AdmissionLease | null {
    if (this.#active >= this.#capacity) {
      return null;
    }
    this.#active += 1;
    let released = false;
    return {
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.#active -= 1;
      },
    };
  }
}

const isolateAdmissionPools = new Map<string, IsolateAdmission>();

export function getIsolateAdmission(name: string, capacity: number): IsolateAdmission {
  const key = `${name}:${capacity}`;
  const existing = isolateAdmissionPools.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const admission = new IsolateAdmission(name, capacity);
  isolateAdmissionPools.set(key, admission);
  return admission;
}
