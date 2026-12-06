import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { updateTemplate } from "./template-update.mjs";

const help = `Update a generated Maven Serverless repository from its source template.

pnpm template:update --check
pnpm template:update --apply

Options:
  --root <directory>          Generated repository (default: current directory)
  --check                    Fetch and report changes without editing project files (default)
  --apply                    Apply a conflict-free update to a clean checkout
  --baseline <commit-sha>     Explicit source baseline for an older or manually updated repository
  --keep-local <path>         Retain a manually resolved file (repeat for each conflict)
  --repository <OWNER/REPO>   Template source (default: recorded source or LingshijunRenzy/maven-serverless)
  --ref <branch>             Source branch (default: recorded branch or main)
  --expected-revision <sha>   Refuse to apply if the source changed since --check
  --report <path>            JSON report under .state (default: .state/template-update/report.json)

Code is merged against the original template snapshot or the last recorded update.
Instance names, domains, storage bindings, branding and instance-added files are preserved.
Conflicts and changes to existing database migrations stop the update before project files change.
This command does not commit, push, deploy, or access Cloudflare.
`;

function markdown(value) {
  return String(value)
    .replace(/[\r\n]/gu, " ")
    .replaceAll("`", "\\`");
}

function description(result) {
  if (result.status === "failed") return `Template update failed: ${markdown(result.message)}\n`;
  const lines = [
    `Update Maven Serverless from \`${result.baselineRevision.slice(0, 12)}\` to \`${result.revision.slice(0, 12)}\`.`,
    "",
    `Source: https://github.com/${result.repository}/commit/${result.revision}`,
    "",
    "The update preserves the instance name, domains, D1/R2 resource bindings, site identity, and files added by the instance.",
  ];
  if (result.status === "up-to-date")
    lines.push("", "The repository already has the latest template code.");
  if (result.conflicts.length > 0) {
    lines.push(
      "",
      "No project files were changed. Resolve these conflicts before applying the update:",
      "",
    );
    for (const conflict of result.conflicts)
      lines.push(`- \`${markdown(conflict.path)}\`: ${markdown(conflict.reason)}`);
  } else if (result.changes.length > 0) {
    lines.push("", "Changes:", "");
    for (const change of result.changes)
      lines.push(`- ${change.kind}: \`${markdown(change.path)}\``);
    lines.push(
      "",
      "Validate the update before merging. Deploy staging manually after merging, then verify clients before deploying production.",
    );
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const { values } = parseArgs({
    args,
    options: {
      root: { type: "string" },
      check: { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      baseline: { type: "string" },
      "keep-local": { type: "string", multiple: true },
      repository: { type: "string" },
      ref: { type: "string" },
      "expected-revision": { type: "string" },
      report: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  if (values.check && values.apply) throw new Error("Choose either --check or --apply");
  const root = resolve(values.root ?? process.cwd());
  const report = resolve(root, values.report ?? ".state/template-update/report.json");
  if (!report.startsWith(`${resolve(root, ".state")}${sep}`) || !report.endsWith(".json"))
    throw new Error("Template update reports must be JSON files under .state");
  let result;
  try {
    result = await updateTemplate({
      root,
      apply: values.apply,
      ...(values.baseline === undefined ? {} : { baseline: values.baseline }),
      ...(values.repository === undefined ? {} : { repository: values.repository }),
      ...(values.ref === undefined ? {} : { ref: values.ref }),
      ...(values["keep-local"] === undefined ? {} : { keepLocal: values["keep-local"] }),
      ...(values["expected-revision"] === undefined
        ? {}
        : { expectedRevision: values["expected-revision"] }),
    });
  } catch (error) {
    result = {
      status: "failed",
      message: error instanceof Error ? error.message : "Template update failed",
    };
  }
  await mkdir(dirname(report), { recursive: true });
  await writeFile(report, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  await writeFile(report.replace(/\.json$/u, ".md"), description(result), { mode: 0o600 });
  if (process.env.GITHUB_OUTPUT && result.status !== "failed") {
    const outputs = {
      available: result.status === "available" ? "true" : "false",
      updated: result.status === "updated" ? "true" : "false",
      revision: result.revision,
      branch: `template-update/${result.revision.slice(0, 12)}`,
      workflow_changes: result.changes.some((change) =>
        change.path.startsWith(".github/workflows/"),
      )
        ? "true"
        : "false",
    };
    await appendFile(
      process.env.GITHUB_OUTPUT,
      Object.entries(outputs)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    );
  }
  console.log(`TEMPLATE_UPDATE_RESULT:${JSON.stringify(result)}`);
  if (result.status === "conflicts" || result.status === "failed") process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Template update failed");
  process.exitCode = 1;
});
