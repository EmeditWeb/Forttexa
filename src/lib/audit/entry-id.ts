/** Longest audit entry id the API will look up; longer values are treated as missing. */
export const AUDIT_ENTRY_ID_MAX_LENGTH = 128;

const AUDIT_ENTRY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Structural check only. It never reveals whether an id exists: callers use it
 * to reject impossible ids before touching storage, and still answer with the
 * same "not found" response a real miss produces.
 */
export function isValidAuditEntryId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= AUDIT_ENTRY_ID_MAX_LENGTH &&
    AUDIT_ENTRY_ID_PATTERN.test(value)
  );
}
