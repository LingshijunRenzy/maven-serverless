export const OUTSTANDING_UPLOAD_STATE_SQL = `
  state IN ('reserved', 'uploading', 'object_ready', 'failed', 'retired', 'gc_claimed')
`;

export function validUploadBacklogLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}
