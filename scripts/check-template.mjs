import { access, readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

const root = process.cwd();

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function markdownFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await markdownFiles(path)));
    else if (entry.name.endsWith(".md")) files.push(path);
  }
  return files;
}

function prose(text) {
  const lines = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*(?:```|~~~)/u.test(line)) fenced = !fenced;
    else if (!fenced) lines.push(line);
  }
  return lines.join("\n");
}

async function main() {
  const failures = [];
  const required = [
    "README.md",
    "README.zh-CN.md",
    "CONTRIBUTING.md",
    "CONTRIBUTING.zh-CN.md",
    "SECURITY.md",
    "SECURITY.zh-CN.md",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "THIRD_PARTY_NOTICES.zh-CN.md",
    "docs/en/README.md",
    "docs/zh-CN/README.md",
  ];
  for (const path of required) {
    if (!(await exists(resolve(root, path)))) failures.push(`Missing public file: ${path}`);
  }
  for (const path of [
    "AGENTS.md",
    "docs/checkpoints",
    "docs/reviews",
    "docs/flash-instructions.md",
    "docs/prd.md",
    "docs/contracts.md",
    "docs/development-plan.md",
    "docs/reference-audit.md",
    "docs/runtime-baseline.md",
    "docs/local-testing.md",
  ]) {
    if (await exists(resolve(root, path)))
      failures.push(`Construction document still published: ${path}`);
  }
  const english = await markdownFiles(resolve(root, "docs/en"));
  const chinese = await markdownFiles(resolve(root, "docs/zh-CN"));
  for (const [files, source, target] of [
    [english, "docs/en", "docs/zh-CN"],
    [chinese, "docs/zh-CN", "docs/en"],
  ]) {
    for (const file of files) {
      const counterpart = resolve(root, target, relative(resolve(root, source), file));
      if (!(await exists(counterpart)))
        failures.push(`Missing translation: ${relative(root, counterpart)}`);
    }
  }

  const documents = [
    ...english,
    ...chinese,
    ...required.filter((path) => path.endsWith(".md")).map((path) => resolve(root, path)),
  ];
  let links = 0;
  for (const file of new Set(documents)) {
    if (!(await exists(file))) continue;
    const text = prose(await readFile(file, "utf8"));
    if (
      /docs\/(?:checkpoints|reviews)\/|flash-instructions\.md|progress\.json|独立 AI 开发会话/u.test(
        text,
      )
    ) {
      failures.push(`Obsolete construction reference: ${relative(root, file)}`);
    }
    for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)\n]+)\)/gu)) {
      const target = match[1]
        .trim()
        .replace(/^<|>$/gu, "")
        .split(/\s+["']/u, 1)[0];
      if (/^[a-z][a-z0-9+.-]*:|^#/iu.test(target)) continue;
      const pathname = target.split("#", 1)[0];
      if (pathname === "") continue;
      links += 1;
      if (
        isAbsolute(pathname) ||
        !(await exists(resolve(dirname(file), decodeURIComponent(pathname))))
      ) {
        failures.push(`Broken or machine-specific link in ${relative(root, file)}: ${target}`);
      }
    }
  }
  for (const path of [
    ".github/workflows/ci.yml",
    ".github/workflows/validation.yml",
    ".github/workflows/deploy.yml",
    ".github/workflows/update-template.yml",
  ]) {
    const workflow = await readFile(resolve(root, path), "utf8");
    if (!workflow.includes("!github.event.repository.is_template"))
      failures.push(`Workflow lacks template guard: ${path}`);
    if (workflow.includes("pull_request_target"))
      failures.push(`Privileged pull-request trigger: ${path}`);
    if (path.endsWith("deploy.yml")) {
      if (!workflow.includes("ENABLE_DEPLOY") || /^ {2}(?:push|pull_request):/mu.test(workflow))
        failures.push("Deployment must be manual and explicitly enabled");
    }
    if (path.endsWith("update-template.yml")) {
      if (
        !workflow.includes("ENABLE_TEMPLATE_UPDATES") ||
        !workflow.includes("workflow_dispatch") ||
        /^ {2}(?:push|pull_request):/mu.test(workflow)
      ) {
        failures.push("Template updates must be manual or explicitly enabled on a schedule");
      }
      if (!workflow.includes("gh pr create") || !workflow.includes("gh workflow run ci.yml")) {
        failures.push("Template updates must create a pull request and dispatch CI");
      }
    }
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
  console.log(
    JSON.stringify({
      status: "passed",
      bilingualDocuments: english.length,
      localLinks: links,
      templateWorkflowsGuarded: true,
    }),
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Template validation failed");
  process.exitCode = 1;
});
