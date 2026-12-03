import viteManifest from "../../dist/client/.vite/manifest.json";

interface ManifestEntry {
  readonly file: string;
  readonly css?: readonly string[];
  readonly isEntry?: boolean;
}

interface ViteManifest {
  readonly [name: string]: ManifestEntry | undefined;
}

function assetUrl(file: string): string {
  if (!file.startsWith("assets/") || file.split("/").includes("..")) {
    throw new Error("Built browser asset path is invalid");
  }
  return `/${file}`;
}

function resolveAssets(manifest: ViteManifest): {
  readonly script: string;
  readonly styles: readonly string[];
} {
  const entry = manifest["index.html"];
  if (entry === undefined || entry.isEntry !== true || entry.css === undefined) {
    throw new Error("Built browser asset manifest is incomplete");
  }
  return Object.freeze({
    script: assetUrl(entry.file),
    styles: Object.freeze(entry.css.map(assetUrl)),
  });
}

export const browserAssets = resolveAssets(viteManifest);
