import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { formatJsonConfiguration } from "./json-configuration.mjs";
import { validateEnvironmentSet } from "./validate-deployment-config.mjs";

const help = `Configure a repository generated from the Maven Serverless template.

pnpm template:configure \\
  --name acme-maven \\
  --staging-host maven-staging.example.com \\
  --staging-database-id <D1-UUID> \\
  --production-host maven.example.com \\
  --production-database-id <D1-UUID>

Optional: --account-id <32-hex-characters>, --force, --help

Site customization:
  --site-title <text>
  --site-subtitle <text>
  --site-link <https://example.com>
  --site-icon </icon.svg or https://example.com/icon.svg>
  --site-brand-color <#RRGGBB>
  --site-footer <custom footer text>

Defaults: title is --name, subtitle is
"Public Maven repository hosted with Maven Serverless",
link is https://<production-host>, icon is empty, brand color is #2563eb,
and footer is "Private by default. Maven compatible by design.".

Updates wrangler.jsonc and package.json in the current repository.
Resources use <name>-<environment>-artifacts / <name>-<environment>-db.
Create those resources in your own Cloudflare account before configuring.
This command does not contact Cloudflare, deploy, migrate, or create secrets.
Existing configured bindings require --force to replace.
`;

function hostname(value) {
  if (
    typeof value !== "string" ||
    value.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(value)
  ) {
    throw new Error("Hosts must be DNS names without a scheme, port, path, or credentials");
  }
  return value.toLowerCase();
}

function databaseId(value) {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value) ||
    value === "00000000-0000-0000-0000-000000000000"
  ) {
    throw new Error("Database IDs must be the UUIDs returned by Cloudflare D1");
  }
  return value.toLowerCase();
}

function utf8Length(value) {
  return typeof value === "string" ? Buffer.byteLength(value, "utf8") : Number.NaN;
}

function absoluteHttpUrl(value) {
  if (
    typeof value !== "string" ||
    utf8Length(value) > 2_048 ||
    hasUnsafeControlCharacter(value) ||
    !/^https?:\/\//iu.test(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

function hasUnsafeControlCharacter(value) {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (codePoint >= 0 && codePoint <= 31) || (codePoint >= 127 && codePoint <= 159);
  });
}

function safeRelativeIconPath(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.startsWith("//") ||
    value.includes("://") ||
    value.includes("\\") ||
    hasUnsafeControlCharacter(value)
  ) {
    return false;
  }
  const pathname = value.split(/[?#]/u, 1)[0];
  return !pathname.split("/").includes("..");
}

function brandColor(value) {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/iu.test(value)) {
    throw new Error("Site brand color must be a six-digit hexadecimal color such as #2563eb");
  }
  return value.toLowerCase();
}

function validateSiteCustomization(site) {
  if (
    typeof site.title !== "string" ||
    utf8Length(site.title) < 1 ||
    utf8Length(site.title) > 100 ||
    hasUnsafeControlCharacter(site.title)
  ) {
    throw new Error("Site title must contain 1-100 UTF-8 bytes");
  }
  if (
    typeof site.subtitle !== "string" ||
    utf8Length(site.subtitle) > 500 ||
    hasUnsafeControlCharacter(site.subtitle)
  ) {
    throw new Error("Site subtitle must not exceed 500 UTF-8 bytes");
  }
  if (utf8Length(site.link) > 2_048 || (site.link !== "" && !absoluteHttpUrl(site.link))) {
    throw new Error(
      "Site link must be empty or an absolute HTTP(S) URL without credentials (maximum 2048 bytes)",
    );
  }
  if (
    utf8Length(site.icon) > 2_048 ||
    (site.icon !== "" && !safeRelativeIconPath(site.icon) && !absoluteHttpUrl(site.icon))
  ) {
    throw new Error(
      "Site icon must be empty, a safe relative or root-relative path, or an absolute HTTP(S) URL without credentials (maximum 2048 bytes)",
    );
  }
  brandColor(site.brandColor);
  if (
    typeof site.footer !== "string" ||
    utf8Length(site.footer) > 500 ||
    hasUnsafeControlCharacter(site.footer)
  ) {
    throw new Error("Site footer must not exceed 500 UTF-8 bytes");
  }
}

export function createTemplateConfiguration(template, settings) {
  if (
    typeof settings.name !== "string" ||
    !/^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$/u.test(settings.name)
  ) {
    throw new Error(
      "Name must contain 1–40 lowercase letters, digits or hyphens and start with a letter",
    );
  }
  const hosts = [hostname(settings.stagingHost), hostname(settings.productionHost)];
  const ids = [databaseId(settings.stagingDatabaseId), databaseId(settings.productionDatabaseId)];
  if (hosts[0] === hosts[1] || ids[0] === ids[1]) {
    throw new Error("Staging and production must use distinct hosts and database IDs");
  }
  if (settings.accountId !== undefined && !/^[0-9a-f]{32}$/iu.test(settings.accountId)) {
    throw new Error("Account ID must contain exactly 32 hexadecimal characters");
  }
  const site = {
    title: settings.siteTitle ?? settings.name,
    subtitle: settings.siteSubtitle ?? "Public Maven repository hosted with Maven Serverless",
    link: settings.siteLink ?? `https://${hosts[1]}`,
    icon: settings.siteIcon ?? "",
    brandColor: brandColor(settings.siteBrandColor ?? "#2563eb"),
    footer: settings.siteFooter ?? "Private by default. Maven compatible by design.",
  };
  validateSiteCustomization(site);

  const generated = structuredClone(template);
  generated.name = settings.name;
  if (settings.accountId !== undefined) generated.account_id = settings.accountId.toLowerCase();
  for (const [index, environmentName] of ["staging", "production"].entries()) {
    const environment = generated.env?.[environmentName];
    if (environment?.r2_buckets?.length !== 1 || environment?.d1_databases?.length !== 1) {
      throw new Error("Expected the template's staging and production R2/D1 bindings");
    }
    environment.name = `${settings.name}-${environmentName}`;
    environment.r2_buckets[0].bucket_name = `${settings.name}-${environmentName}-artifacts`;
    environment.d1_databases[0].database_name = `${settings.name}-${environmentName}-db`;
    environment.d1_databases[0].database_id = ids[index];
    environment.d1_databases[0].migrations_dir = "migrations";
    environment.vars.APP_ORIGIN = `https://${hosts[index]}`;
    environment.vars.SITE_TITLE = site.title;
    environment.vars.SITE_SUBTITLE = site.subtitle;
    environment.vars.SITE_LINK = site.link;
    environment.vars.SITE_ICON = site.icon;
    environment.vars.SITE_BRAND_COLOR = site.brandColor;
    environment.vars.SITE_FOOTER = site.footer;
    environment.routes = [{ pattern: hosts[index], custom_domain: true }];
  }
  const checks = {};
  validateEnvironmentSet(generated, checks);
  const failures = Object.entries(checks).filter(([, passed]) => !passed);
  if (failures.length > 0) {
    throw new Error(
      `Configuration violates deployment requirements: ${failures.map(([key]) => key).join(", ")}`,
    );
  }
  if (JSON.stringify(generated).includes("REPLACE_WITH_")) {
    throw new Error("Configuration contains unresolved placeholders");
  }
  return generated;
}

async function replaceFiles(updates) {
  const prepared = [];
  const committed = [];
  try {
    for (const update of updates) {
      const temporary = `${update.path}.template-${randomUUID()}.tmp`;
      const mode = (await stat(update.path)).mode & 0o777;
      prepared.push({ ...update, temporary });
      await writeFile(temporary, update.bytes, { flag: "wx", mode });
    }
    for (const update of prepared) {
      await rename(update.temporary, update.path);
      committed.push(update);
    }
  } catch (error) {
    for (const update of committed) await writeFile(update.path, update.previous);
    throw error;
  } finally {
    await Promise.allSettled(prepared.map(({ temporary }) => rm(temporary, { force: true })));
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const { values } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      "staging-host": { type: "string" },
      "staging-database-id": { type: "string" },
      "production-host": { type: "string" },
      "production-database-id": { type: "string" },
      "account-id": { type: "string" },
      "site-title": { type: "string" },
      "site-subtitle": { type: "string" },
      "site-link": { type: "string" },
      "site-icon": { type: "string" },
      "site-brand-color": { type: "string" },
      "site-footer": { type: "string" },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  const root = process.cwd();
  const configPath = resolve(root, "wrangler.jsonc");
  const packagePath = resolve(root, "package.json");
  const configBytes = await readFile(configPath);
  const packageBytes = await readFile(packagePath);
  if (!configBytes.toString("utf8").includes("REPLACE_WITH_") && !values.force) {
    throw new Error(
      "Bindings are already configured. Review the replacement and pass --force if intended.",
    );
  }
  const generated = createTemplateConfiguration(JSON.parse(configBytes.toString("utf8")), {
    name: values.name,
    stagingHost: values["staging-host"],
    stagingDatabaseId: values["staging-database-id"],
    productionHost: values["production-host"],
    productionDatabaseId: values["production-database-id"],
    siteTitle: values["site-title"],
    siteSubtitle: values["site-subtitle"],
    siteLink: values["site-link"],
    siteIcon: values["site-icon"],
    siteBrandColor: values["site-brand-color"],
    siteFooter: values["site-footer"],
    ...(values["account-id"] === undefined ? {} : { accountId: values["account-id"] }),
  });
  const manifest = JSON.parse(packageBytes.toString("utf8"));
  manifest.name = values.name;
  await replaceFiles([
    { path: configPath, previous: configBytes, bytes: formatJsonConfiguration(generated) },
    { path: packagePath, previous: packageBytes, bytes: formatJsonConfiguration(manifest) },
  ]);
  process.stdout.write(
    `${JSON.stringify({ status: "configured", name: values.name, cloudResourcesCreated: false, files: ["wrangler.jsonc", "package.json"] })}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Template configuration failed");
    process.exitCode = 1;
  });
}
