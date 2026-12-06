export const TEMPLATE_REPOSITORY: string;
export const TEMPLATE_STATE_PATH: string;

export interface TemplateUpdateOptions {
  readonly root?: string;
  readonly source?: string;
  readonly repository?: string;
  readonly ref?: string;
  readonly apply?: boolean;
  readonly baseline?: string;
  readonly expectedRevision?: string;
  readonly keepLocal?: readonly string[];
}

export interface TemplateUpdateResult {
  readonly status: "available" | "updated" | "up-to-date" | "conflicts";
  readonly repository: string;
  readonly ref: string;
  readonly revision: string;
  readonly baselineRevision: string;
  readonly changes: readonly {
    readonly path: string;
    readonly kind: "created" | "modified" | "deleted";
  }[];
  readonly conflicts: readonly { readonly path: string; readonly reason: string }[];
  readonly preserved: readonly string[];
}

export function updateTemplate(options?: TemplateUpdateOptions): Promise<TemplateUpdateResult>;
