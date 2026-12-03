import { describe, expect, it } from "vitest";

import {
  buildChildEnvironment,
  CLOUD_CREDENTIAL_VARIABLES,
  type ChildEnvironment,
} from "../../scripts/local-config.mjs";

describe("local script child environment", () => {
  it("does not inherit cloud credentials", () => {
    const source: ChildEnvironment = {
      PATH: "/usr/bin",
      SAFE_VALUE: "kept",
      CLOUDFLARE_API_TOKEN: "must-not-pass",
      CLOUDFLARE_ACCOUNT_ID: "must-not-pass",
      CLOUDFLARE_API_KEY: "must-not-pass",
      CLOUDFLARE_EMAIL: "must-not-pass",
      CLOUDFLARE_API_BASE_URL: "must-not-pass",
      CF_API_TOKEN: "must-not-pass",
      CF_ACCOUNT_ID: "must-not-pass",
    };

    const child = buildChildEnvironment(source);

    for (const name of CLOUD_CREDENTIAL_VARIABLES) {
      expect(child[name]).toBeUndefined();
    }
    expect(child.PATH).toBe("/usr/bin");
    expect(child.SAFE_VALUE).toBe("kept");
    expect(child.NO_COLOR).toBe("1");
    expect(child.FORCE_COLOR).toBe("0");
    expect(child.WRANGLER_SEND_METRICS).toBe("false");
    expect(source.CLOUDFLARE_API_TOKEN).toBe("must-not-pass");
  });
});
