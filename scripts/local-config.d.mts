export const CLOUD_CREDENTIAL_VARIABLES: readonly string[];

export type ChildEnvironment = Record<string, string | undefined>;

export function buildChildEnvironment(source?: ChildEnvironment): ChildEnvironment;
