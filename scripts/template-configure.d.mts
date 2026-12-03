export interface TemplateSettings {
  readonly name: string;
  readonly stagingHost: string;
  readonly stagingDatabaseId: string;
  readonly productionHost: string;
  readonly productionDatabaseId: string;
  readonly accountId?: string;
}

export interface ConfiguredEnvironment {
  name: string;
  routes: { pattern: string; custom_domain: boolean }[];
  vars: Record<string, string>;
  r2_buckets: { binding: string; bucket_name: string }[];
  d1_databases: {
    binding: string;
    database_name: string;
    database_id: string;
    migrations_dir: string;
  }[];
  [key: string]: unknown;
}

export interface TemplateConfiguration {
  name: string;
  account_id?: string;
  env: { staging: ConfiguredEnvironment; production: ConfiguredEnvironment };
  [key: string]: unknown;
}

export function createTemplateConfiguration(
  template: unknown,
  settings: TemplateSettings,
): TemplateConfiguration;
