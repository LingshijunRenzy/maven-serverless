/// <reference types="node" />
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { updateTemplate } from "../../scripts/template-update.mjs";

const fixtures: string[] = [];

function first<T>(items: readonly T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error("Fixture array must not be empty");
  return item;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function put(root: string, path: string, contents: string | Buffer): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), contents);
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

function configuration() {
  return {
    name: "maven-serverless",
    compatibility_date: "2026-12-01",
    env: {
      staging: {
        name: "maven-serverless-staging",
        workers_dev: false,
        routes: [{ pattern: "REPLACE_WITH_STAGING_HOST", custom_domain: true }],
        r2_buckets: [{ binding: "R2_ARTIFACTS", bucket_name: "REPLACE_WITH_BUCKET" }],
        d1_databases: [
          { binding: "DB", database_name: "REPLACE_WITH_DATABASE", database_id: "REPLACE_WITH_ID" },
        ],
        vars: {
          APP_ORIGIN: "https://REPLACE_WITH_STAGING_HOST",
          SITE_TITLE: "Maven Serverless",
          SITE_ICON: "",
          SITE_BRAND_COLOR: "#2563eb",
          SITE_FOOTER: "Private by default. Maven compatible by design.",
          MAX_ARTIFACT_BYTES: "100",
        },
      },
    },
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "maven-template-update-"));
  fixtures.push(root);
  const source = join(root, "template");
  const instance = join(root, "instance");
  for (const directory of [source, instance]) {
    await mkdir(directory);
    git(directory, "init", "-b", "main");
    git(directory, "config", "user.name", "Template test");
    git(directory, "config", "user.email", "template-test@example.invalid");
  }
  const initial = {
    "package.json": JSON.stringify(
      { name: "maven-serverless", dependencies: { dependency: "1" } },
      null,
      2,
    ),
    "wrangler.jsonc": JSON.stringify(configuration(), null, 2),
    "src/main.txt":
      "template heading\nline two\nline three\nline four\nline five\nline six\nline seven\ninstance footer\n",
    "obsolete.txt": "old template file\n",
  };
  for (const [path, contents] of Object.entries(initial)) {
    await put(source, path, contents);
    await put(instance, path, contents);
  }
  const baseline = commit(source, "Template baseline");
  commit(instance, "Generated initial commit");
  const update = (apply = true, baselineRevision?: string) =>
    updateTemplate({
      root: instance,
      source,
      repository: "example/template",
      ref: "main",
      apply,
      ...(baselineRevision === undefined ? {} : { baseline: baselineRevision }),
    });
  return { source, instance, baseline, update };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("updating a repository generated from a template", () => {
  it("merges unrelated histories and preserves instance bindings, branding, dependencies, and custom assets", async () => {
    const { source, instance, baseline, update } = await fixture();
    const localConfig = configuration();
    localConfig.name = "kuayue-maven";
    localConfig.env.staging.name = "kuayue-maven-staging";
    first(localConfig.env.staging.routes).pattern = "maven-staging.example.com";
    first(localConfig.env.staging.r2_buckets).bucket_name = "kuayue-artifacts";
    first(localConfig.env.staging.d1_databases).database_name = "kuayue-db";
    first(localConfig.env.staging.d1_databases).database_id =
      "11111111-1111-4111-8111-111111111111";
    Object.assign(localConfig.env.staging.vars, {
      APP_ORIGIN: "https://maven-staging.example.com",
      SITE_TITLE: "Kuayue Maven",
      SITE_ICON: "/assets/logo.png",
      SITE_BRAND_COLOR: "#123456",
      SITE_FOOTER: "Kuayue Maven packages",
      MAX_ARTIFACT_BYTES: "80",
    });
    const localJson = JSON.stringify(localConfig, null, 2).replace(
      '"name": "kuayue-maven",',
      '// Instance name and an HTTPS URL must survive JSONC parsing.\n"name": "kuayue-maven",',
    );
    await put(instance, "wrangler.jsonc", localJson.replace(/\n}$/, ",\n}"));
    await put(
      instance,
      "package.json",
      JSON.stringify({ name: "kuayue-maven", dependencies: { dependency: "1", custom: "2" } }),
    );
    await put(instance, "web/public/assets/logo.png", Buffer.from([0, 1, 2, 3]));
    await put(
      instance,
      "src/main.txt",
      (await readFile(join(instance, "src/main.txt"), "utf8")).replace(
        "instance footer",
        "custom footer",
      ),
    );
    commit(instance, "Configure this instance");

    const next = configuration();
    next.name = "new-template-name";
    next.compatibility_date = "2026-12-10";
    first(next.env.staging.routes).pattern = "REPLACE_WITH_NEW_HOST";
    first(next.env.staging.r2_buckets).bucket_name = "REPLACE_WITH_NEW_BUCKET";
    Object.assign(first(next.env.staging.d1_databases), { migrations_dir: "migrations" });
    Object.assign(next.env.staging.vars, {
      NEW_RUNTIME_SETTING: "enabled",
      SITE_TITLE: "New template title",
      SITE_FOOTER: "New default footer",
    });
    await put(source, "wrangler.jsonc", JSON.stringify(next));
    await put(
      source,
      "package.json",
      JSON.stringify({
        name: "new-template-name",
        dependencies: { dependency: "3" },
        version: "0.2.0",
      }),
    );
    await put(
      source,
      "src/main.txt",
      (await readFile(join(source, "src/main.txt"), "utf8")).replace(
        "template heading",
        "updated heading",
      ),
    );
    await put(source, "new-file.txt", "new template behavior\n");
    await rm(join(source, "obsolete.txt"));
    const revision = commit(source, "Update reusable code");

    const result = await update();
    expect(result.status).toBe("updated");
    expect(result.baselineRevision).toBe(baseline);
    expect(result.revision).toBe(revision);
    const merged = JSON.parse(await readFile(join(instance, "wrangler.jsonc"), "utf8"));
    expect(merged.name).toBe("kuayue-maven");
    expect(merged.compatibility_date).toBe("2026-12-10");
    expect(merged.env.staging).toMatchObject({
      name: "kuayue-maven-staging",
      routes: [{ pattern: "maven-staging.example.com", custom_domain: true }],
      r2_buckets: [{ binding: "R2_ARTIFACTS", bucket_name: "kuayue-artifacts" }],
      d1_databases: [
        {
          binding: "DB",
          database_name: "kuayue-db",
          database_id: first(localConfig.env.staging.d1_databases).database_id,
          migrations_dir: "migrations",
        },
      ],
      vars: { ...localConfig.env.staging.vars, NEW_RUNTIME_SETTING: "enabled" },
    });
    expect(JSON.parse(await readFile(join(instance, "package.json"), "utf8"))).toEqual({
      name: "kuayue-maven",
      dependencies: { dependency: "3", custom: "2" },
      version: "0.2.0",
    });
    expect(await readFile(join(instance, "web/public/assets/logo.png"))).toEqual(
      Buffer.from([0, 1, 2, 3]),
    );
    const code = await readFile(join(instance, "src/main.txt"), "utf8");
    expect(code).toContain("updated heading");
    expect(code).toContain("custom footer");
    await expect(lstat(join(instance, "obsolete.txt"))).rejects.toThrow();
    const state = JSON.parse(await readFile(join(instance, ".template-sync.json"), "utf8"));
    expect(state.revision).toBe(revision);
    expect(state.upstream).toEqual({ repository: "example/template", ref: "main" });
  });

  it("uses the recorded upstream baseline for subsequent updates", async () => {
    const { source, instance, update } = await fixture();
    await put(
      instance,
      "src/main.txt",
      (await readFile(join(instance, "src/main.txt"), "utf8")).replace(
        "instance footer",
        "custom footer",
      ),
    );
    commit(instance, "Local customization");
    await put(source, "new-file.txt", "version one\n");
    commit(source, "First update");
    expect((await update()).status).toBe("updated");
    commit(instance, "Apply first update");
    await put(
      source,
      "src/main.txt",
      (await readFile(join(source, "src/main.txt"), "utf8")).replace(
        "template heading",
        "version two heading",
      ),
    );
    const revision = commit(source, "Second update");
    const result = await update();
    expect(result.status).toBe("updated");
    expect(result.revision).toBe(revision);
    expect(await readFile(join(instance, "src/main.txt"), "utf8")).toContain("custom footer");
    expect(await readFile(join(instance, "src/main.txt"), "utf8")).toContain("version two heading");
  });

  it("checks a dirty checkout without applying changes and refuses to apply until it is clean", async () => {
    const { source, instance, update } = await fixture();
    await put(source, "new-file.txt", "new upstream file\n");
    commit(source, "Update");
    await put(instance, "local-untracked.txt", "do not lose this\n");
    const before = git(instance, "status", "--porcelain");
    expect((await update(false)).status).toBe("available");
    expect(git(instance, "status", "--porcelain")).toBe(before);
    await expect(update()).rejects.toThrow(/clean|uncommitted/i);
    expect(git(instance, "status", "--porcelain")).toBe(before);
    await expect(lstat(join(instance, "new-file.txt"))).rejects.toThrow();
  });

  it("aborts the entire update on a text conflict, including unrelated additions and removals", async () => {
    const { source, instance, update } = await fixture();
    await put(instance, "src/main.txt", "local conflicting content\n");
    commit(instance, "Customize source");
    await put(source, "src/main.txt", "upstream conflicting content\n");
    await put(source, "new-file.txt", "must not be written before conflict resolution\n");
    await rm(join(source, "obsolete.txt"));
    commit(source, "Conflicting update");
    const result = await update();
    expect(result.status).toBe("conflicts");
    expect(result.conflicts.map((entry) => entry.path)).toContain("src/main.txt");
    expect(await readFile(join(instance, "src/main.txt"), "utf8")).toBe(
      "local conflicting content\n",
    );
    expect(await readFile(join(instance, "obsolete.txt"), "utf8")).toBe("old template file\n");
    await expect(lstat(join(instance, "new-file.txt"))).rejects.toThrow();
    await expect(lstat(join(instance, ".template-sync.json"))).rejects.toThrow();
    expect(git(instance, "status", "--porcelain")).toBe("");
  });

  it.each(["new file collision", "modified file removed upstream", "binary conflict"])(
    "preserves local work on %s",
    async (kind) => {
      const { source, instance, update } = await fixture();
      const path = kind === "modified file removed upstream" ? "obsolete.txt" : "collision.bin";
      let binaryBaseline: string | undefined;
      if (kind === "binary conflict") {
        await put(source, path, Buffer.from([0, 1]));
        await put(instance, path, Buffer.from([0, 1]));
        binaryBaseline = commit(source, "Binary baseline");
        commit(instance, "Binary baseline");
      }
      await put(instance, path, Buffer.from([0, 2, 3]));
      commit(instance, "Keep instance work");
      if (kind === "modified file removed upstream") await rm(join(source, path));
      else await put(source, path, Buffer.from([0, 4, 5]));
      commit(source, "Change template");
      const result = await update(true, binaryBaseline);
      expect(result.status).toBe("conflicts");
      expect(result.conflicts.map((entry) => entry.path)).toContain(path);
      expect(await readFile(join(instance, path))).toEqual(Buffer.from([0, 2, 3]));
    },
  );

  it("updates executable modes and does not write through an instance symlink", async () => {
    const { source, instance, update } = await fixture();
    await put(source, "tools/run.sh", "#!/bin/sh\nexit 0\n");
    await chmod(join(source, "tools/run.sh"), 0o755);
    commit(source, "Add executable");
    expect((await update()).status).toBe("updated");
    expect((await lstat(join(instance, "tools/run.sh"))).mode & 0o111).not.toBe(0);
    commit(instance, "Apply executable update");
    const outside = join(dirname(instance), "outside");
    await mkdir(outside);
    await symlink(outside, join(instance, "linked"));
    commit(instance, "Add local symlink");
    await put(source, "linked/new-file.txt", "must remain inside the repository\n");
    commit(source, "Add a path that collides with a symlink");
    const result = await update();
    expect(result.status).toBe("conflicts");
    expect(result.conflicts.map((entry) => entry.path)).toContain("linked/new-file.txt");
    await expect(lstat(join(outside, "new-file.txt"))).rejects.toThrow();
  });

  it("requires an explicit baseline when the first commit cannot be matched to the template", async () => {
    const { source, instance, baseline, update } = await fixture();
    await put(instance, "custom-first-commit.txt", "local file\n");
    git(instance, "add", "-A");
    git(instance, "commit", "--amend", "--no-edit");
    await put(source, "new-file.txt", "new upstream file\n");
    commit(source, "Update");
    await expect(update()).rejects.toThrow(/baseline/i);
    expect((await update(true, baseline)).status).toBe("updated");
    expect(await readFile(join(instance, "custom-first-commit.txt"), "utf8")).toBe("local file\n");
  });

  it("does not create an update for a freshly generated repository already at the latest template", async () => {
    const { instance, update } = await fixture();
    expect((await update()).status).toBe("up-to-date");
    expect(git(instance, "status", "--porcelain")).toBe("");
    await expect(lstat(join(instance, ".template-sync.json"))).rejects.toThrow();
  });

  it("reports conflicting runtime settings instead of overwriting the operator's values", async () => {
    const { source, instance, update } = await fixture();
    const local = configuration();
    local.env.staging.vars.MAX_ARTIFACT_BYTES = "80";
    await put(instance, "wrangler.jsonc", JSON.stringify(local));
    commit(instance, "Customize the runtime budget");
    const next = configuration();
    next.env.staging.vars.MAX_ARTIFACT_BYTES = "200";
    await put(source, "wrangler.jsonc", JSON.stringify(next));
    commit(source, "Change the default budget");
    const result = await update();
    expect(result.status).toBe("conflicts");
    expect(result.conflicts.some((entry) => entry.reason.includes("MAX_ARTIFACT_BYTES"))).toBe(
      true,
    );
    expect(
      JSON.parse(await readFile(join(instance, "wrangler.jsonc"), "utf8")).env.staging.vars
        .MAX_ARTIFACT_BYTES,
    ).toBe("80");
  });

  it("accepts new database migrations and blocks changes to existing migrations", async () => {
    const { source, instance, update } = await fixture();
    await put(source, "migrations/0001_initial.sql", "CREATE TABLE example (id TEXT);\n");
    commit(source, "Add migration");
    expect((await update()).status).toBe("updated");
    commit(instance, "Apply template update");
    await put(source, "migrations/0001_initial.sql", "CREATE TABLE rewritten (id TEXT);\n");
    await put(source, "migrations/0002_new.sql", "ALTER TABLE example ADD COLUMN name TEXT;\n");
    commit(source, "Rewrite old migration");
    const result = await update();
    expect(result.status).toBe("conflicts");
    expect(result.conflicts.map((entry) => entry.path)).toContain("migrations/0001_initial.sql");
    expect(await readFile(join(instance, "migrations/0001_initial.sql"), "utf8")).toBe(
      "CREATE TABLE example (id TEXT);\n",
    );
    await expect(lstat(join(instance, "migrations/0002_new.sql"))).rejects.toThrow();
  });

  it("keeps a manually resolved conflict while applying the remaining update", async () => {
    const { source, instance, update } = await fixture();
    await put(instance, "src/main.txt", "local conflicting content\n");
    commit(instance, "Customize source");
    await put(source, "src/main.txt", "upstream conflicting content\n");
    await put(source, "new-file.txt", "remaining template update\n");
    commit(source, "Change template");
    expect((await update()).status).toBe("conflicts");
    await put(instance, "src/main.txt", "manually resolved local and upstream content\n");
    commit(instance, "Resolve this file");
    const result = await updateTemplate({
      root: instance,
      source,
      repository: "example/template",
      ref: "main",
      apply: true,
      keepLocal: ["src/main.txt"],
    });
    expect(result.status).toBe("updated");
    expect(await readFile(join(instance, "src/main.txt"), "utf8")).toBe(
      "manually resolved local and upstream content\n",
    );
    expect(await readFile(join(instance, "new-file.txt"), "utf8")).toBe(
      "remaining template update\n",
    );
  });

  it("refuses a source revision that changed between checking and applying", async () => {
    const { source, instance, baseline } = await fixture();
    await put(source, "new-file.txt", "new content\n");
    commit(source, "Source changed after a check");
    await expect(
      updateTemplate({
        root: instance,
        source,
        repository: "example/template",
        ref: "main",
        apply: true,
        expectedRevision: baseline,
      }),
    ).rejects.toThrow(/changed after/i);
    expect(git(instance, "status", "--porcelain")).toBe("");
  });

  it("rejects private state files accidentally committed to the upstream template", async () => {
    const { source, instance, update } = await fixture();
    await put(source, ".dev.vars.test", "TEST_ONLY=not-a-secret\n");
    commit(source, "Accidentally add a private file");
    await expect(update()).rejects.toThrow(/unsafe template path/i);
    await expect(lstat(join(instance, ".dev.vars.test"))).rejects.toThrow();
    expect(git(instance, "status", "--porcelain")).toBe("");
  });

  it("updates an exact older template file that was manually synchronized before update tracking existed", async () => {
    const { source, instance, update } = await fixture();
    await put(source, "docs/guide.md", "version one from the template\n");
    commit(source, "Add template guide");
    await put(instance, "docs/guide.md", "version one from the template\n");
    commit(instance, "Manually synchronize the new guide");
    await put(source, "docs/guide.md", "version two from the template\n");
    commit(source, "Update template guide");
    const result = await update();
    expect(result.status).toBe("updated");
    expect(await readFile(join(instance, "docs/guide.md"), "utf8")).toBe(
      "version two from the template\n",
    );
  });
});
