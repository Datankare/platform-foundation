/**
 * platform/data/auth-sessions.ts — every SQL text that names auth_sessions (TASK-241 round 3, L3;
 * ADR-063 C6)
 *
 * auth_sessions holds two secret columns: `csrf_token` (the session's forgery token, handed back to
 * the page, so it cannot be kept as a hash) and `sealed_tokens` (the provider's tokens, sealed
 * under SESSION_ENCRYPTION_KEY). They are read only through the named functions below:
 * readAuthSession and revokeAuthSessionsOf, whose rows platform/data maps to Secrets on read
 * (secret-columns.ts).
 *
 * The wrap is by construction, at the table: this is the only file in the app's code that writes
 * the name `auth_sessions` (__tests__/secret-columns-sql.test.ts refuses it, in any letter case, in
 * any string, template, JSX text or identifier anywhere else, round 4 R3-L2). Any read of a column
 * — by its name, under an alias, whole-row through `to_jsonb(t)`, `row_to_json(t)` or `t.*`, in a
 * comma-joined FROM — names its table here, so one closed rule covers every form. The export
 * function that takes a table as a parameter (tenant_export_rows) is closed by construction:
 * user-data.ts tenantExportColumns refuses any secret column. A wrap at the row mapper by table
 * would be weaker: pg reports no table for an expression such as `to_jsonb(s)`, so a whole-row read
 * would pass it. The retention job's and the erasure register's SQL for this table live here too,
 * and read neither secret column (asserted by platform/data/__tests__/auth-sessions.test.ts).
 *
 * @module platform/data
 */

import type { Secret } from "@/platform/kernel/secret";
import { withTenantTx } from "./tx";

/**
 * The table's name, for a register that is keyed by it (retention, erasure, export). This file is
 * the only app code that writes the name (round 4, R3-L2); everything else imports it from here.
 */
export const AUTH_SESSIONS_TABLE = "auth_sessions";

/** A session's record as stored; the secret columns are Secrets (secret-columns.ts). */
export interface AuthSessionRow {
  id_hash: string;
  kind: "user" | "guest";
  subject: string;
  method: string;
  csrf_token: Secret;
  sealed_tokens: Secret;
  token_version: number;
  created_at: Date | string;
  last_seen_at: Date | string;
  revoked_at: Date | string | null;
  revoked_reason: string | null;
}

/** A new session as written: the secret columns' text, revealed by the caller into this call. */
export interface NewAuthSessionRow {
  readonly idHash: string;
  readonly kind: "user" | "guest";
  readonly subject: string;
  readonly method: string;
  readonly csrfToken: string;
  readonly sealedTokens: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
}

/** Record a new session in the request's tenant. */
export async function insertAuthSession(row: NewAuthSessionRow): Promise<void> {
  await withTenantTx((tx) =>
    tx.query(
      `insert into auth_sessions
         (id_hash, kind, subject, method, csrf_token, sealed_tokens, created_at, last_seen_at)
       values ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
      [
        row.idHash,
        row.kind,
        row.subject,
        row.method,
        row.csrfToken,
        row.sealedTokens,
        row.createdAt,
        row.lastSeenAt,
      ]
    )
  );
}

/** One session by its id's hash, its secret columns as Secrets; null when there is none. */
export async function readAuthSession(idHash: string): Promise<AuthSessionRow | null> {
  const { rows } = await withTenantTx((tx) =>
    tx.query<AuthSessionRow>(
      "select id_hash, kind, subject, method, csrf_token, sealed_tokens, token_version, created_at, last_seen_at, revoked_at, revoked_reason from auth_sessions where id_hash = $1",
      [idHash]
    )
  );
  return rows[0] ?? null;
}

/** Mark a live session used at `at` (never earlier than it was). Whether one was touched. */
export async function touchAuthSession(idHash: string, at: string): Promise<boolean> {
  const { rowCount } = await withTenantTx((tx) =>
    tx.query(
      `update auth_sessions set last_seen_at = greatest(last_seen_at, $2::timestamptz)
        where id_hash = $1 and revoked_at is null`,
      [idHash, at]
    )
  );
  return (rowCount ?? 0) > 0;
}

/** Replace a live session's sealed tokens if its version is `expectedVersion`. Whether it did. */
export async function replaceAuthSessionTokens(
  idHash: string,
  expectedVersion: number,
  sealedTokens: string
): Promise<boolean> {
  const { rowCount } = await withTenantTx((tx) =>
    tx.query(
      `update auth_sessions set sealed_tokens = $3, token_version = token_version + 1
        where id_hash = $1 and token_version = $2 and revoked_at is null`,
      [idHash, expectedVersion, sealedTokens]
    )
  );
  return (rowCount ?? 0) > 0;
}

/** End a live session. Whether one was ended. */
export async function revokeAuthSession(
  idHash: string,
  reason: string,
  at: string
): Promise<boolean> {
  const { rowCount } = await withTenantTx((tx) =>
    tx.query(
      `update auth_sessions set revoked_at = $3::timestamptz, revoked_reason = $2
        where id_hash = $1 and revoked_at is null`,
      [idHash, reason, at]
    )
  );
  return (rowCount ?? 0) > 0;
}

/**
 * End every live session of `subject` but `exceptIdHash`; the ended rows, secret columns Secrets.
 */
export async function revokeAuthSessionsOf(
  subject: string,
  reason: string,
  at: string,
  exceptIdHash: string
): Promise<AuthSessionRow[]> {
  const { rows } = await withTenantTx((tx) =>
    tx.query<AuthSessionRow>(
      `update auth_sessions set revoked_at = $3::timestamptz, revoked_reason = $2
        where subject = $1 and revoked_at is null and id_hash <> $4
      returning id_hash, kind, subject, method, csrf_token, sealed_tokens, token_version, created_at, last_seen_at, revoked_at, revoked_reason`,
      [subject, reason, at, exceptIdHash]
    )
  );
  return rows;
}

/** How many live sessions `subject` has. */
export async function countLiveAuthSessions(subject: string): Promise<number> {
  const { rows } = await withTenantTx((tx) =>
    tx.query<{ n: number }>(
      "select count(*)::int as n from auth_sessions where subject = $1 and revoked_at is null",
      [subject]
    )
  );
  return rows[0]?.n ?? 0;
}

/** Delete every session of the request's tenant (tests' reset). */
export async function deleteTenantAuthSessions(): Promise<void> {
  await withTenantTx((tx) => tx.query("delete from auth_sessions"));
}

/** The retention job's delete (platform/jobs/retention.ts): ended or idle sessions past `$1`. */
export const AUTH_SESSIONS_RETENTION_SQL = `delete from auth_sessions
           where ctid in (select ctid from auth_sessions
                           where greatest(last_seen_at, coalesce(revoked_at, last_seen_at)) < $1
                           limit $2)`;

/**
 * The erasure register's SQL for this table (platform/auth/user-data.ts): count and delete the
 * account's sessions, and the export — which carries neither secret column (a credential, not a
 * record; user-data.ts's column register says why).
 */
export const AUTH_SESSIONS_ERASURE = {
  count:
    "select count(*)::int as n from auth_sessions where (lower(subject) = lower($1::text) or subject in (select cognito_sub from users where id = $1::uuid and cognito_sub is not null))",
  erase:
    "delete from auth_sessions where (lower(subject) = lower($1::text) or subject in (select cognito_sub from users where id = $1::uuid and cognito_sub is not null))",
  exportSql:
    "select to_jsonb(t) - '_k' as r, t._k::text as k from (select method, created_at, last_seen_at, revoked_at, revoked_reason, ctid as _k from auth_sessions where (lower(subject) = lower($1::text) or subject in (select cognito_sub from users where id = $1::uuid and cognito_sub is not null)) and ctid > $3::tid order by ctid limit $2::int) t",
} as const;
