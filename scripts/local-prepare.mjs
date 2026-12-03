import {
  ensureBootstrapSecretFile,
  loadLocalConfig,
  runDoctor,
  runLocalMigration,
} from "./local-config.mjs";

try {
  loadLocalConfig();
  runDoctor("runtime");
  ensureBootstrapSecretFile();
  runLocalMigration();
  console.log(JSON.stringify({ status: "prepared", persistence: ".state/dev" }));
} catch (error) {
  console.error(error instanceof Error ? error.message : "local preparation failed");
  process.exitCode = 1;
}
