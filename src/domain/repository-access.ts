import type { Capability } from "./types";

export function repositoryAccessCapabilities(read: boolean, write: boolean): readonly Capability[] {
  const capabilities: Capability[] = [];
  if (read) capabilities.push("read");
  if (write) capabilities.push("deploy", "delete");
  return capabilities;
}

export function repositoryAccessLabels(capabilities: readonly Capability[]): readonly string[] {
  const selected = new Set(capabilities);
  const labels: string[] = [];
  if (selected.has("read")) labels.push("Read");
  if (selected.has("deploy") && selected.has("delete")) labels.push("Write");
  else if (selected.has("deploy")) labels.push("Publish only");
  else if (selected.has("delete")) labels.push("Delete only");
  return labels;
}
