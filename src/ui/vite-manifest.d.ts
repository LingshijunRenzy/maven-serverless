interface ViteManifestEntry {
  readonly file: string;
  readonly css?: readonly string[];
  readonly isEntry?: boolean;
}

declare module "*.json" {
  const manifest: Record<string, ViteManifestEntry | undefined>;
  export default manifest;
}
