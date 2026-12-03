/// <reference types="node" />
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { createTemplateConfiguration } from "../../scripts/template-configure.mjs";
import { validateEnvironmentSet } from "../../scripts/validate-deployment-config.mjs";

const settings = {
  name: "acme-maven",
  stagingHost: "maven-staging.example.com",
  stagingDatabaseId: "11111111-1111-4111-8111-111111111111",
  productionHost: "maven.example.com",
  productionDatabaseId: "22222222-2222-4222-8222-222222222222",
};

async function template(): Promise<unknown> {
  return JSON.parse(await readFile("wrangler.jsonc", "utf8"));
}

describe("generated repository configuration", () => {
  it("creates isolated named resources while preserving all security and budget settings", async () => {
    const original = await template();
    const before = JSON.stringify(original);
    const generated = createTemplateConfiguration(original, settings);
    expect(JSON.stringify(original)).toBe(before);
    expect(generated.name).toBe("acme-maven");
    expect(generated.env.staging.name).toBe("acme-maven-staging");
    expect(generated.env.production.r2_buckets[0]?.bucket_name).toBe(
      "acme-maven-production-artifacts",
    );
    expect(generated.env.staging.d1_databases[0]?.database_id).toBe(settings.stagingDatabaseId);
    expect(generated.env.production.vars.APP_ORIGIN).toBe("https://maven.example.com");
    expect(generated.env.production.workers_dev).toBe(false);
    expect(generated.env.production.preview_urls).toBe(false);
    const checks: Record<string, boolean> = {};
    validateEnvironmentSet(generated, checks);
    expect(Object.values(checks).every(Boolean)).toBe(true);
    expect(JSON.stringify(generated)).not.toContain("REPLACE_WITH_");
  });

  it.each([
    { stagingHost: "http://maven-staging.example.com" },
    { productionHost: "user:password@maven.example.com" },
    { productionHost: "maven.example.com/path" },
    { productionHost: "maven.example.com:443" },
    { stagingHost: "maven.example.com" },
    { productionDatabaseId: settings.stagingDatabaseId },
    { productionDatabaseId: "not-a-uuid" },
    { name: "../another-repository" },
    { name: "a".repeat(41) },
    { accountId: "not-an-account-id" },
  ])("rejects invalid or shared deployment identities: %j", async (override) => {
    const original = await template();
    expect(() => createTemplateConfiguration(original, { ...settings, ...override })).toThrow();
  });
});
