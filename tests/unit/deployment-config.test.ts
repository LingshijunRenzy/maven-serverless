import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { validateEnvironmentSet } from "../../scripts/validate-deployment-config.mjs";

async function deploymentTemplate(): Promise<Record<string, unknown>> {
  const contents = await readFile(resolve(import.meta.dirname, "../../wrangler.jsonc"), "utf8");
  return JSON.parse(contents) as Record<string, unknown>;
}

function checksFor(template: Record<string, unknown>): Record<string, boolean> {
  const checks: Record<string, boolean> = {};
  validateEnvironmentSet(structuredClone(template), checks);
  return checks;
}

describe("deployment transport security", () => {
  it("requires the reviewed HTTPS-only and HSTS policy in both deployment environments", async () => {
    const checks = checksFor(await deploymentTemplate());

    expect(checks.originsUseHttps).toBe(true);
    expect(checks.hstsPolicyConfigured).toBe(true);
  });

  it.each([
    ["missing", undefined],
    ["weaker", "86400"],
    ["redirect-like", "0"],
  ])("rejects a %s HSTS max-age", async (_label, value) => {
    const template = await deploymentTemplate();
    const staging = (template.env as Record<string, { vars?: Record<string, string> }>).staging;
    if (staging === undefined) {
      throw new Error("staging deployment environment is missing");
    }
    if (value === undefined) {
      delete staging.vars?.HSTS_MAX_AGE_SECONDS;
    } else {
      staging.vars = { ...staging.vars, HSTS_MAX_AGE_SECONDS: value };
    }

    expect(checksFor(template).hstsPolicyConfigured).toBe(false);
  });

  it("rejects a plaintext deployment origin", async () => {
    const template = await deploymentTemplate();
    const production = (template.env as Record<string, { vars?: Record<string, string> }>)
      .production;
    if (production === undefined || production.vars === undefined) {
      throw new Error("production deployment environment is missing");
    }
    production.vars.APP_ORIGIN = "http://production.example.invalid";

    expect(checksFor(template).originsUseHttps).toBe(false);
  });

  it("declares the versioned positive and bounded resource budgets in both environments", async () => {
    const template = await deploymentTemplate();
    const checks = checksFor(template);

    expect(checks.environmentBindingsComplete).toBe(true);
    expect(checks.gcScheduleConfigured).toBe(true);
    expect(checks.uploadWriteBudgetsWithinGcCapacity).toBe(true);
  });

  it("rejects a missing, non-positive, or above-bound runtime budget", async () => {
    for (const [name, value] of [
      ["MAX_ACTIVE_SESSIONS_PER_TOKEN", undefined],
      ["REQUEST_BODY_READ_DEADLINE_MS", "0"],
      ["GC_BATCH_LIMIT", "50"],
    ] as const) {
      const template = await deploymentTemplate();
      const production = (template.env as Record<string, { vars?: Record<string, string> }>)
        .production;
      if (production === undefined) {
        throw new Error("production deployment environment is missing");
      }
      if (value === undefined) {
        delete production.vars?.[name];
      } else {
        production.vars = { ...production.vars, [name]: value };
      }
      expect(checksFor(template).environmentBindingsComplete, name).toBe(false);
    }
  });

  it.each([
    ["repository capacity", { UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "241" }],
    ["token capacity", { UPLOAD_WRITES_PER_TOKEN_WINDOW: "241" }],
    [
      "schedule-derived capacity",
      { GC_SCHEDULE_SECONDS: "600", UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "121" },
    ],
  ] as const)("rejects a write budget above %s", async (_label, overrides) => {
    const template = await deploymentTemplate();
    const production = (template.env as Record<string, { vars?: Record<string, string> }>)
      .production;
    if (production === undefined) {
      throw new Error("production deployment environment is missing");
    }
    production.vars = { ...production.vars, ...overrides };

    expect(checksFor(template).uploadWriteBudgetsWithinGcCapacity).toBe(false);
  });
});
