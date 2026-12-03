export const CLOUD_CREDENTIAL_VARIABLES: readonly string[];

export type ChildEnvironment = Record<string, string | undefined>;
export type DoctorScope = "runtime" | "full";

export function buildChildEnvironment(source?: ChildEnvironment): ChildEnvironment;
export function runDoctor(scope?: DoctorScope): void;
