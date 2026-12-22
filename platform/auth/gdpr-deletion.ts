/**
 * platform/auth/gdpr-deletion.ts — GDPR deletion manifest
 *
 * Implements the right to erasure (GDPR Article 17) using a
 * deletion manifest pattern. Each module registers what data
 * it holds for a user, and the manifest coordinates deletion
 * across all registered modules.
 *
 * One stage (platform TASK-231, ADR-060): every entry point — a person deleting their own account,
 * an administrator's erasure (a single sign-on person's request is answered through it), the
 * command bar's purge, a child's account past its consent period, and the reconciliation of an
 * account marked deleted without its record — calls eraseAccount, which in ONE call closes the
 * account (recorded, anonymised, sessions ended, the app's modules, the stores outside the
 * database), purges every table of the register (platform/auth/user-data.ts) and erases its
 * mentions in other tenants. Nothing waits for a retention period: there is none (it was 30 days, a
 * second stage run by a daily job).
 *
 * The gdpr.retention-purge job is a retry, not a stage, and runs on every tick: whatever an erasure
 * could not finish (a store down, the request's time up) is resumed by resumeErasures, through
 * eraseAccount again — every statement is idempotent, so a cut-off run simply resumes — and an
 * erasure is recorded complete (user_deletions.settled_at) only once the register has run once more
 * at least SETTLE_AFTER_SECONDS after the purge (settleErasures): a request already running when
 * the erasure began could still write a row under the erased id. A watched deadline
 * (checkErasureDeadlines) alerts any erasure not complete 24 hours after it was asked for, and
 * escalates at 72.
 *
 * The user row is anonymised and removed in the request's tenant (platform/data, ADR-053 D4).
 *
 * Each erasure is recorded in user_deletions (migration 049; requested_at and settled_at from 078):
 * when it was asked for, when the account was anonymised, which modules took part, when it was
 * purged, when its mentions in other tenants were erased and when it was settled. The record
 * outlives the account.
 *
 * Sprint 5, Tasks 5.1 + 5.2
 */

import { endSubjectSessions } from "@/platform/auth/session-revocation";
import { withOwnerTx, withTenantTx, type Tx } from "@/platform/data";
import { REQUEST_LIFETIME_SECONDS } from "@/platform/tenancy/context";
import { AuditWriteError, audited } from "@/platform/auth/audit";
import { ErasureRefused, refusedErasure } from "@/platform/auth/erasure-refusal";
import {
  LAST_ERASURE_APPROVERS,
  floorParams,
  isFloorRefusal,
  keepApproverFloor,
  type FloorCounted,
  type FloorWorkspace,
} from "@/platform/admin/erasure-approvers";
import { FloorReadingsMissing } from "@/platform/admin/eligible-approvers";
import { logger } from "@/lib/logger";
import {
  CALL_FAILED,
  WRITE_FAILED,
  logCaught,
} from "@/platform/observability/caught-error";
import { emailHash } from "@/platform/auth/user-provisioning";
import { invalidatePermissions } from "@/platform/auth/permissions-cache";
import {
  CROSS_TENANT_ERASURE,
  CROSS_TENANT_ERASURE_PAGES,
  DEPLOYMENT_ERASURE,
  eraseUserData,
  type ErasureStep,
  USER_DATA_TABLES,
} from "@/platform/auth/user-data";
import { raiseAlert } from "@/platform/observability/alert";
import {
  EXTERNAL_ERASURE_ALERT_ATTEMPTS,
  provenIdentityPool,
  listExternalErasures,
  pendingExternalErasures,
  runExternalErasures,
  type RecordedExternalErasure,
} from "@/platform/gdpr/external-erasure";
import { recogniseAcrossCopies } from "@/platform/kernel/identity";
import {
  ADDRESS_BOUNDS,
  mapJsonText,
  storedFreeJson,
} from "@/platform/auth/stored-free-text";
import { getSingleton } from "@/platform/kernel/singleton";

export interface DeletionModule {
  moduleName: string;
  description: string;
  tables: string[];
  /** Soft delete: anonymize PII, set deleted_at */
  softDelete: (userId: string) => Promise<{ success: boolean; error?: string }>;
  /** Hard purge: permanently remove all data */
  hardPurge: (userId: string) => Promise<{ success: boolean; error?: string }>;
}

/**
 * The registered deletion modules (one per process, ADR-032's registry, TASK-240 R2:
 * instrumentation's module copy and the routes' share it).
 */
const registeredModules: DeletionModule[] = getSingleton(
  "platform.auth.gdpr-deletion.modules",
  (): DeletionModule[] => []
);

/**
 * The soft delete found no account with the id.
 *
 * @internal exported for __tests__/kernel-identity.test.ts only (TASK-240): not an API; thrown and
 * caught inside this module.
 */
export class NoSuchUser extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.auth.NoSuchUser.v1");
  }
}

/**
 * The one address rewrite kept (TASK-231, ADR-060 E4; review M-2): a held action's operands are not
 * all free text — its other values run as typed when it is approved (a setting's proposed value may
 * be an address) — so storedFreeJson rewrites its text keys only, at write (HELD_INPUT_TEXT_KEYS).
 * At the account's erasure its own address, anywhere in a held action's input or effects — a whole
 * value or key, or inside a sentence — becomes its id, which the purge then erases. Case is folded
 * for A–Z only, the platform's own rule for addresses (storedEmail). JavaScript over the rows that
 * may mention it: no SQL function is needed (review L-4: 074's jsonb_erase_address_text and
 * jsonb_may_mention_text are no longer called).
 */
export const HELD_ACTION_MENTIONS_SQL = `select id::text as id, payload, effects from proposals
  where strpos(lower(payload::text collate "C"), lower($1::text collate "C")) > 0
     or strpos(lower(effects::text collate "C"), lower($1::text collate "C")) > 0
  for update`;

/**
 * `address` as a pattern of itself, A–Z in either case, as a whole address only: never the tail of
 * a longer local part (`joann@…` is not `ann@…`) or the head of a longer domain (ADDRESS_BOUNDS).
 */
export function addressAnywhere(address: string): RegExp {
  const parts = [...address].map((c) =>
    /^[a-z]$/i.test(c)
      ? `[${c.toLowerCase()}${c.toUpperCase()}]`
      : c.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")
  );
  return new RegExp(
    `${ADDRESS_BOUNDS.before}${parts.join("")}${ADDRESS_BOUNDS.after}`,
    "gu"
  );
}

/** Every held action of the tenant naming `address`: the address becomes `userId`. */
export async function rewriteHeldAddress(
  tx: Tx,
  address: string,
  userId: string
): Promise<number> {
  // The address as JSON prints it (an escaped character stays escaped), for the prefilter.
  const printed = JSON.stringify(address).slice(1, -1);
  const pattern = addressAnywhere(address);
  const swap = (text: string) => text.replace(pattern, userId);
  const { rows } = await tx.query<{ id: string; payload: unknown; effects: unknown }>(
    HELD_ACTION_MENTIONS_SQL,
    [printed]
  );
  let n = 0;
  for (const row of rows) {
    const payload = mapJsonText(row.payload, swap);
    const effects = mapJsonText(row.effects, swap);
    if (
      JSON.stringify(payload) === JSON.stringify(row.payload) &&
      JSON.stringify(effects) === JSON.stringify(row.effects)
    )
      continue;
    await tx.query(
      // free-text-writer: an erasure's rewrite: the erased account's address becomes its id
      "update proposals set payload = $2::jsonb, effects = $3::jsonb where id = $1::uuid",
      [row.id, JSON.stringify(payload), JSON.stringify(effects)]
    );
    n++;
  }
  return n;
}

/** What failure() says for NoSuchUser. */
const NO_SUCH_USER = "no such user";

/**
 * The erasure's own words when who approves cannot be read (077's functions not as it makes them).
 */
export const FLOOR_READINGS_UNREADABLE =
  "refused: who approves cannot be read — migration 077's functions are not as it makes them; paste 077 again (docs/MIGRATION_v5_to_v6.md)";

/**
 * Run a write: undefined when it succeeded; otherwise its error is logged with the erasure's
 * `step` and WRITE_FAILED is returned (FLOOR_READINGS_UNREADABLE when who approves cannot be
 * read) — erasure results and records are read on the admin console, so a store's own text never
 * goes into them (R-77).
 */
async function failure(
  step: string,
  write: () => Promise<unknown>
): Promise<string | undefined> {
  try {
    await write();
    return undefined;
  } catch (err) {
    // The account is not there: the result says so in this module's words (the delete route
    // answers it as not found), never a store's text.
    if (err instanceof NoSuchUser) return NO_SUCH_USER;
    // The two-approver floor refused it (nothing was written; the caller says why).
    if (isFloorRefusal(err)) return `refused: ${LAST_ERASURE_APPROVERS}`;
    // A guard of the caller's refused it (its own words; nothing was written).
    if (err instanceof ErasureRefused) return `refused: ${err.reason}`;
    // Who approves cannot be read: 077's functions are not as it makes them (alerted by
    // requireFloorReadings; readiness says it too). Said as such, never a generic write failure
    // (review R9-B L-1).
    if (err instanceof FloorReadingsMissing) {
      logger.error("Erasure refused: who approves cannot be read (migration 077)", {
        step,
        error: FLOOR_READINGS_UNREADABLE,
        what: err.missing.slice(0, 10),
        route: "platform/auth/gdpr-deletion",
      });
      return FLOOR_READINGS_UNREADABLE;
    }
    logCaught(logger, "Erasure write failed", err, {
      step,
      route: "platform/auth/gdpr-deletion",
    });
    return WRITE_FAILED;
  }
}

/**
 * A module's step; one that throws has failed (it never stops the others or the record).
 *
 * @external A registered module's erasure hook may reach outside the database (an identity
 * provider, a file store): an audited act that runs one passes `{ external: true }` (review 13 L5;
 * __tests__/audited-external-guard.test.ts reads this tag).
 */
async function runModule(
  step: () => Promise<{ success: boolean; error?: string }>
): Promise<{ success: boolean; error?: string }> {
  try {
    return await step();
  } catch (err) {
    logCaught(logger, "Erasure module step failed", err, {
      route: "platform/auth/gdpr-deletion",
    });
    return { success: false, error: CALL_FAILED };
  }
}

/**
 * Register a module's deletion handler.
 * Called at startup by each module that stores user data.
 */
export function registerDeletionModule(module: DeletionModule): void {
  const existing = registeredModules.find((m) => m.moduleName === module.moduleName);
  if (existing) {
    logger.warn("Deletion module already registered, replacing", {
      moduleName: module.moduleName,
      route: "platform/auth/gdpr-deletion",
    });
    const idx = registeredModules.indexOf(existing);
    registeredModules[idx] = module;
    return;
  }
  registeredModules.push(module);
}

/**
 * Get all registered deletion modules.
 */
export function getDeletionModules(): DeletionModule[] {
  return [...registeredModules];
}

/** How the soft delete is asked for. */
export interface SoftDeleteOptions {
  /**
   * The system asks (a job), not a person: `requestedBy` is the agent's name, recorded as the
   * audit record's agent (a person's request names their users.id, the actor).
   */
  readonly system?: boolean;
  /** Why, for the audit record (e.g. "parental_consent_expired"). */
  readonly trigger?: string;
}

/** What the soft delete did; `external`: the stores outside the database still to be erased. */
export interface SoftDeleteResult {
  readonly success: boolean;
  readonly errors: string[];
  /**
   * Refused at the two-approver floor (errors: refusedErasure(LAST_ERASURE_APPROVERS)): how many
   * approvers the tenant would keep, and whether other tenants' operators were counted. Nothing
   * was erased and nothing recorded.
   */
  readonly floor?: {
    readonly left: number;
    readonly counted: FloorCounted;
    readonly workspace: FloorWorkspace;
  };
  /** The external stores (platform/gdpr/external-erasure.ts) not yet erased; retried by the job. */
  readonly externalPending?: readonly string[];
  /**
   * The account was closed and its erasure recorded (user_deletions) — the rest of the erasure can
   * run, and is resumed by the job until it is done. False: nothing was written (refused at the
   * floor, no such account, the audit or the store unavailable).
   */
  readonly recorded?: boolean;
}

/**
 * The users columns the soft delete clears, with what they become (TASK-193, audit A-16: the
 * parent's address, the ban reason, the time zone and language stayed until the purge, and went
 * out in any tenant export meanwhile). __tests__/db/erasure-reconciliation.db.test.ts requires
 * every column of users that can hold personal data to be here or in SOFT_DELETE_KEPT.
 */
export const SOFT_DELETE_CLEARED: readonly string[] = [
  "email",
  "display_name",
  "real_name",
  "avatar_url",
  "date_of_birth",
  "parental_consent_email",
  "ban_reason",
  "ban_note",
  "timezone",
  "language_preference",
  "last_login_at",
];

/** The users columns the soft delete keeps until the purge, with why. */
export const SOFT_DELETE_KEPT: Readonly<Record<string, string>> = {
  id: "the account's key, which the erasure record and every mention use",
  cognito_sub:
    "the closed identity: an erased account's identity is refused at sign-in until the purge (it is also on the erasure record)",
  tenant_id: "the account's tenant",
  role_id: "a reference to the role catalog",
  account_status: "the account's standing, which a ban keeps (A-11; also on the record)",
  status_changed_by:
    "the staff member's id on a standing change (their record, not this account's)",
};

/** The alert raised when an erasure's close fails (review L-4; docs/runbooks/jobs.md §6). */
export const ERASURE_CLOSE_FAILED_ALERT = "gdpr.erasure_close_failed";

/**
 * Record an erasure asked for whose close failed (review L-4): a user_deletions row with
 * close_pending, its purge never due (`infinity`: a build before 078 never purges an account not
 * closed), retried by resumeErasures after a growing interval like a purge (5 minutes, doubling, at
 * most an hour), its deadline counted from its first ask (requested_at), and alerted
 * (gdpr.erasure_close_failed). A row already there — the account closed, or pending — keeps what it
 * has, but a pending one counts the attempt. Never throws: what it cannot write is logged.
 */
async function recordClosePending(userId: string, requestedBy: string): Promise<void> {
  raiseAlert({
    name: ERASURE_CLOSE_FAILED_ALERT,
    message:
      "An account's erasure could not close the account (the database, or a function it calls not as its migration made it); it is recorded as pending and retried every tick. Readiness json-bound names a changed function (docs/runbooks/jobs.md §6).",
    count: 1,
  });
  const writeError = await failure("an erasure's pending close", () =>
    withTenantTx((tx) =>
      tx.query(
        `insert into user_deletions (user_id, requested_by, purge_after, close_pending, purge_attempts, purge_retry_at, last_purge_error)
         values ($1::uuid, $2, 'infinity', true, 1, now() + interval '5 minutes', 'close')
         on conflict (tenant_id, user_id) do update
           set purge_attempts = user_deletions.purge_attempts + 1,
               purge_retry_at = now() + least(interval '1 hour', interval '5 minutes' * power(2, least(user_deletions.purge_attempts, 8))),
               last_purge_error = 'close'
         where user_deletions.close_pending`,
        [userId, requestedBy]
      )
    )
  );
  if (writeError) {
    logger.error("An erasure's failed close could not be recorded; it is alerted", {
      userId,
      error: writeError,
      route: "platform/auth/gdpr-deletion",
    });
  }
}

/**
 * eraseAccount's first part — close the account: recorded, anonymised, and its purge due now, as
 * ONE transaction (TASK-193, audit B-6/D-10: the record was written in a later transaction, after
 * the modules ran, so a failure in between left an account marked deleted — refused at sign-in, so
 * the user could not retry — that no purge would ever select; a banned address's hash, written from
 * the address the first attempt had already cleared, was lost on any retry). Then the app's
 * modules' soft deletes, and the stores outside the database (the sign-in identity first), whose
 * outcomes are recorded on the erasure and retried by the job until done.
 *
 * reconcileErasures (the gdpr.retention-purge job) records any account marked deleted without an
 * erasure record — one left by the code before this change — so every erasure completes.
 *
 * @internal Not an entry point (TASK-231): every erasure starts at eraseAccount, which runs this
 * and then the purge in the same call. __tests__/erasure-entry-points.test.ts fails on any caller
 * outside this module (tests apart, which drive the parts one by one).
 */
export async function softDeleteUser(
  userId: string,
  requestedBy: string,
  options: SoftDeleteOptions = {}
): Promise<SoftDeleteResult> {
  try {
    // Recorded before anything is deleted; no record, no deletion (Adversarial Validation, 6).
    // A partial deletion reports failure, which audited() records as a follow-up. The record is
    // written once the two-approver floor has passed, inside the transaction that closes the
    // account and on its connection (deferAttempt): one connection per erasure, at any pool size
    // (review R4-A M-1, R4-B M1) and in either deployment mode — the floor's readings of other
    // tenants run on it too, through 077's erasure_floor_counts (reviews R6-A M-2, R7-A M-1). It
    // commits with the erasure or not at all. An erasure the floor refuses leaves no record
    // (review R3-B N-3); any other failure is recorded after it (R4-B N3).
    let floor: SoftDeleteResult["floor"];
    let attemptFailed: unknown;
    return await audited(
      {
        action: "account_deleted",
        ...(options.system ? { agent: requestedBy } : { actorId: requestedBy }),
        targetId: userId,
        details: {
          phase: "soft_delete",
          moduleCount: registeredModules.length,
          ...(options.trigger ? { trigger: options.trigger } : {}),
        },
      },
      async (attempt): Promise<SoftDeleteResult> => {
        const errors: string[] = [];

        // 1. Anonymise the user record and record the erasure, in one transaction (B-6). Again is
        //    fine: an already-deleted user stays deleted, and its record keeps what it had. A
        //    banned account's address is kept only as a hash, so the ban follows the address to a
        //    new identity and erasing the account does not lift it (audit A-11).
        let subject: string | null = null;
        const userError = await failure("soft delete: the account's rows", () =>
          withTenantTx((tx) =>
            // The two-approver floor (platform/admin/erasure-approvers.ts): the account's going may
            // not leave a tenant fewer than two people who can approve an erasure — decided under
            // the floor's lock, held until this transaction commits; an account that approves
            // nothing takes no lock. Every erasure comes here: the account's own, an admin's, a
            // consent's expiry.
            keepApproverFloor(tx, { affected: [userId], how: "leaves" }, async () => {
              try {
                await attempt();
              } catch (err) {
                attemptFailed = err;
                throw err;
              }
              const before = await tx.query<{
                email: string | null;
                status: string;
                sub: string | null;
              }>(
                "select email, account_status::text as status, cognito_sub as sub from users where id = $1::uuid for update",
                [userId]
              );
              if (before.rowCount === 0) throw new NoSuchUser();
              const standing = before.rows[0]?.status ?? null;
              subject = before.rows[0]?.sub ?? null;
              const email = before.rows[0]?.email;
              const addressHash =
                standing === "banned" && email ? emailHash(email) : null;
              // No address is searched for in free text (TASK-231, ADR-060): none is stored there
              // (storedFreeText, platform/auth/stored-free-text.ts). A held action is the one store
              // whose operands run as typed — a setting's proposed value may be an address — so the
              // account's own address, as a whole value or key, becomes its id there, and the purge
              // then finds it by its id (ADR-060 E4, "the held action's operands").
              if (email) await rewriteHeldAddress(tx, email, userId);
              await tx.query(
                `update users
                  set email = null, display_name = '[deleted]', real_name = null,
                      avatar_url = null, date_of_birth = null, parental_consent_email = null,
                      ban_reason = null, ban_note = null, timezone = 'UTC',
                      language_preference = 'en',
                      last_login_at = null, deleted_at = now()
                where id = $1::uuid and deleted_at is null`,
                [userId]
              );
              // The record the purge works from — in the same transaction: no anonymised account
              // without it, and no record of an erasure that did not happen. Its purge is due now
              // (TASK-231: there is no retention period); requested_at is when it was asked for,
              // the start of its deadline (checkErasureDeadlines).
              await tx.query(
                `insert into user_deletions (user_id, requested_by, modules, standing, email_hash, email_hash_key, email_hash_scheme, cognito_sub, purge_after)
               values ($1::uuid, $2, $3::jsonb, $4, $5, $6, $7, $8, now())
               on conflict (tenant_id, user_id) do update
                 set requested_by = case when user_deletions.close_pending then user_deletions.requested_by else excluded.requested_by end,
                     modules = excluded.modules,
                     -- A close that failed before (close_pending, review L-4) is done now; who
                     -- asked for it stays who asked, not the job that retried it.
                     close_pending = false,
                     cognito_sub = coalesce(excluded.cognito_sub, user_deletions.cognito_sub),
                     -- Asked again (round 1): the erasure keeps its attempts and its deadline; its
                     -- purge is due now.
                     purge_after = least(user_deletions.purge_after, excluded.purge_after),
                     standing = coalesce(excluded.standing, user_deletions.standing),
                     email_hash_key = case when excluded.email_hash is null then user_deletions.email_hash_key else excluded.email_hash_key end,
                     email_hash_scheme = case when excluded.email_hash is null then user_deletions.email_hash_scheme else excluded.email_hash_scheme end,
                     email_hash = coalesce(excluded.email_hash, user_deletions.email_hash)`,
                [
                  userId,
                  requestedBy,
                  JSON.stringify(registeredModules.map((m) => m.moduleName)),
                  standing,
                  addressHash?.hash ?? null,
                  addressHash?.keyId ?? null,
                  addressHash?.scheme ?? null,
                  // The identity, so it is never given a fresh account — kept for an account
                  // re-linked to a new pool, whose subject is not its id (TASK-174, migration 054).
                  subject,
                ]
              );
            }).catch((err: unknown) => {
              if (isFloorRefusal(err)) floor = floorParams(err);
              throw err;
            })
          )
        );
        // The attempt could not be recorded: no record, no deletion (and nothing was written). The
        // request is recorded as pending all the same (review L-4), so the job tries it again.
        if (attemptFailed) {
          await recordClosePending(userId, requestedBy);
          throw attemptFailed;
        }
        if (floor) {
          return {
            success: false,
            errors: [refusedErasure(LAST_ERASURE_APPROVERS)],
            floor,
          };
        }

        if (userError) {
          // Nothing to erase is not an erasure; an erasure not recorded did not happen. A close
          // that failed — the database, or a function it calls not as its migration made it — is
          // recorded as pending (review L-4): retried by the job, counted by the deadline, alerted.
          if (userError !== NO_SUCH_USER) await recordClosePending(userId, requestedBy);
          return {
            success: false,
            errors: [
              userError === "no such user"
                ? "users: no such user"
                : `users: ${userError}`,
            ],
          };
        }
        // The deleted account's cached permissions go at once, here and on every instance
        // (review 7 M5: they were served until the cache's TTL ran out).
        if (subject) await invalidatePermissions(subject);
        // Every session of the erased account ends now (ADR-057 D6); its session records are
        // deleted with the account's data (platform/auth/user-data.ts, auth_sessions).
        await endSubjectSessions(subject, "account_erased");

        // 2. Run soft delete on all registered modules
        for (const mod of registeredModules) {
          const result = await runModule(() => mod.softDelete(userId));
          if (!result.success) {
            errors.push(`${mod.moduleName}: ${result.error || "Unknown error"}`);
          }
        }

        // 3. The stores outside the database — the sign-in identity first (B-8/D-9): erased with
        //    the administrative credentials, each outcome recorded; one not done is retried by the
        //    gdpr.retention-purge job until it is, and blocks the purge's completion meanwhile.
        //    First the pool, recorded only when the identity is proven present in it (S2 round 2:
        //    an old-pool account, never re-linked, is not proven here — its "not found" stays
        //    unverified until two operators attest it). Never replaced once recorded.
        // The subject proven is the one the erasure recorded (user_deletions.cognito_sub, N-55):
        // the one the erase will use, read by both from the same table.
        await recordProvenIdentityPool(userId);
        const external = await eraseExternalStores(userId);

        return {
          success: errors.length === 0,
          errors,
          recorded: true,
          ...(external.pending.length > 0 ? { externalPending: external.pending } : {}),
        };
      },
      // The registered modules and the external stores reach outside the database (an identity
      // provider, a file store): never inside a caller's transaction, whose rollback could not
      // undo them (review 13 L5).
      {
        external: true,
        deferAttempt: true,
        unrecorded: ({ result }) => result?.floor !== undefined,
      }
    );
  } catch (err) {
    if (err instanceof AuditWriteError)
      return { success: false, errors: ["audit unavailable"] };
    throw err;
  }
}

/**
 * Record the pool the identity is proven present in, if it is, on an erasure with none — and return
 * it (null when not proven, or not recorded). The subject is the erasure record's
 * (user_deletions.cognito_sub), the one the erase uses (N-55: the proof read users.cognito_sub and
 * the erase user_deletions.cognito_sub, so a nulled or re-linked subject in users made them
 * disagree). `sub`: the record's subject already read by the caller; read here when not given.
 */
async function recordProvenIdentityPool(
  userId: string,
  sub?: string | null
): Promise<string | null> {
  let subject = sub;
  if (subject === undefined) {
    const read = await withTenantTx((tx) =>
      tx.query<{ sub: string | null }>(
        "select cognito_sub as sub from user_deletions where user_id = $1::uuid",
        [userId]
      )
    ).catch(() => undefined);
    if (!read?.rows.length) return null;
    subject = read.rows[0].sub;
  }
  const pool = await provenIdentityPool({ userId, sub: subject });
  if (!pool) return null;
  const error = await failure("the identity pool record", () =>
    withTenantTx((tx) =>
      tx.query(
        "update user_deletions set identity_pool = $2 where user_id = $1::uuid and identity_pool is null",
        [userId, pool]
      )
    )
  );
  if (error) {
    logger.warn("An erasure's identity pool could not be recorded; it stays unverified", {
      userId,
      error,
      route: "platform/auth/gdpr-deletion",
    });
    return null;
  }
  return pool;
}

/** Who records an erasure found without its record (reconcileErasures). */
export const ERASURE_RECONCILE_ACTOR = "system:erasure-reconcile";

/**
 * Record every account of the current tenant marked deleted that has no erasure record (TASK-193,
 * audit B-6): left by the soft delete before it wrote both in one transaction, or by anything that
 * sets deleted_at alone. Each is given its record — its purge due now (TASK-231: no retention
 * period), its identity kept for the external erasure — and the system's recording of it is
 * audited; an alert says how many were found. The same run's resumeErasures then completes each
 * through eraseAccount, like any other erasure. At most `limit` per run.
 *
 * The audit record is written in the same statement as the erasure record (all or nothing), its
 * details built here and passed through the stored-text rule (storedFreeJson, TASK-231 E4: every
 * direct audit_log insert goes through recordAudit or the rule).
 *
 * @scheduled gdpr.retention-purge
 */
export async function reconcileErasures(agent: string, limit = 500): Promise<number> {
  const details = storedFreeJson({
    phase: "erasure_recorded",
    trigger: "reconcile",
    agent: ERASURE_RECONCILE_ACTOR,
    by: agent,
    outcome: "succeeded",
  });
  const { rows } = await withTenantTx((tx) =>
    tx.query<{ user_id: string }>(
      `with orphan as (
         select u.id, u.deleted_at, u.cognito_sub, u.account_status::text as standing
           from users u
          where u.deleted_at is not null
            and not exists (select 1 from user_deletions d where d.user_id = u.id)
          order by u.deleted_at
          limit $3::int
       ),
       recorded as (
         insert into user_deletions (user_id, requested_by, modules, standing, cognito_sub, soft_deleted_at, purge_after)
         select o.id, $1, $2::jsonb, o.standing, o.cognito_sub, o.deleted_at, now()
           from orphan o
         on conflict (tenant_id, user_id) do nothing
         returning user_id
       ),
       audit as (
         insert into audit_log (action, target_id, details)
         select 'account_deleted'::audit_action, r.user_id, $4::jsonb
           from recorded r
       )
       select user_id from recorded`,
      [
        ERASURE_RECONCILE_ACTOR,
        JSON.stringify(registeredModules.map((m) => m.moduleName)),
        limit,
        JSON.stringify(details),
      ]
    )
  );
  if (rows.length > 0) {
    raiseAlert({
      name: "gdpr.erasure_unrecorded",
      message: `${rows.length} account(s) marked deleted had no erasure record; each is now recorded and erased in this run. Find what deleted them without eraseAccount (docs/runbooks/jobs.md).`,
      count: rows.length,
    });
  }
  return rows.length;
}

/**
 * Erase `userId` from every registered external store not yet done for it, and record each outcome
 * on its erasure record (platform/gdpr/external-erasure.ts). Returns the stores still pending. An
 * account with no erasure record has nothing to run (the reconcile records it first).
 */
async function eraseExternalStores(
  userId: string,
  /** The subject when the account has no erasure record (a purge without one): not recorded. */
  unrecordedSub?: string | null
): Promise<{ readonly pending: readonly string[] }> {
  const { rows } = await withTenantTx((tx) =>
    tx.query<{
      sub: string | null;
      pool: string | null;
      external: Record<string, RecordedExternalErasure>;
    }>(
      "select cognito_sub as sub, identity_pool as pool, external_erasures as external from user_deletions where user_id = $1::uuid",
      [userId]
    )
  );
  if (!rows.length) {
    if (unrecordedSub === undefined) return { pending: pendingExternalErasures({}) };
    const once = await runExternalErasures(
      // Proven present first, as the soft delete's record is (S2 round 2).
      {
        userId,
        sub: unrecordedSub,
        pool: await provenIdentityPool({ userId, sub: unrecordedSub }),
      },
      {}
    );
    return { pending: once.pending };
  }
  // N-54: the pool is proven at erase time too — on every attempt while none is recorded, before
  // the delete — not only at soft-delete time: a lookup throttled or not yet permitted then, or an
  // earlier delete whose outcome was lost, no longer leaves the step for attestation when this
  // attempt can prove where the identity is. Same subject as the erase (N-55).
  const pool = rows[0].pool ?? (await recordProvenIdentityPool(userId, rows[0].sub));
  const run = await runExternalErasures(
    { userId, sub: rows[0].sub, pool },
    rows[0].external ?? {}
  );
  const writeError = await failure("the external stores' outcomes", () =>
    withTenantTx((tx) =>
      tx.query(
        // Merged per store (round 1, attestation): a store an operator attested meanwhile keeps
        // its record, and an attestation request made or withdrawn meanwhile stands as it is now —
        // while the step is still unverifiable: any other outcome (S2 round 2: refused,
        // unavailable) drops an open request, which was asked about a pool it no longer shows.
        `update user_deletions d
            set external_erasures = d.external_erasures || coalesce((
              select jsonb_object_agg(n.key,
                       case when d.external_erasures -> n.key ? 'doneAt' then d.external_erasures -> n.key
                            else (n.value - 'attestationRequest')
                                 || case when d.external_erasures -> n.key ? 'attestationRequest'
                                          and coalesce((n.value ->> 'poolUnverified')::boolean, false)
                                         then jsonb_build_object('attestationRequest', d.external_erasures -> n.key -> 'attestationRequest')
                                         else '{}'::jsonb end
                       end)
                from jsonb_each($2::jsonb) n), '{}'::jsonb)
          where d.user_id = $1::uuid`,
        [userId, JSON.stringify(run.outcomes)]
      )
    )
  );
  if (writeError) {
    logger.error(
      "An external erasure's outcome could not be recorded; it will run again",
      {
        userId,
        error: writeError,
        route: "platform/auth/gdpr-deletion",
      }
    );
  }
  return { pending: run.pending };
}

/** What one external-erasure retry run did. */
export interface ExternalRetryResult {
  readonly due: number;
  readonly done: number;
  readonly pending: number;
  readonly stopped: boolean;
}

/**
 * Retry the external erasures still pending in the current tenant (TASK-193, audit B-8/D-9) —
 * every erasure, purged or not, whose stores outside the database are not all done and whose
 * retry is due — at most `limit` per run. A store still pending after
 * EXTERNAL_ERASURE_ALERT_ATTEMPTS attempts is alerted (gdpr.external_erasure_pending).
 *
 * @scheduled gdpr.retention-purge
 */
export async function retryExternalErasures(
  limit = 100,
  signal?: AbortSignal
): Promise<ExternalRetryResult> {
  const names = listExternalErasures().map((e) => e.name);
  const { rows } = await withTenantTx((tx) =>
    tx.query<{ user_id: string }>(
      `select user_id from user_deletions
        where exists (select 1 from unnest($1::text[]) as n(name)
                       where external_erasures -> n.name ->> 'doneAt' is null
                         and coalesce((external_erasures -> n.name ->> 'retryAt')::timestamptz, '-infinity'::timestamptz) <= now())
        order by soft_deleted_at, user_id
        limit $2::int`,
      [names, limit]
    )
  );
  let done = 0;
  let pending = 0;
  let stopped = false;
  for (const { user_id: userId } of rows) {
    if (signal?.aborted) {
      stopped = true;
      break;
    }
    const r = await eraseExternalStores(userId);
    if (r.pending.length === 0) done++;
    else pending++;
  }
  const { rows: stuck } = await withTenantTx((tx) =>
    tx.query<{ n: number }>(
      `select count(*)::int as n from user_deletions
        where exists (select 1 from unnest($1::text[]) as n(name)
                       where external_erasures -> n.name ->> 'doneAt' is null
                         and coalesce((external_erasures -> n.name ->> 'poolUnverified')::boolean, false) = false
                         and coalesce((external_erasures -> n.name ->> 'attempts')::int, 0) >= $2::int)`,
      [names, EXTERNAL_ERASURE_ALERT_ATTEMPTS]
    )
  );
  if ((stuck[0]?.n ?? 0) > 0) {
    raiseAlert({
      name: "gdpr.external_erasure_pending",
      message: `${stuck[0].n} erasure(s) could not remove the person from a store outside the database (the identity provider: check its administrative credentials and their AdminDeleteUser permission). They are retried until done (docs/runbooks/jobs.md).`,
      count: stuck[0].n,
    });
  }
  const { rows: unverified } = await withTenantTx((tx) =>
    tx.query<{ n: number }>(
      `select count(*)::int as n from user_deletions
        where exists (select 1 from unnest($1::text[]) as n(name)
                       where external_erasures -> n.name ->> 'doneAt' is null
                         and coalesce((external_erasures -> n.name ->> 'poolUnverified')::boolean, false))`,
      [names]
    )
  );
  if ((unverified[0]?.n ?? 0) > 0) {
    raiseAlert({
      name: "gdpr.identity_pool_unverified",
      message: `${unverified[0].n} erasure(s) did not find the person's identity, but in a pool not shown to be the one the account was in (an older pool, or one not confirmed): they stay pending. Delete the identity from its pool, or confirm the pool (docs/runbooks/jobs.md §6).`,
      count: unverified[0].n,
    });
  }
  return { due: rows.length, done, pending, stopped };
}

/**
 * eraseAccount's second part — purge the account's data: permanently removes all data across all
 * modules, in the same call that closed the account (TASK-231), and again whenever the job resumes
 * an erasure that did not finish, and once more in the settling pass.
 *
 * The app's modules run first; then the platform's register (platform/auth/user-data.ts) erases
 * every platform table that holds the user's data, user row last, in one transaction — all of
 * it or none (audit X-15, E-8: before, only the user row was deleted). The erasure is marked
 * complete only when every store outside the database is erased too (TASK-193, B-8/D-9): one
 * still pending is tried again here, and while it stays pending the purge reports failure and is
 * retried.
 *
 * @internal Not an entry point (TASK-231): run by eraseAccount and settleErasures only
 * (__tests__/erasure-entry-points.test.ts fails on any other caller outside tests).
 */
export async function hardPurgeUser(
  userId: string
): Promise<{ success: boolean; errors: string[]; steps?: readonly ErasureStep[] }> {
  const errors: string[] = [];
  let steps: readonly ErasureStep[] | undefined;
  // The account's identity, read before its row goes: what the external stores know it by when
  // it has no erasure record to keep it. With a record, the proof and the erase both read the
  // record's subject (eraseExternalStores, N-55); this one is used only without one, for both.
  const subject = await withTenantTx((tx) =>
    tx.query<{ sub: string | null }>(
      "select cognito_sub as sub from users where id = $1::uuid",
      [userId]
    )
  )
    .then((r) => r.rows[0]?.sub ?? null)
    .catch(() => null);

  // 1. Run hard purge on all registered modules
  for (const mod of registeredModules) {
    const result = await runModule(() => mod.hardPurge(userId));
    if (!result.success) {
      errors.push(`${mod.moduleName}: ${result.error || "Unknown error"}`);
    }
  }

  // 2. The platform's tables, the user row last, in one transaction.
  const userError = await failure("hard purge: the platform's tables", async () => {
    steps = await withTenantTx((tx) => eraseUserData(tx, userId));
  });

  if (userError) {
    errors.push(`users: ${userError}`);
  }

  // 3. The stores outside the database: none may still hold the person when it is complete.
  const external = await eraseExternalStores(userId, subject).catch((err: unknown) => {
    logCaught(logger, "Erasure: the external stores could not be erased", err, {
      userId,
      route: "platform/auth/gdpr-deletion",
    });
    return { pending: ["the external stores (their erasure did not complete)"] };
  });
  if (external.pending.length > 0) {
    errors.push(`external: ${external.pending.join(", ")} not yet erased`);
  }

  // 4. Mark the erasure complete — only when everything was removed.
  if (errors.length === 0) {
    const recordError = await failure("hard purge: the deletion record", () =>
      withTenantTx((tx) =>
        tx.query(
          "update user_deletions set purged_at = now(), purge_retry_at = null, last_purge_error = null where user_id = $1::uuid and purged_at is null",
          [userId]
        )
      )
    );
    if (recordError) {
      logger.error("Failed to mark the deletion purged", {
        userId,
        error: recordError,
        route: "platform/auth/gdpr-deletion",
      });
      errors.push(`deletion record: ${recordError}`);
    }
  }

  return { success: errors.length === 0, errors, ...(steps ? { steps } : {}) };
}

/** After this many failed purges an erasure is alerted (gdpr.erasure_stuck). */
export const PURGE_ALERT_ATTEMPTS = 5;

/**
 * The longest a request can run (seconds), enforced on any host (review L-1): no transaction of a
 * request begins after REQUEST_LIFETIME_SECONDS from its start, and the database ends one that
 * would outlive it (transaction_timeout; platform/data/tx.ts, platform/tenancy/context.ts —
 * __tests__/request-lifetime.test.ts and __tests__/db/request-lifetime.db.test.ts hold it). A
 * request already running when an erasure began — its sessions are ended first — could still write
 * a row under the erased id until then, and not after.
 */
export const LONGEST_REQUEST_SECONDS = REQUEST_LIFETIME_SECONDS;

/**
 * How long after the purge the register runs once more before the erasure is recorded complete
 * (settleErasures): at least the longest a request can run.
 */
export const SETTLE_AFTER_SECONDS = LONGEST_REQUEST_SECONDS;

/** An erasure not complete this long after it was asked for raises gdpr.erasure_overdue. */
export const ERASURE_DEADLINE_HOURS = 24;
/** …and this long after, gdpr.erasure_overdue_escalated. */
export const ERASURE_ESCALATION_HOURS = 72;

/** The alerts the erasure's deadline raises (docs/runbooks/jobs.md §6, the operators' view). */
export const ERASURE_DEADLINE_ALERTS = {
  overdue: "gdpr.erasure_overdue",
  escalated: "gdpr.erasure_overdue_escalated",
} as const;

/** How eraseAccount is asked. */
export interface EraseAccountOptions extends SoftDeleteOptions {
  /** Checked between the erasure's steps: aborted, the rest is left to the job (resumed). */
  readonly signal?: AbortSignal;
}

/** What one eraseAccount call did. */
export interface AccountErasure {
  /**
   * Closing the account (anonymised, recorded, sessions ended, the stores outside the database);
   * undefined when the account was already closed and this call resumed its erasure.
   */
  readonly closed?: SoftDeleteResult;
  /** The erasure is recorded (user_deletions): what is not done now, the job resumes. */
  readonly recorded: boolean;
  /** Every table of the register purged and the stores outside the database erased. */
  readonly purged: boolean;
  /** Its mentions in other tenants, and its attribution across the deployment, erased. */
  readonly mentionsErased: boolean;
  /** What the purge did, entry by entry (the admin purge's count). */
  readonly steps?: readonly ErasureStep[];
  /** The steps not done, by name (never a store's text): resumed by the job. */
  readonly pending: readonly string[];
}

interface ErasureState {
  readonly purged: boolean;
  readonly mentionsErased: boolean;
}

/** The erasure record's state, or null when the account has none or its close is pending. */
async function erasureState(userId: string): Promise<ErasureState | null> {
  const { rows } = await withTenantTx((tx) =>
    tx.query<{ purged: boolean; mentions: boolean; pending: boolean }>(
      "select purged_at is not null as purged, mentions_erased_at is not null as mentions, close_pending as pending from user_deletions where user_id = $1::uuid",
      [userId]
    )
  );
  // A close still pending (review L-4) is closed first, as if nothing were recorded.
  return rows.length && !rows[0].pending
    ? { purged: rows[0].purged, mentionsErased: rows[0].mentions }
    : null;
}

/**
 * Erase an account — the one function every entry point calls (platform TASK-231, ADR-060 E1): a
 * person deleting their own account, an administrator's erasure and the command bar's purge
 * (platform/gdpr/account-erasure.ts; a single sign-on person's request is answered through it), a
 * child's account past its consent period (coppa.ts), and the job resuming what an erasure could
 * not finish (resumeErasures; an account reconciled without its record among them).
 *
 * In one call: the account is closed (softDeleteUser: the two-approver floor, the record, the
 * anonymised row, sessions ended, the app's modules, the stores outside the database), its data
 * purged (hardPurgeUser: the app's modules, the register in one transaction, the stores outside the
 * database), and its mentions in other tenants and its attribution across the deployment erased
 * (eraseMentionsOf). An account already closed — its erasure recorded — is not closed
 * again: the call resumes where it stopped. A step that fails is recorded on the erasure and
 * resumed by the job on its next tick; nothing is ever waited for.
 *
 * `requestedBy`: the person asking (their users.id), or with `system` the agent's name.
 *
 * @external Runs the registered modules' erasure hooks and the stores outside the database: an
 * audited act that runs it passes `{ external: true }`.
 */
export async function eraseAccount(
  userId: string,
  requestedBy: string,
  options: EraseAccountOptions = {}
): Promise<AccountErasure> {
  let closed: SoftDeleteResult | undefined;
  let state = await erasureState(userId);
  if (!state) {
    closed = await softDeleteUser(userId, requestedBy, options);
    if (!closed.recorded) {
      return {
        closed,
        recorded: false,
        purged: false,
        mentionsErased: false,
        pending: [],
      };
    }
    state = { purged: false, mentionsErased: false };
  }
  const pending: string[] = [];
  let steps: readonly ErasureStep[] | undefined;
  let purged = state.purged;
  if (!purged) {
    if (options.signal?.aborted) pending.push("purge");
    else {
      const run = await purgeRecorded(userId, requestedBy, options);
      purged = run.purged;
      steps = run.steps;
      if (!purged) pending.push(...run.failed);
    }
  }
  let mentionsErased = state.mentionsErased;
  if (purged && !mentionsErased) {
    if (options.signal?.aborted) pending.push("mentions");
    else {
      mentionsErased = await eraseMentionsOf(userId, options.signal);
      if (!mentionsErased) pending.push("mentions");
    }
  }
  return {
    ...(closed ? { closed } : {}),
    recorded: true,
    purged,
    mentionsErased,
    ...(steps ? { steps } : {}),
    pending,
  };
}

/**
 * Purge a recorded erasure, audited (gdpr_purge_executed: by the person, or the system's agent),
 * and on failure record it and when it is tried again (deferPurge). `failed`: the failing steps'
 * names.
 */
async function purgeRecorded(
  userId: string,
  requestedBy: string,
  options: EraseAccountOptions
): Promise<{ purged: boolean; steps?: readonly ErasureStep[]; failed: string[] }> {
  let failedSteps: string | undefined;
  let steps: readonly ErasureStep[] | undefined;
  let purged = false;
  try {
    const result = await audited(
      {
        action: "gdpr_purge_executed",
        ...(options.system ? { agent: requestedBy } : { actorId: requestedBy }),
        targetId: userId,
        details: {
          phase: "hard_purge",
          ...(options.trigger ? { trigger: options.trigger } : {}),
        },
      },
      async () => {
        const r = await hardPurgeUser(userId);
        steps = r.steps;
        if (!r.success) failedSteps = failingSteps(r.errors);
        return r.success
          ? { success: true as const }
          : { success: false as const, error: r.errors.join("; ") };
      },
      // The modules' hard purge may reach outside the database (review 13 L5).
      { external: true }
    );
    purged = result.success;
  } catch (err) {
    if (!(err instanceof AuditWriteError)) throw err;
    failedSteps = "audit";
  }
  if (failedSteps !== undefined) await deferPurge(userId, failedSteps);
  return {
    purged,
    ...(steps ? { steps } : {}),
    failed: failedSteps ? failedSteps.split(", ") : purged ? [] : ["purge"],
  };
}

/** What one run of the erasure's retry did. */
export interface ErasureRunResult {
  /** Erasures not finished whose retry was due (at most the run's limit). */
  readonly due: number;
  /** …of which now purged and their mentions erased. */
  readonly purged: number;
  /** Erasures that could not finish; they are tried again at a later tick (backoff ≤ 1 hour). */
  readonly failed: number;
  /** Erasures that have failed PURGE_ALERT_ATTEMPTS times or more (alerted). */
  readonly stuck: number;
  /** The run was told to stop (its signal) before every due erasure was handled. */
  readonly stopped: boolean;
}

/**
 * Resume every erasure of the current tenant an eraseAccount call could not finish (TASK-231,
 * ADR-060 E2: the job is a retry, not a stage): its purge not done and due (purge_after passed, its
 * retry due), or purged with its mentions in other tenants not yet erased — at most `limit` per
 * run, those tried fewest times first, then oldest. Each goes through eraseAccount again, which
 * resumes where it stopped. A failure is recorded with its steps and tried again after a growing
 * interval (5 minutes, doubling, at most 1 hour: deferPurge), so erasures that always fail never
 * hold the others back (TASK-193, audit B-7). One that has failed PURGE_ALERT_ATTEMPTS times is
 * alerted (gdpr.erasure_stuck). `signal` (the job's): checked between accounts.
 *
 * @scheduled gdpr.retention-purge
 */
export async function resumeErasures(
  agent: string,
  limit = 100,
  signal?: AbortSignal
): Promise<ErasureRunResult> {
  const { rows } = await withTenantTx((tx) =>
    tx.query<{ user_id: string }>(
      `select user_id from user_deletions
        where (purged_at is null and purge_after <= now()
               and (purge_retry_at is null or purge_retry_at <= now()))
           or (close_pending and (purge_retry_at is null or purge_retry_at <= now()))
           or (purged_at is not null and mentions_erased_at is null)
        order by purge_attempts, purge_after, user_id
        limit $1::int`,
      [limit]
    )
  );
  let purged = 0;
  let failed = 0;
  let stopped = false;
  for (const { user_id: userId } of rows) {
    // Told to stop (its job's time is up, or the instance is stopping): between accounts, never
    // inside one — the rest stay due and the next part takes them.
    if (signal?.aborted) {
      stopped = true;
      break;
    }
    const r = await eraseAccount(userId, agent, {
      system: true,
      trigger: "retry",
      signal,
    });
    if (r.purged && r.mentionsErased) purged++;
    else failed++;
  }
  const { rows: stuck } = await withTenantTx((tx) =>
    tx.query<{ n: number }>(
      // One alert per cause (round 1): an erasure held only by a store outside the database is
      // that store's alert (retryExternalErasures), not this one.
      "select count(*)::int as n from user_deletions where purged_at is null and purge_attempts >= $1::int and coalesce(last_purge_error, '') <> 'external'",
      [PURGE_ALERT_ATTEMPTS]
    )
  );
  const stuckCount = stuck[0]?.n ?? 0;
  if (stuckCount > 0) {
    raiseAlert({
      name: "gdpr.erasure_stuck",
      message: `${stuckCount} erasure(s) have failed ${PURGE_ALERT_ATTEMPTS} or more times; each is retried at most an hour apart. user_deletions.last_purge_error names the steps that failed (docs/runbooks/jobs.md).`,
      count: stuckCount,
    });
  }
  return { due: rows.length, purged, failed, stuck: stuckCount, stopped };
}

/** The names of the steps that failed (`module: message` → `module`), never their messages. */
function failingSteps(errors: readonly string[]): string {
  return errors
    .map((e) => e.split(":")[0]?.trim() || "unknown")
    .join(", ")
    .slice(0, 500);
}

/**
 * Record a failed purge and when it is tried again: 5 minutes (one tick), doubling, at most an hour
 * (TASK-231 E5: it was 1 hour doubling to 7 days, past any deadline).
 */
async function deferPurge(userId: string, steps: string): Promise<void> {
  const writeError = await failure("a deferred purge's record", () =>
    withTenantTx((tx) =>
      tx.query(
        `update user_deletions
            set purge_attempts = purge_attempts + 1,
                purge_retry_at = now() + least(interval '1 hour', interval '5 minutes' * power(2, least(purge_attempts, 8))),
                last_purge_error = $2
          where user_id = $1::uuid and purged_at is null`,
        [userId, steps]
      )
    )
  );
  if (writeError) {
    logger.error("A failed purge's retry could not be recorded; it is due again", {
      userId,
      error: writeError,
      route: "platform/auth/gdpr-deletion",
    });
  }
}

/** The most a request's call spends on the pass over other tenants; the job finishes the rest. */
const MENTIONS_BUDGET_MS = 20_000;

/**
 * Erase the account's mentions in other tenants' audit records and its attribution across the
 * deployment (TASK-193 A-3; TASK-231 E2, E3), on the owner connection (purpose "erasure"): an
 * operator's act about the account is recorded in the operator's own tenant, and a staff member's
 * id stands on records of every tenant and of the deployment (a setting's history, a role grant, a
 * tenant's lifecycle), which the account's own tenant's erasure never reached. Run in
 * eraseAccount's own call, after the purge — never a later stage — and again by the job for one cut
 * off. Then mentions_erased_at is set. True when done.
 *
 * Cost (review round 1, item 6): no index serves a match inside details, so it reads the whole
 * audit_log, every tenant's, in page ranges of CROSS_TENANT_ERASURE_PAGES, each its own
 * transaction. A request gives it at most MENTIONS_BUDGET_MS; past that, or told to stop, it stops
 * between ranges and the job runs it again from the start (idempotent).
 */
async function eraseMentionsOf(userId: string, signal?: AbortSignal): Promise<boolean> {
  const id = userId.toLowerCase();
  const until = Date.now() + MENTIONS_BUDGET_MS;
  const stop = () => signal?.aborted === true || (!signal && Date.now() > until);
  let aborted = false;
  const error = await failure("mentions in other tenants", async () => {
    // The attribution across the deployment first (one transaction: the columns are few and indexed
    // by nothing larger than their tables).
    await withOwnerTx("erasure", async (tx) => {
      for (const text of DEPLOYMENT_ERASURE) await tx.query(text, [id]);
    });
    const { rows: size } = await withOwnerTx("erasure", (tx) =>
      tx.query<{ pages: number }>(
        "select (pg_relation_size('public.audit_log') / current_setting('block_size')::int)::int as pages"
      )
    );
    const pages = size[0]?.pages ?? 0;
    for (let from = 0; from <= pages; from += CROSS_TENANT_ERASURE_PAGES) {
      if (stop()) {
        aborted = true;
        return;
      }
      const range = [id, `(${from},0)`, `(${from + CROSS_TENANT_ERASURE_PAGES},0)`];
      await withOwnerTx("erasure", async (tx) => {
        for (const text of CROSS_TENANT_ERASURE) await tx.query(text, range);
      });
    }
    await withTenantTx((tx) =>
      tx.query(
        "update user_deletions set mentions_erased_at = coalesce(mentions_erased_at, now()) where user_id = $1::uuid",
        [userId]
      )
    );
  });
  if (aborted) return false;
  if (error) {
    logger.error("An erased account's mentions in other tenants could not be erased", {
      userId,
      error,
      route: "platform/auth/gdpr-deletion",
    });
    return false;
  }
  return true;
}

/**
 * How many rows of the deployment's attribution name the account (ADR-060 E3): what eraseMentionsOf
 * would rewrite there — a dry run's count, on the owner connection (the register's own count
 * statements; nothing is written).
 */
export async function countDeploymentAttribution(userId: string): Promise<number> {
  return withOwnerTx("erasure", async (tx) => {
    let n = 0;
    for (const entry of USER_DATA_TABLES) {
      if (!entry.deployment) continue;
      const { rows } = await tx.query<{ n: number }>(entry.count, [userId.toLowerCase()]);
      n += Number(rows[0]?.n ?? 0);
    }
    return n;
  });
}

/** What one settling pass did. */
export interface SettleRunResult {
  readonly due: number;
  readonly settled: number;
  readonly failed: number;
  readonly stopped: boolean;
}

/**
 * The settling pass (TASK-231, ADR-060 E2): a request already running when an erasure began
 * (sessions are ended first; a request runs at most LONGEST_REQUEST_SECONDS) could still write a
 * row under the erased id to a table without a foreign key. So an erasure is recorded complete
 * (user_deletions.settled_at) only after the register has run once more — the app's modules, every
 * table of the register, the mentions and attribution across tenants — at least
 * SETTLE_AFTER_SECONDS after its purge. Every statement is idempotent; one that fails is tried
 * again at the next tick (and the deadline alerts it). At most `limit` per run, oldest purge first;
 * `signal` checked between accounts. `at`: the time it reads as now (a test's injected clock).
 *
 * @scheduled gdpr.retention-purge
 */
export async function settleErasures(
  agent: string,
  limit = 100,
  signal?: AbortSignal,
  at: Date = new Date()
): Promise<SettleRunResult> {
  const { rows } = await withTenantTx((tx) =>
    tx.query<{ user_id: string }>(
      `select user_id from user_deletions
        where settled_at is null and purged_at is not null and mentions_erased_at is not null
          and purged_at <= $2::timestamptz - make_interval(secs => $3::int)
        order by purged_at, user_id
        limit $1::int`,
      [limit, at.toISOString(), SETTLE_AFTER_SECONDS]
    )
  );
  let settled = 0;
  let failed = 0;
  let stopped = false;
  for (const { user_id: userId } of rows) {
    if (signal?.aborted) {
      stopped = true;
      break;
    }
    let ok = false;
    try {
      const result = await audited(
        {
          action: "gdpr_purge_executed",
          agent,
          targetId: userId,
          details: { phase: "settle", trigger: "settle" },
        },
        async () => {
          const r = await hardPurgeUser(userId);
          const mentions = r.success ? await eraseMentionsOf(userId, signal) : false;
          return r.success && mentions
            ? { success: true as const }
            : {
                success: false as const,
                error: r.success ? "mentions" : r.errors.join("; "),
              };
        },
        { external: true }
      );
      ok = result.success;
    } catch (err) {
      if (!(err instanceof AuditWriteError)) throw err;
    }
    if (ok) {
      const writeError = await failure("an erasure's settling record", () =>
        withTenantTx((tx) =>
          tx.query(
            "update user_deletions set settled_at = now() where user_id = $1::uuid and settled_at is null",
            [userId]
          )
        )
      );
      if (writeError) ok = false;
    }
    if (ok) settled++;
    else failed++;
  }
  return { due: rows.length, settled, failed, stopped };
}

/** One overdue erasure's failing step, as checkErasureDeadlines names it. */
export type ErasureStepName = "close" | "purge" | "external" | "mentions" | "settle";

/** What the deadline check found in the current tenant. */
export interface DeadlineCheckResult {
  /** Erasures not complete ERASURE_DEADLINE_HOURS after they were asked for. */
  readonly overdue: number;
  /** …of which ERASURE_ESCALATION_HOURS or more. */
  readonly escalated: number;
  /** How many are held at each step. */
  readonly byStep: Readonly<Partial<Record<ErasureStepName, number>>>;
}

/**
 * The step an incomplete erasure is held at, in SQL over user_deletions `d`: its close (a close
 * that
 * failed: review L-4), its purge (an external store when that is all the purge waits for), its
 * mentions, or its settling pass.
 */
export const ERASURE_STEP_SQL = `case when d.close_pending then 'close'
            when d.purged_at is null and coalesce(d.last_purge_error, '') = 'external' then 'external'
            when d.purged_at is null then 'purge'
            when d.mentions_erased_at is null then 'mentions'
            else 'settle' end`;

/** The deadline check's count, per step and escalation ($1 now, $2 and $3 the hours). */
const DEADLINE_SQL = `select ${ERASURE_STEP_SQL} as step,
              d.requested_at <= $1::timestamptz - make_interval(hours => $3::int) as escalated,
              count(*)::int as n
         from user_deletions d
        where d.settled_at is null
          and d.requested_at <= $1::timestamptz - make_interval(hours => $2::int)
        group by 1, 2`;

/**
 * The watched deadline (TASK-231, ADR-060 E5), on every tick: every erasure of the current tenant
 * not complete — settled_at not set, which needs its purge (and with it every store outside the
 * database closed or attested), its mentions erased and its settling pass — ERASURE_DEADLINE_HOURS
 * after it was asked for (requested_at; a row written before 078 has none and is never counted:
 * review N-6) raises gdpr.erasure_overdue, and ERASURE_ESCALATION_HOURS after,
 * gdpr.erasure_overdue_escalated, each naming the steps they are held at. Completion clears both
 * (the erasure is no longer counted). `at`: the time it reads as now (a test's injected clock;
 * never slept).
 *
 * @scheduled gdpr.retention-purge
 */
export async function checkErasureDeadlines(
  at: Date = new Date()
): Promise<DeadlineCheckResult> {
  const { rows } = await withTenantTx((tx) =>
    tx.query<{ step: ErasureStepName; escalated: boolean; n: number }>(DEADLINE_SQL, [
      at.toISOString(),
      ERASURE_DEADLINE_HOURS,
      ERASURE_ESCALATION_HOURS,
    ])
  );
  const byStep: Partial<Record<ErasureStepName, number>> = {};
  let overdue = 0;
  let escalated = 0;
  for (const r of rows) {
    byStep[r.step] = (byStep[r.step] ?? 0) + r.n;
    overdue += r.n;
    if (r.escalated) escalated += r.n;
  }
  const steps = Object.entries(byStep)
    .map(([step, n]) => `${step} ${n}`)
    .join(", ");
  if (overdue > 0) {
    raiseAlert({
      name: ERASURE_DEADLINE_ALERTS.overdue,
      message: `${overdue} erasure(s) are not complete ${ERASURE_DEADLINE_HOURS} hours after they were asked for, held at: ${steps}. The operators' Erasures view names each; docs/runbooks/jobs.md §6 says what to do for each step.`,
      count: overdue,
      tags: { steps: Object.keys(byStep).join(",") },
    });
  }
  if (escalated > 0) {
    raiseAlert({
      name: ERASURE_DEADLINE_ALERTS.escalated,
      message: `${escalated} erasure(s) are still not complete ${ERASURE_ESCALATION_HOURS} hours after they were asked for. Act now: docs/runbooks/jobs.md §6, "An erasure overdue".`,
      count: escalated,
      tags: { steps: Object.keys(byStep).join(",") },
    });
  }
  return { overdue, escalated, byStep };
}
