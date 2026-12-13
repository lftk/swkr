/**
 * Escape a prefix string for use in a SQLite `LIKE ? ESCAPE '\'` clause.
 */
export function escapeLikePrefix(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, "\\$&")}%`;
}
