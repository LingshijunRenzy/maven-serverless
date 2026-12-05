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
const defaultSiteSubtitle = "Public Maven repository hosted with Maven Serverless";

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
    expect(generated.env.staging.vars).toMatchObject({
      SITE_TITLE: "acme-maven",
      SITE_SUBTITLE: defaultSiteSubtitle,
      SITE_LINK: "https://maven.example.com",
      SITE_ICON: "",
      SITE_BRAND_COLOR: "#2563eb",
    });
    expect(generated.env.production.vars).toMatchObject({
      SITE_TITLE: "acme-maven",
      SITE_SUBTITLE: defaultSiteSubtitle,
      SITE_LINK: "https://maven.example.com",
      SITE_ICON: "",
      SITE_BRAND_COLOR: "#2563eb",
    });
    expect(generated.env.production.workers_dev).toBe(false);
    expect(generated.env.production.preview_urls).toBe(false);
    const checks: Record<string, boolean> = {};
    validateEnvironmentSet(generated, checks);
    expect(Object.values(checks).every(Boolean)).toBe(true);
    expect(JSON.stringify(generated)).not.toContain("REPLACE_WITH_");
  });

  it.each([
    ["relative icon", "assets/maven.png"],
    ["root-relative icon", "/assets/maven.png"],
    ["absolute icon", "http://cdn.example.com/maven.png"],
  ])("applies valid custom site metadata to both environments with a %s", async (_label, icon) => {
    const customizedSettings = {
      ...settings,
      siteTitle: "界".repeat(25),
      siteSubtitle: "",
      siteLink: "https://docs.example.com/maven?view=public",
      siteIcon: icon,
      siteBrandColor: "#AABBCC",
    };
    const generated = createTemplateConfiguration(await template(), customizedSettings);

    for (const environmentName of ["staging", "production"] as const) {
      expect(generated.env[environmentName].vars).toMatchObject({
        SITE_TITLE: customizedSettings.siteTitle,
        SITE_SUBTITLE: customizedSettings.siteSubtitle,
        SITE_LINK: customizedSettings.siteLink,
        SITE_ICON: customizedSettings.siteIcon,
        SITE_BRAND_COLOR: "#aabbcc",
      });
    }
    const checks: Record<string, boolean> = {};
    validateEnvironmentSet(generated, checks);
    expect(checks.siteCustomizationsConsistent).toBe(true);
    expect(checks.siteCustomizationValid).toBe(true);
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

  it.each([
    ["empty title", { siteTitle: "" }],
    ["title over 100 UTF-8 bytes", { siteTitle: "界".repeat(34) }],
    ["subtitle over 500 UTF-8 bytes", { siteSubtitle: "a".repeat(501) }],
    ["relative link", { siteLink: "docs.example.com/maven" }],
    ["non-HTTP link", { siteLink: "ftp://example.com/maven" }],
    ["link credentials", { siteLink: "https://user:password@example.com/maven" }],
    ["oversized link", { siteLink: `https://example.com/${"a".repeat(2_040)}` }],
    ["traversing icon", { siteIcon: "../assets/maven.png" }],
    ["protocol-relative icon", { siteIcon: "//cdn.example.com/maven.png" }],
    ["non-HTTP icon", { siteIcon: "ftp://cdn.example.com/maven.png" }],
    ["icon credentials", { siteIcon: "https://user:password@example.com/maven.png" }],
    ["oversized icon", { siteIcon: `/${"a".repeat(2_048)}` }],
    ["brand without hash", { siteBrandColor: "2563eb" }],
    ["short brand", { siteBrandColor: "#abc" }],
    ["alpha brand", { siteBrandColor: "#2563ebff" }],
    ["named brand", { siteBrandColor: "blue" }],
  ])("rejects an invalid %s", async (_label, override) => {
    const original = await template();
    const customizedSettings = { ...settings, ...override };
    expect(() => createTemplateConfiguration(original, customizedSettings)).toThrow();
  });
});
