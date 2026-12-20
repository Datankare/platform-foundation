/**
 * platform/admin/erasure-approvers.ts — the two-approver floor: never fewer than two people who can
 * approve an erasure, whatever changes the roles (TASK-232; reviews R2-B L-8, R3-B M-1, L-1, L-2,
 * R3-A L-1–L-4; the owner's decision of 2026-11-21, ADR-057 "The two-approver floor")
 *
 * An erasure is dual-controlled under the strict rule already decided (2026-11-07; migration 061,
 * approval-decision.ts): two different people, each an eligible approver — holding
 * admin_purge_user_data and the admin area, in good standing — the requester and an approver who
 * is not the requester; nobody approves the erasure of their own account. So erasures can be
 * carried out only while two such people exist: with one left, every later erasure — a single
 * sign-on member's GDPR request among them — could never be approved.
 *
 * The rule (one platform rule): no change may take a tenant from two or more lasting approvers to
 * fewer than two, or lower a tenant that already has fewer. Counted as the approval counts
 * (platform/admin/eligible-approvers.ts STAFF_SQL): a tenant's own staff in good standing, and —
 * in a shared deployment — every other tenant's operators (platform_operate) who hold the
 * approval's permissions, since they may decide its holds. The tenants weighed are every active
 * tenant — one with no staff of its own too, whose erasures rely on the operators alone (review
 * R4-B L-1) — and, in a single-tenant deployment, the tenant. ONE reading counts them, before and
 * after a change alike (countedState; review R4-A M-2): staff of active tenants only.
 *
 * ONE guard, keepApproverFloor(tx, change, write), used by every path that can remove an eligible
 * approver (the list, with file and line, is in TASK-232): an account's own deletion and an admin
 * erasure (softDeleteUser), a role change (assignUserRole), a role's permissions removed or a role
 * deleted, an entitlement group turned off, an entitlement revoked, a suspension, restriction or
 * ban (moderation; a ban carried to a new address; an overturn that restores a restriction still
 * in force), an entitlement granted with an earlier or past expiry, a tenant suspended or
 * deleted. It:
 *
 *   1. reads who approves now; when the change touches no approver (`affected` holds none, or no
 *      approver exists at all for a catalog change), runs `write` and nothing else — a member's
 *      change never takes the lock. For accounts of the request's own tenant this reads that
 *      tenant only (a member of it is no other tenant's approver: review R4-A Nit-6). An account
 *      that leaves is read once more with its row locked (a savepoint): promoted meanwhile, it
 *      lets its row go and takes the floor's lock after all (review R4-A L-1);
 *   2. otherwise takes the floor's advisory lock, held until the transaction commits — per tenant
 *      in a single-tenant deployment, ONE deployment-wide lock in a shared one (other tenants
 *      count this tenant's operators) — its key lower-cased, refused with no tenant to name;
 *   3. reads again under the lock (nothing read before it is reused), every account it counts
 *      settled first — their rows held for share, so a member's deletion already under way (one a
 *      catalog change may just have made an approver) finishes before anyone is counted (R6); for a
 *      change that removes accounts ("leaves") decides before the write; for a change of roles,
 *      permissions or entitlements ("changes") runs the write and reads again in the same
 *      transaction, which sees its own write. Other tenants' approvers, which a tenant transaction
 *      cannot see, are counted on the same transaction by 077's erasure_floor_counts — counts only,
 *      one connection, for the holder of the same lock (ADR-053 A13); a catalog change (any
 *      account) is decided on an owner transaction, which sees every tenant and its own write;
 *   4. refuses with ApproverFloorRefused (the caller's transaction then rolls back: nothing
 *      changed).
 *
 * ONE lock order (review R4-A L-3, R4-B L-2): the floor's lock first, then rows. A path that locks
 * a user row before it decides (a role change, an operator's "make admin") runs inside
 * withFloorOrder, which takes the floor's lock first when the account approves; should it come to
 * approve meanwhile, the rows are let go (a savepoint) and the floor's lock taken before them.
 *
 * Approvers are counted by what cannot lapse on its own: a role, an inherited role, an entitlement
 * without an end date. One whose approval rests on an entitlement that expires still approves
 * while it lasts, but is never what keeps a tenant at two — so an expiry, which writes nothing,
 * cannot take a tenant below the floor (R6). A catalog change always takes the floor's lock.
 *
 * By design: a change made in the SQL Editor bypasses the application; a tenant that never had
 * two approvers is not given them (readiness reports it: dual-control-readiness.ts).
 *
 * @module platform/admin
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Tx } from "@/platform/data";
import { sameId } from "@/platform/auth/same-id";
import { peekTenant } from "@/platform/tenancy/context";
import { getTenancySettings } from "@/platform/providers/environment-contract";
import { ADMIN_ACCESS, staffIn, type StaffAccount } from "./eligible-approvers";
import { recogniseAcrossCopies } from "@/platform/kernel/identity";
import { getSingleton } from "@/platform/kernel/singleton";

// 077's readiness and the refusal every staff read gives while it names anything: the staff read's
// own (eligible-approvers.ts), re-exported for the floor's callers.
export {
  FLOOR_MISSING_SQL,
  FloorReadingsMissing,
  floorReadingsMissing,
  resetFloorReadingsAlert,
} from "./eligible-approvers";

/**
 * What an erasure's approver holds (the command bar's purge_user_data: its permission and the admin
 * area).
 */
export const ERASURE_APPROVER_PERMISSIONS: readonly string[] = [
  "admin_purge_user_data",
  ADMIN_ACCESS,
];

/** Dual control: the requester and a different approver. */
export const APPROVER_FLOOR = 2;

/** The reason an erasure refused at the floor carries (gdpr-deletion's refusedErasure). */
export const LAST_ERASURE_APPROVERS = "last erasure approvers";

/** Whether the count of a refused tenant includes other tenants' operators. */
export type FloorCounted = "tenant" | "with_operators";

/** Whether the refused tenant is the request's own workspace or another (an operator leaving). */
export type FloorWorkspace = "own" | "another";

/** A change the floor refused: nothing was changed (the transaction rolls back). */
export class ApproverFloorRefused extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.admin.ApproverFloorRefused.v1");
  }

  constructor(
    /** The tenant that would fall below the floor. */
    readonly tenantId: string,
    /** How many eligible approvers it would keep. */
    readonly left: number,
    readonly counted: FloorCounted,
    /** The request's own workspace, or another one (review R4-A Nit-3, R4-B N-5). */
    readonly workspace: FloorWorkspace = "own"
  ) {
    super(`approver floor: tenant ${tenantId} would keep ${left} eligible approver(s)`);
    this.name = "ApproverFloorRefused";
  }
}

/**
 * What a transaction reads of users: its tenant (row-level security) or every tenant (an owner
 * transaction).
 */
export type FloorScope = "tenant" | "deployment";

export interface FloorChange {
  /**
   * The accounts the change can take away (ids or subjects); "all" for a change of the catalog
   * (a role's permissions, a role, an entitlement group) that can touch any account; or every
   * account of one tenant (`{ tenant }`: a tenant suspended or deleted).
   */
  readonly affected: readonly string[] | "all" | { readonly tenant: string };
  /**
   * "leaves": the accounts stop counting (deleted, suspended, restricted, banned) — decided before
   * the write. "changes": what they hold changes — decided after the write, on a read that sees it.
   */
  readonly how: "leaves" | "changes";
  /** What `tx` reads (default "tenant"). */
  readonly scope?: FloorScope;
  /** Tenants not weighed (a tenant being deleted). */
  readonly ignoreTenants?: readonly string[];
}

/** One eligible approver, as the floor counts it. */
export interface FloorApprover {
  readonly userId: string;
  readonly sub: string;
  readonly tenantId: string;
  /** Holds platform_operate too: counted by every other tenant of a shared deployment. */
  readonly operator: boolean;
}

/** The approvers read, and every tenant weighed. */
export interface FloorState {
  readonly approvers: readonly FloorApprover[];
  readonly tenants: readonly string[];
}

/**
 * Whether the floor counts `s`, and as an operator: decided once, by migration 077's
 * `erasure_floor_lasting()`, which the staff read returns (StaffAccount.floor) — a lasting
 * approver holds the approval's permissions with no end date (a role, an inherited role, an
 * entitlement without an expiry); one whose approval rests on an entitlement that expires still
 * approves while it lasts but is never counted, so an expiry, which writes nothing, cannot take a
 * tenant below the floor (R6). Nothing here decides it again (review R8-A M-2). A reading without
 * the flags is refused, never guessed (fail closed; review R6-A Nit-1).
 */
function counted(s: StaffAccount): {
  readonly approver: boolean;
  readonly operator: boolean;
} {
  if (
    !s.floor ||
    typeof s.floor.approver !== "boolean" ||
    typeof s.floor.operator !== "boolean"
  ) {
    throw new Error(
      "approver floor: a staff reading without the floor's flags (erasure_floor_lasting)"
    );
  }
  return s.floor;
}

/**
 * The approvers among `staff`, and the tenants weighed: `tenants` (every active tenant, those with
 * no staff of their own included — review R4-B L-1) and every tenant that has staff.
 */
export function floorState(
  staff: readonly StaffAccount[],
  tenants: readonly string[] = []
): FloorState {
  return {
    tenants: [
      ...new Set([
        ...tenants.map((t) => t.toLowerCase()),
        ...staff.map((s) => s.tenantId.toLowerCase()),
      ]),
    ].sort(),
    approvers: staff
      .filter((s) => counted(s).approver)
      .map((s) => ({
        userId: s.userId,
        sub: s.sub,
        tenantId: s.tenantId.toLowerCase(),
        // An operator by what it holds with no end date too (review R6-A M-3), as 077 says.
        operator: counted(s).operator,
      })),
  };
}

/** `tenant`'s count: its own approvers, and (shared) the other tenants' operators. */
export function approversOf(
  approvers: readonly FloorApprover[],
  tenant: string,
  shared: boolean
): { readonly count: number; readonly operators: number } {
  const own = approvers.filter((a) => sameId(a.tenantId, tenant)).length;
  const operators = shared
    ? approvers.filter((a) => a.operator && !sameId(a.tenantId, tenant)).length
    : 0;
  return { count: own + operators, operators };
}

/**
 * The first tenant the change takes below the floor (fewer than two, and fewer than before), or
 * null. `prefer`: the tenant reported first when several are (the request's own).
 */
export function floorBreach(
  before: FloorState,
  after: readonly FloorApprover[],
  shared: boolean,
  options: { readonly prefer?: string; readonly ignore?: readonly string[] } = {}
): ApproverFloorRefused | null {
  const ignore = (options.ignore ?? []).map((t) => t.toLowerCase());
  const tenants = before.tenants.filter((t) => !ignore.includes(t));
  const prefer = options.prefer?.toLowerCase();
  // Reported first: the request's own tenant, then a tenant with approvers of its own, then one
  // that relies on other tenants' operators alone — each group in id order.
  const own = (t: string) => before.approvers.some((x) => sameId(x.tenantId, t));
  const rank = (t: string) => (t === prefer ? 0 : own(t) ? 1 : 2);
  tenants.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  for (const t of tenants) {
    const was = approversOf(before.approvers, t, shared).count;
    const now = approversOf(after, t, shared);
    if (now.count < APPROVER_FLOOR && now.count < was) {
      return new ApproverFloorRefused(
        t,
        now.count,
        now.operators > 0 ? "with_operators" : "tenant",
        prefer && t !== prefer ? "another" : "own"
      );
    }
  }
  return null;
}

/** Whether `approver` is one of `ids` (an id in any spelling, or its subject). */
const named = (approver: FloorApprover, ids: readonly string[]) =>
  ids.some(
    (x) =>
      x.length > 0 &&
      (sameId(x, approver.userId) || (approver.sub !== "" && sameId(x, approver.sub)))
  );

/** The approvers left once `leaving` (ids or subjects) is gone. */
export function without(
  approvers: readonly FloorApprover[],
  leaving: readonly string[]
): FloorApprover[] {
  return approvers.filter((a) => !named(a, leaving));
}

/** Whether the deployment is shared (the request's tenancy, else the deployment's setting). */
export function deploymentShared(): boolean {
  return (peekTenant()?.mode ?? getTenancySettings().mode) === "shared";
}

/**
 * The floor's advisory lock key: one per deployment when shared, else the tenant's, lower-cased.
 * No tenant to name: refused (never one key for everyone by accident; review R3-B N-2).
 */
export function floorLockKey(shared: boolean): string {
  if (shared) return "erasure_approvers:deployment";
  const tenant = peekTenant()?.tenantId ?? getTenancySettings().tenantId;
  if (!tenant) throw new Error("approver floor: no tenant to lock");
  return `erasure_approvers:${tenant.toLowerCase()}`;
}

/** The tenants whose staff can act (active), read on an owner transaction. */
const ACTIVE_TENANTS_SQL = "select id::text as id from tenants where status = 'active'";

/**
 * The active tenants and their staff, on an owner transaction (a suspended or deleted tenant's
 * staff cannot act).
 */
async function acting(
  tx: Tx
): Promise<{ readonly staff: StaffAccount[]; readonly tenants: string[] }> {
  const staff = await staffIn(tx);
  const { rows } = await tx.query<{ id: string }>(ACTIVE_TENANTS_SQL);
  const tenants = rows.map((r) => r.id.toLowerCase());
  return {
    staff: staff.filter((s) => tenants.some((t) => sameId(t, s.tenantId))),
    tenants,
  };
}

/**
 * THE count (review R4-A M-2, R4-B M-2): who approves, and the tenants weighed, as `tx` sees them
 * — used before a change and after it alike, on every path. Staff of active tenants only.
 * "deployment": `tx` is an owner transaction and sees every tenant. "tenant": `tx` sees its own
 * tenant (it sees its own writes there); shared, the other tenants are read on `tx` itself,
 * through 077's `erasure_floor_counts()` — never a second pooled connection while this one, and the
 * floor's lock, is held (reviews R4-A M-1, R6-A M-2, R6-B L-2) — and only as counts: how many
 * lasting approvers each other tenant has, and how many of them are lasting operators (no account,
 * no permission crosses tenants: review R7-A M-1). The function answers only a transaction that
 * holds the floor's deployment lock.
 */
export async function countedState(
  tx: Tx,
  scope: FloorScope,
  shared: boolean
): Promise<FloorState> {
  if (scope === "deployment") {
    const all = await acting(tx);
    return floorState(all.staff, all.tenants);
  }
  const own = await staffIn(tx);
  const tenant = peekTenant()?.tenantId ?? getTenancySettings().tenantId;
  const mine = floorState(own, tenant ? [tenant] : []);
  if (!shared) return mine;
  const others = await otherTenants(tx);
  return {
    tenants: [...new Set([...mine.tenants, ...others.map((o) => o.tenantId)])].sort(),
    approvers: [...mine.approvers, ...others.flatMap(standIns)],
  };
}

/** Another tenant as 077's `erasure_floor_counts()` answers it: counts only. */
interface OtherTenant {
  readonly tenantId: string;
  /** Its lasting approvers. */
  readonly approvers: number;
  /** How many of them are lasting operators (counted by every other tenant too). */
  readonly operators: number;
}

/**
 * Another tenant's approvers as the count needs them: one stand-in per approver, never an
 * account (no id crosses tenants; the stand-ins' ids name no account, so no change or `without`
 * ever matches one). Its operators are counted by every other tenant (approversOf).
 */
function standIns(t: OtherTenant): FloorApprover[] {
  return Array.from({ length: t.approvers }, (_, i) => ({
    userId: `floor:${t.tenantId}:${i}`,
    sub: "",
    tenantId: t.tenantId,
    operator: i < t.operators,
  }));
}

/** 077's readings across tenants (app_tenant and their owner only), on the caller's transaction. */
export const FLOOR_COUNTS_SQL = `/* approver-floor across tenants */
  select tenant_id, approvers, operators from public.erasure_floor_counts()`;
export const FLOOR_SETTLE_SQL = `/* approver-floor across tenants */
  select public.erasure_floor_settle() as held`;
/**
 * The other active tenants, as counts, on `tx` itself. 077's functions were checked before the
 * first staff read of this decision (readStaff: requireFloorReadings — every path, every mode;
 * reviews R7-A L-2, R8-B M-1), so a changed one is never read.
 */
async function otherTenants(tx: Tx): Promise<OtherTenant[]> {
  const { rows } = await tx.query<{
    tenant_id: string;
    approvers: number;
    operators: number;
  }>(FLOOR_COUNTS_SQL);
  return rows.map((r) => ({
    tenantId: String(r.tenant_id).toLowerCase(),
    approvers: Number(r.approvers) || 0,
    operators: Number(r.operators) || 0,
  }));
}

/** The approvers' rows, held for share: a change of them under way (a deletion) finishes first. */
const SHARE_ACCOUNTS_SQL = `/* approver-floor */
  select id from users where id = any($1::uuid[]) for share`;

/**
 * countedState once every account it counts is settled (TASK-232, R6): their rows are taken for
 * share — after the floor's lock, so in the one order — which waits for a change of one already
 * under way without the floor's lock (a member's own deletion, which a catalog change may just
 * have made an approver), then everything is read again. A count never includes an account whose
 * leaving is in flight; and that account, if it approves, waits for the floor's lock in turn.
 */
async function settledState(
  tx: Tx,
  scope: FloorScope,
  shared: boolean
): Promise<FloorState> {
  // The accounts this transaction can see — its tenant's, or every tenant's on an owner
  // transaction — read once, their counted rows settled; then counted once (review R8-A M-1:
  // settle, then count — never count, settle, count).
  const visible = scope === "deployment" ? (await acting(tx)).staff : await staffIn(tx);
  const own = floorState(visible).approvers.map((a) => a.userId);
  if (own.length > 0) await tx.query(SHARE_ACCOUNTS_SQL, [own]);
  // Of the other tenants, only their lasting operators count here (they count for this tenant):
  // 077's erasure_floor_settle() holds those rows for share, on this same connection — never any
  // other account, never one named by the caller (review R7-A M-2, L-3).
  if (shared && scope === "tenant") await tx.query(FLOOR_SETTLE_SQL);
  return countedState(tx, scope, shared);
}

/**
 * The floor's lock, taken FIRST by a catalog change — before any role, entitlement group or
 * permission row is locked (review R6-A M-1): a demotion or a grant holds the floor's lock and then
 * takes its foreign key's share of the role or group row, so a catalog change that locked that row
 * first and waited for the floor deadlocked. One order everywhere: the floor's lock, catalog rows,
 * account rows. keepApproverFloor takes it again later, which the same transaction already holds.
 */
export async function takeFloorLock(tx: Tx): Promise<void> {
  await lockFloor(tx, deploymentShared());
}

/** The floor's lock, held until the transaction ends. */
async function lockFloor(tx: Tx, shared: boolean): Promise<void> {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    floorLockKey(shared),
  ]);
}

/** Whether this transaction already holds the floor's lock (its own backend, the exact key). */
export const HOLDS_FLOOR_LOCK_SQL = `select exists (
  select 1 from pg_locks l cross join (select hashtextextended($1, 0) as h) k
   where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
     and l.classid = ((k.h >> 32) & 4294967295)::oid
     and l.objid = (k.h & 4294967295)::oid and l.objsubid = 1) as held`;

async function holdsFloorLock(tx: Tx, shared: boolean): Promise<boolean> {
  const { rows } = await tx.query<{ held: boolean }>(HOLDS_FLOOR_LOCK_SQL, [
    floorLockKey(shared),
  ]);
  return rows[0]?.held === true;
}

/** Accounts locked by id or subject (a leaving account read again with its row held). */
const LOCK_ACCOUNTS_SQL = `/* approver-floor */
  select id from users
   where lower(id::text) = any($1::text[]) or lower(cognito_sub) = any($1::text[])
   for update`;

/**
 * Inside withFloorOrder: user rows may already be locked, so the floor's lock must not come after
 * them. One store per process (ADR-032's registry, TASK-240 R2): with one per module copy, a
 * keepApproverFloor reached from another copy than the withFloorOrder around it read no store, and
 * took the floor's lock after the row locks — the order withFloorOrder exists to prevent.
 */
const ORDERED_KEY = "platform.admin.erasure-approvers.floor-order";
const ordered = (): AsyncLocalStorage<true> =>
  getSingleton<AsyncLocalStorage<true>>(ORDERED_KEY, () => new AsyncLocalStorage<true>());

/**
 * A decision that needed the floor's lock after rows were locked: withFloorOrder retries it in
 * order.
 *
 * @internal exported for __tests__/kernel-identity.test.ts only (TASK-240): not an API; thrown and
 * caught inside this module.
 */
export class FloorLockOrder extends Error {
  static {
    recogniseAcrossCopies(this, "datankare.platform.admin.FloorLockOrder.v1");
  }

  constructor() {
    super("approver floor: the floor's lock comes before row locks");
    this.name = "FloorLockOrder";
  }
}

/**
 * Run `fn` — which locks the rows of `ids` and then calls keepApproverFloor — in the one lock
 * order: the floor's lock first when any of `ids` approves now; should one come to approve before
 * `fn` decides, its rows are let go (a savepoint) and `fn` runs again with the floor's lock taken
 * first (reviews R4-A L-3, R4-B L-2). Nested: the outer call keeps the order.
 */
export async function withFloorOrder<T>(
  tx: Tx,
  ids: readonly string[],
  scope: FloorScope,
  fn: () => Promise<T>
): Promise<T> {
  if (ordered().getStore()) return fn();
  const shared = deploymentShared();
  const now =
    scope === "tenant"
      ? floorState(await staffIn(tx))
      : await countedState(tx, scope, shared);
  if (now.approvers.some((a) => named(a, ids))) await lockFloor(tx, shared);
  await tx.query("savepoint approver_floor_order");
  try {
    const result = await ordered().run(true, fn);
    await tx.query("release savepoint approver_floor_order");
    return result;
  } catch (err) {
    if (!(err instanceof FloorLockOrder)) throw err;
    await tx.query("rollback to savepoint approver_floor_order");
    await lockFloor(tx, shared);
    const result = await ordered().run(true, fn);
    await tx.query("release savepoint approver_floor_order");
    return result;
  }
}

/**
 * The advisory reading, with no lock and no write: would removing `leaving` take a tenant below
 * the floor? For a refusal said before anything is asked (the self-deletion route, an erasure
 * request); the decision itself is keepApproverFloor's, in the transaction that makes the change.
 * Throws when it cannot read (the caller fails closed).
 */
export async function previewApproverFloor(
  tx: Tx,
  leaving: readonly string[]
): Promise<ApproverFloorRefused | null> {
  const shared = deploymentShared();
  // The accounts leaving are this tenant's: its own staff say whether any approves.
  if (!floorState(await staffIn(tx)).approvers.some((a) => named(a, leaving)))
    return null;
  // 077's readings of other tenants answer only the floor's lock holder (review R7-A M-1): the
  // preview takes it too, in its own short transaction, and writes nothing.
  if (shared) await lockFloor(tx, shared);
  const before = await countedState(tx, "tenant", shared);
  return floorBreach(before, without(before.approvers, leaving), shared, {
    prefer: peekTenant()?.tenantId,
  });
}

/**
 * THE guard: run `write` in `tx` only if the change keeps every tenant at the floor (see the
 * module comment). Throws ApproverFloorRefused when it does not; the caller's transaction then
 * rolls back and the caller answers its coded refusal.
 */
export async function keepApproverFloor<T>(
  tx: Tx,
  change: FloorChange,
  write: () => Promise<T>
): Promise<T> {
  const scope = change.scope ?? "tenant";
  const shared = deploymentShared();
  const affected = change.affected;
  const leavingIn = (state: FloorState): string[] =>
    affected === "all"
      ? state.approvers.map((a) => a.userId)
      : "tenant" in affected
        ? state.approvers
            .filter((a) => sameId(a.tenantId, affected.tenant))
            .map((a) => a.userId)
        : state.approvers.filter((a) => named(a, affected)).map((a) => a.userId);
  const touches = (state: FloorState) => leavingIn(state).length > 0;
  const ids = Array.isArray(affected) ? (affected as readonly string[]) : null;
  if (affected === "all" && scope !== "deployment") {
    // Other tenants' holdings follow the catalog too: decided on the owner connection.
    throw new Error(
      'approver floor: a catalog change is decided with scope "deployment"'
    );
  }
  // Accounts of the request's own tenant: its own staff tell whether any approves (R4-A Nit-6).
  const readFirst = () =>
    ids && scope === "tenant"
      ? staffIn(tx).then((staff) => floorState(staff))
      : countedState(tx, scope, shared);

  // 1. A change that touches no approver never takes the lock (a member's deletion, say). A catalog
  //    change always does: it can make anyone an approver, or none (R6).
  const first = await readFirst();
  if (affected !== "all" && !touches(first)) {
    if (change.how !== "leaves" || !ids || ids.length === 0) return write();
    // Read once more with the leaving rows locked: an account promoted meanwhile (its promotion
    // locks the same row) approves now, and takes the floor's lock after all (review R4-A L-1).
    await tx.query("savepoint approver_floor_leaving");
    await tx.query(LOCK_ACCOUNTS_SQL, [ids.map((x) => x.toLowerCase())]);
    if (!touches(await readFirst())) {
      await tx.query("release savepoint approver_floor_leaving");
      return write();
    }
    // Its rows let go: the floor's lock comes first (one lock order).
    await tx.query("rollback to savepoint approver_floor_leaving");
  }

  // 2. The floor's lock — before any row lock (withFloorOrder retries a path that locked rows) —
  // then 3. everything read again under it, by the one count.
  if (ordered().getStore() && !(await holdsFloorLock(tx, shared)))
    throw new FloorLockOrder();
  await lockFloor(tx, shared);
  const before = await settledState(tx, scope, shared);
  const options = { prefer: peekTenant()?.tenantId, ignore: change.ignoreTenants };

  if (change.how === "leaves") {
    const breach = floorBreach(
      before,
      without(before.approvers, leavingIn(before)),
      shared,
      options
    );
    if (breach) throw breach;
    return write();
  }

  // The write is undone on a refusal even if the caller catches it (a savepoint).
  await tx.query("savepoint approver_floor");
  const result = await write();
  // The same count after the write as before it (review R4-A M-2, R4-B M-2).
  const after = await settledState(tx, scope, shared);
  const breach = floorBreach(before, after.approvers, shared, options);
  if (breach) {
    await tx.query("rollback to savepoint approver_floor");
    throw breach;
  }
  await tx.query("release savepoint approver_floor");
  return result;
}

/** Whether `e` is the floor's refusal. */
export const isFloorRefusal = (e: unknown): e is ApproverFloorRefused =>
  e instanceof ApproverFloorRefused;

/** The refusal's params, as the catalogue's messages take them. */
export const floorParams = (e: {
  readonly left: number;
  readonly counted: FloorCounted;
  readonly workspace?: FloorWorkspace;
}) => ({
  left: e.left,
  counted: e.counted,
  workspace: e.workspace ?? "own",
});

/** A refusal's params carried as plain values (a purge step's), read back as the floor's. */
export function asFloor(params: Readonly<Record<string, unknown>>): {
  readonly left: number;
  readonly counted: FloorCounted;
  readonly workspace: FloorWorkspace;
} {
  const left = Number(params.left);
  return {
    left: Number.isInteger(left) && left >= 0 ? left : 0,
    counted: params.counted === "with_operators" ? "with_operators" : "tenant",
    workspace: params.workspace === "another" ? "another" : "own",
  };
}

/**
 * Every weighed tenant the floor counts below two (lasting approvers; active tenants, those with
 * no staff of their own included): what operator readiness reports, by the floor's own count, so
 * the two never disagree (reviews R6-A L-1, R6-B L-3).
 */
export function floorShortfall(
  state: FloorState,
  shared: boolean
): Array<{ readonly tenantId: string; readonly counted: number }> {
  return state.tenants
    .map((t) => ({ tenantId: t, counted: approversOf(state.approvers, t, shared).count }))
    .filter((x) => x.counted < APPROVER_FLOOR);
}
