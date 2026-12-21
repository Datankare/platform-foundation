/**
 * platform/data/secret-columns.ts — secret columns are Secrets from the moment they are read
 * (TASK-241, ADR-063 C6)
 *
 * Two columns hold a secret the application must read back as it was written:
 *
 *   auth_sessions.csrf_token     the session's forgery token, handed back to the page (so it cannot
 *                                be kept as a hash);
 *   auth_sessions.sealed_tokens  the provider's tokens, sealed under SESSION_ENCRYPTION_KEY.
 *
 * Every row a transaction returns has each of these columns (by name — no other table uses them)
 * wrapped as a `Secret`, so a query that selects one cannot hand its value to a response, a log or
 * an export without a named `reveal`. A `Secret` passed as a query value is refused (TypeError): pg
 * would write its JSON, `"[redacted]"`, in place of the value; the caller reveals it by name inside
 * the query's own call.
 *
 * @module platform/data
 */

import { Secret, isSecret } from "@/platform/kernel/secret";

/**
 * The secret columns, by name, each with what it holds: the one list of them. Both are columns of
 * the sign-in sessions' table (platform/data/auth-sessions.ts, the only file that names it); no
 * other table has a column of either name, so a row is wrapped by its column's name alone, and no
 * export gives a column of either name from any table (user-data.ts tenantExportColumns refuses
 * it).
 */
export const SECRET_COLUMNS: Readonly<Record<string, string>> = {
  csrf_token: "the session's forgery token, handed back to the page",
  sealed_tokens: "the provider's tokens, sealed under SESSION_ENCRYPTION_KEY",
};

/**
 * `rows` with every secret column's text wrapped as a Secret (null and absent stay as they are). A
 * multi-statement query's result has no `rows` (pg answers an array of results): passed through as
 * it was, so such a query reads no column at all, secret or not.
 */
export function withSecretColumns<R>(rows: R[]): R[] {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (typeof row !== "object" || row === null) return row;
    let out: Record<string, unknown> | undefined;
    for (const column of Object.keys(SECRET_COLUMNS)) {
      const v = (row as Record<string, unknown>)[column];
      if (typeof v === "string" && v.length > 0) {
        out ??= { ...(row as Record<string, unknown>) };
        out[column] = Secret.of(v);
      }
    }
    return (out ?? row) as R;
  });
}

/** Throws TypeError when a query value is a Secret: reveal it by name inside the query's call. */
export function refuseSecretValues(values: readonly unknown[] | undefined): void {
  if (values?.some((v) => isSecret(v))) {
    throw new TypeError(
      "a Secret is not a query value: reveal it by name inside the query's call (TASK-241)"
    );
  }
}
