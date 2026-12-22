/**
 * platform/tenancy/admin.ts — operating tenants (ADR-053 D7)
 *
 * What a platform operator (platform_operate) does to tenants: provision one, map and unmap its
 * addresses, rename, suspend and resume it, delete it (with a second operator's approval),
 * restore it before its data is purged, purge what is due, export a tenant's data, and make a
 * tenant user its first administrator. Each step is recorded in the audit log before it takes
 * effect (no record, no change), in the operator's own tenant, naming the tenant acted on.
 *
 * Every function takes the verified operator — the routes (app/api/operator/*) verify
 * platform_operate; nothing here trusts a caller-supplied identity. All of it runs on the owner
 * connection, the one place row-level security does not apply, so these are the only paths
 * that act across tenants.
 *
 * An operator never suspends or deletes the tenant they are acting from: that would lock the
 * operators out.
 *
 * @module platform/tenancy
 */

import {
  isFloorRefusal,
  keepApproverFloor,
  withFloorOrder,
} from "@/platform/admin/erasure-approvers";
import { endSubjectSessions } from "@/platform/auth/session-revocation";
import { randomUUID } from "node:crypto";
import { audited, AuditWriteError } from "@/platform/auth/audit";
import { DEFAULT_USER_ROLE } from "@/platform/auth/user-provisioning";
import { invalidatePermissions } from "@/platform/auth/permissions-cache";
import { withOwnerSnapshot, withOwnerTx, type Tx } from "@/platform/data";
import { isTenantId } from "@/platform/providers/environment-contract";
import { assignUserRole } from "@/platform/auth/role-assignment";
import {
  approverFloorRefusal,
  type RoleRefusal,
  type VerifiedAdmin,
} from "@/platform/auth/role-governance";
import { peekTenant, runWithTenant } from "./context";
import { TENANT_PURGE_AFTER_DAYS } from "./postgres-directory";
import {
  CachedTenantDirectory,
  TENANT_CONFLICT_REASON,
  isTenantDirectoryConflict,
  getTenantDirectory,
  isTenantSlug,
  normaliseHost,
  validateTenantName,
  type TenantDomainRecord,
  type TenantRecord,
  type TenantStatus,
} from "./directory";
import { sameId } from "@/platform/auth/same-id";
import { storedFreeText } from "@/platform/auth/stored-free-text";
import { tenantExportColumns } from "@/platform/auth/user-data";
import { APP_TENANT_EXPORT } from "./app-tenant-export";
import { OPERATOR_ACCESS, noApproverRefusal } from "@/platform/admin/eligible-approvers";

/** The verified operator acting. */
export interface Operator {
  /** users.id of the operator — recorded as the actor. */
  readonly userId: string;
  /**
   * The verified operator (operator-http operatorOf), for the actions that apply the role rules
   * to them — making a tenant's administrator (TASK-194, audit C-5). An action that needs it
   * refuses without it.
   */
  readonly admin?: VerifiedAdmin;
}

/** A platform process acting on its own schedule (a job), named in the audit record. */
export interface SystemActor {
  /** e.g. "job:tenancy.purge-due". */
  readonly agent: string;
}

export type OperatorFailure =
  | "tenant.not_found"
  | "tenant.exists"
  | "tenant.slug_taken"
  | "tenant.domain_taken"
  | "tenant.invalid"
  | "tenant.state_conflict"
  | "tenant.own_tenant"
  | "tenant.request_not_found"
  | "tenant.self_approval"
  | "tenant.user_not_found"
  /** A role rule refused the change (the result carries the rule's refusal). */
  | "tenant.role_refused"
  /** No operator but the requester could approve it (N-24): `needs` says what one must hold. */
  | "approvals.no_eligible_approver"
  /**
   * The two-approver floor (TASK-232): the tenant's operators leaving would take another tenant
   * below two people who can approve an erasure. Nothing changed. Params `left`, `counted`.
   */
  | "approvals.approver_floor"
  /** Who could approve could not be read: nothing was asked. */
  | "roles.unavailable"
  | "audit.unavailable";

export type OperatorResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: OperatorFailure;
      /**
       * Why, as a token the catalog words (TASK-206, N-102/N-105): tenant.invalid's and
       * tenant.conflict's `reason` param, and the audit record's reason — never English.
       */
      readonly reason: string;
      readonly params?: Readonly<Record<string, string>>;
      /** For tenant.role_refused: the role rule's coded refusal. */
      readonly refusal?: RoleRefusal;
      /** For approvals.no_eligible_approver: the action and what its approver must hold. */
      readonly needs?: {
        readonly action: string;
        readonly permissions: readonly string[];
      };
    };

/**
 * The refusal of an operator's request no other operator could approve (N-24): a tenant's deletion
 * and an erasure's attestation wait for a second operator (platform_operate), across tenants, who
 * is not the requester — with only one, the request would wait and expire. Null when someone could;
 * `roles.unavailable` when it cannot be read (nothing is asked).
 */
export async function secondOperatorRefusal<T>(
  action: string,
  operator: Operator
): Promise<OperatorResult<T> | null> {
  try {
    const refusal = await noApproverRefusal(
      action,
      {
        permissions: [OPERATOR_ACCESS],
        excluded: [operator.userId, operator.admin?.sub],
      },
      "deployment"
    );
    return refusal
      ? {
          ok: false,
          code: "approvals.no_eligible_approver",
          reason: "no_eligible_approver",
          needs: { action, permissions: refusal.params.permissions },
        }
      : null;
  } catch {
    return {
      ok: false,
      code: "roles.unavailable",
      reason: "roles_unavailable",
    };
  }
}

/** The longest piece of an operator's input a refusal repeats back (N-56). */
export const ECHO_MAX = 100;

/**
 * An operator's input as a refusal repeats it (N-56): control characters removed, no address
 * (storedFreeText, before the cut: review N-2) and at most ECHO_MAX characters, then "…" — the
 * message travels in the coded error's `reason` and the
 * audit record, so a megabyte of input is never repeated back or stored twice.
 */
export function echoed(input: unknown): string {
  // Funnelled before it is cut (review N-2): a cut address (`ann@exam`) no longer matches the rule.
  const text = storedFreeText(
    // eslint-disable-next-line no-control-regex
    String(input ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
  );
  return text.length > ECHO_MAX ? `${text.slice(0, ECHO_MAX)}…` : text;
}

const ok = <T>(value: T): OperatorResult<T> => ({ ok: true, value });
const fail = <T>(
  code: OperatorFailure,
  reason: string,
  params?: Readonly<Record<string, string>>
): OperatorResult<T> => ({
  ok: false,
  code,
  reason,
  ...(params ? { params } : {}),
});

/**
 * `write` under the two-approver floor (platform/admin/erasure-approvers.ts, TASK-232) for every
 * account of `tenantId` leaving — a tenant suspended or deleted: its operators no longer act for
 * the other tenants that count them. In an owner transaction (joined by the directory's own);
 * the tenant itself is not weighed. Its value, or the floor's failure (nothing changed).
 */
async function atTheFloor<T>(
  tenantId: string,
  write: () => Promise<T>
): Promise<
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: OperatorResult<never> }
> {
  try {
    const value = await withOwnerTx("tenant-lifecycle", (tx) =>
      keepApproverFloor(
        tx,
        {
          affected: { tenant: tenantId },
          how: "leaves",
          scope: "deployment",
          ignoreTenants: [tenantId],
        },
        write
      )
    );
    return { ok: true, value };
  } catch (err) {
    if (!isFloorRefusal(err)) throw err;
    return {
      ok: false,
      failure: fail<never>("approvals.approver_floor", "approver_floor", {
        left: String(err.left),
        counted: err.counted,
        workspace: err.workspace,
      }),
    };
  }
}

/** Record, then act; an unwritable record stops the action (audit X-8). */
async function recorded<T>(
  actor: Operator | SystemActor,
  type: string,
  details: Record<string, unknown>,
  act: () => Promise<OperatorResult<T>>,
  /** As audited()'s: `external` when the act reaches outside the database (review 14 L-6). */
  options: { readonly external?: boolean } = {}
): Promise<OperatorResult<T>> {
  try {
    // audited() reads `success`/`error` to record the outcome; the caller gets the result alone.
    const out = await audited(
      {
        action: "admin_action",
        ...("userId" in actor ? { actorId: actor.userId } : { agent: actor.agent }),
        details: { type, ...details },
      },
      async () => {
        const result = await act();
        return result.ok
          ? { success: true as const, result }
          : { success: false as const, error: result.reason, result };
      },
      options
    );
    return out.result;
  } catch (err) {
    if (err instanceof AuditWriteError) {
      return fail("audit.unavailable", "audit_unavailable");
    }
    throw err;
  }
}

function ownTenant(tenantId: string): boolean {
  return sameId(peekTenant()?.tenantId, tenantId);
}

interface TenantRow {
  id: string;
  slug: string;
  name: string;
  status: string;
  created_at: Date;
  updated_at: Date;
  status_changed_at: Date | null;
  status_changed_by: string | null;
  status_reason: string | null;
}

function tenantOf(row: TenantRow): TenantRecord {
  const status: TenantStatus =
    row.status === "active" || row.status === "deleted" ? row.status : "suspended";
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    ...(row.status_changed_at
      ? { statusChangedAt: row.status_changed_at.toISOString() }
      : {}),
    ...(row.status_changed_by ? { statusChangedBy: row.status_changed_by } : {}),
    ...(row.status_reason ? { statusReason: row.status_reason } : {}),
  };
}

/**
 * Another tenant's full record, read on the owner connection. The request role's directory
 * answers only a tenant's status unless it is the transaction's own tenant (049
 * directory_tenant), so an operator reads the tenant acted on here.
 */
async function tenantById(tenantId: string): Promise<TenantRecord | null> {
  if (!isTenantId(tenantId)) return null;
  const { rows } = await withOwnerTx("tenant-lifecycle", (tx) =>
    tx.query<TenantRow>(
      "select id, slug, name, status, created_at, updated_at, status_changed_at, status_changed_by, status_reason from tenants where id = $1::uuid",
      [tenantId]
    )
  );
  return rows[0] ? tenantOf(rows[0]) : null;
}

/**
 * A state change made here in SQL (so it shares a transaction with what it depends on) is seen
 * at once by this instance's directory cache, as one made through the directory is. The directory
 * is the one boot installed (ADR-032's registry), so `instanceof` must hold across module copies:
 * before TASK-240 it was false in a route's copy, nothing was cleared, and a moved domain resolved
 * to its old tenant for up to the cache's 30 s (TASK-240 R2, REVIEW-A M1; ADR-062).
 */
function directoryChanged(): void {
  const directory = getTenantDirectory();
  if (directory instanceof CachedTenantDirectory) directory.clear();
}

// ── Reading ───────────────────────────────────────────────────────────

export interface TenantOverview extends TenantRecord {
  readonly domains: readonly string[];
  readonly purgeAfter?: string;
  readonly purgedAt?: string;
  readonly userCount: number;
  readonly pendingDeletion?: { readonly requestId: string; readonly requestedBy: string };
}

interface OverviewRow {
  id: string;
  purge_after: Date | null;
  purged_at: Date | null;
  user_count: number;
  pending_id: string | null;
  pending_by: string | null;
}

/** Every tenant, with its addresses, user count, and any pending deletion. */
export async function listTenantOverviews(): Promise<readonly TenantOverview[]> {
  const directory = getTenantDirectory();
  const tenants = await directory.listTenants();
  const { rows } = await withOwnerTx("tenant-lifecycle", (tx) =>
    tx.query<OverviewRow>(
      `select t.id, t.purge_after, t.purged_at,
              (select count(*)::int from users u where u.tenant_id = t.id) as user_count,
              r.id as pending_id, r.requested_by as pending_by
         from tenants t
         left join tenant_lifecycle_requests r
           on r.tenant_id = t.id and r.status = 'pending' and r.expires_at > now()`
    )
  );
  const extra = new Map(rows.map((r) => [r.id, r]));
  const out: TenantOverview[] = [];
  for (const t of tenants) {
    const x = extra.get(t.id);
    const domains = (await directory.listDomains(t.id)).map((d) => d.host);
    out.push({
      ...t,
      domains,
      userCount: x?.user_count ?? 0,
      ...(x?.purge_after ? { purgeAfter: x.purge_after.toISOString() } : {}),
      ...(x?.purged_at ? { purgedAt: x.purged_at.toISOString() } : {}),
      ...(x?.pending_id && x.pending_by
        ? { pendingDeletion: { requestId: x.pending_id, requestedBy: x.pending_by } }
        : {}),
    });
  }
  return out;
}

// ── Provisioning and addresses ────────────────────────────────────────

export interface ProvisionInput {
  readonly slug: string;
  readonly name: string;
  readonly domains?: readonly string[];
}

/**
 * A new, active tenant with its addresses. Its configuration is the platform defaults until its
 * administrators (or an operator) set its own; its first administrator is a user who signs up at
 * one of its addresses and is then made administrator (makeTenantAdmin).
 */
export async function provisionTenant(
  operator: Operator,
  input: ProvisionInput
): Promise<OperatorResult<TenantRecord & { readonly domains: readonly string[] }>> {
  const name = validateTenantName(input.name);
  if (!isTenantSlug(input.slug)) {
    return fail("tenant.invalid", "slug");
  }
  if (!name) return fail("tenant.invalid", "name");
  const hosts: string[] = [];
  for (const raw of input.domains ?? []) {
    const host = normaliseHost(raw);
    if (!host) return fail("tenant.invalid", "host", { host: echoed(raw) });
    if (!hosts.includes(host)) hosts.push(host);
  }
  const id = randomUUID();
  return recorded(
    operator,
    "tenant_provisioned",
    { tenantId: id, slug: input.slug, hosts },
    async () => {
      const directory = getTenantDirectory();
      let tenant: TenantRecord;
      try {
        tenant = await directory.createTenant({ id, slug: input.slug, name });
      } catch (err) {
        if (isTenantDirectoryConflict(err))
          return fail(err.code, TENANT_CONFLICT_REASON[err.code]);
        throw err;
      }
      for (const host of hosts) {
        try {
          await directory.addDomain(tenant.id, host);
        } catch (err) {
          // The tenant exists; report the address that could not be added, keep the rest.
          if (isTenantDirectoryConflict(err)) {
            return fail(err.code, "created_domain_taken", { host });
          }
          throw err;
        }
      }
      return ok({ ...tenant, domains: hosts });
    }
  );
}

export async function addTenantDomain(
  operator: Operator,
  tenantId: string,
  rawHost: string
): Promise<OperatorResult<TenantDomainRecord>> {
  const host = normaliseHost(rawHost);
  if (!host) return fail("tenant.invalid", "host", { host: echoed(rawHost) });
  const tenant = await tenantById(tenantId);
  if (!tenant) return fail("tenant.not_found", "no_tenant");
  return recorded(operator, "tenant_domain_added", { tenantId, host }, async () => {
    try {
      return ok(await getTenantDirectory().addDomain(tenantId, host));
    } catch (err) {
      if (isTenantDirectoryConflict(err))
        return fail(err.code, TENANT_CONFLICT_REASON[err.code]);
      throw err;
    }
  });
}

/**
 * Unmap an address. The last address of the tenant the operator acts from is never removed: a
 * shared deployment would then answer tenant.unknown_host at every address of it, locking its
 * users — and the operators — out. The check and the removal are one transaction under a lock
 * on the tenant, so two removals at once cannot each leave the other's address as the last.
 */
export async function removeTenantDomain(
  operator: Operator,
  tenantId: string,
  rawHost: string
): Promise<OperatorResult<true>> {
  const host = normaliseHost(rawHost);
  if (!host) return fail("tenant.invalid", "host", { host: echoed(rawHost) });
  if (!isTenantId(tenantId)) return fail("tenant.not_found", "no_tenant");
  const own = ownTenant(tenantId);
  return recorded(operator, "tenant_domain_removed", { tenantId, host }, async () => {
    const result = await withOwnerTx("tenant-lifecycle", async (tx) => {
      await tx.query("select 1 from tenants where id = $1::uuid for update", [tenantId]);
      const { rows } = await tx.query<{ n: number; mapped: boolean }>(
        `select count(*)::int as n, coalesce(bool_or(host = $2), false) as mapped
           from tenant_domains where tenant_id = $1::uuid`,
        [tenantId, host]
      );
      if (!rows[0]?.mapped) {
        return fail<true>("tenant.not_found", "host_unmapped", { host });
      }
      if (own && rows[0].n <= 1) {
        return fail<true>("tenant.own_tenant", "own_last_address");
      }
      await tx.query(
        "delete from tenant_domains where tenant_id = $1::uuid and host = $2",
        [tenantId, host]
      );
      return ok(true as const);
    });
    if (result.ok) directoryChanged();
    return result;
  });
}

export async function renameTenant(
  operator: Operator,
  tenantId: string,
  rawName: string
): Promise<OperatorResult<TenantRecord>> {
  const name = validateTenantName(rawName);
  if (!name) return fail("tenant.invalid", "name");
  return recorded(operator, "tenant_renamed", { tenantId, name }, async () => {
    const t = await getTenantDirectory().rename(tenantId, name);
    return t ? ok(t) : fail("tenant.not_found", "no_tenant");
  });
}

// ── State ─────────────────────────────────────────────────────────────

function reasonOf(reason: string): string | null {
  const r = typeof reason === "string" ? reason.trim() : "";
  // What the operator typed is recorded and stored with any address replaced (ADR-060 E4).
  return r.length >= 3 && r.length <= 500 ? storedFreeText(r) : null;
}

/** Refuse every request of the tenant (tenant.suspended) until resumed. */
export async function suspendTenant(
  operator: Operator,
  tenantId: string,
  reason: string
): Promise<OperatorResult<TenantRecord>> {
  const why = reasonOf(reason);
  if (!why) return fail("tenant.invalid", "reason_text");
  if (ownTenant(tenantId)) {
    return fail("tenant.own_tenant", "own_suspend");
  }
  return recorded(operator, "tenant_suspended", { tenantId, reason: why }, async () => {
    // A suspended tenant's operators can no longer act: under the two-approver floor (TASK-232),
    // weighed for the other tenants, which count them.
    const floor = await atTheFloor(tenantId, () =>
      getTenantDirectory().setStatus({
        tenantId,
        from: ["active"],
        to: "suspended",
        by: operator.userId,
        reason: why,
      })
    );
    if (!floor.ok) return floor.failure;
    return floor.value ? ok(floor.value) : stateConflict(tenantId, "active");
  });
}

export async function resumeTenant(
  operator: Operator,
  tenantId: string,
  reason: string
): Promise<OperatorResult<TenantRecord>> {
  const why = reasonOf(reason);
  if (!why) return fail("tenant.invalid", "reason_text");
  return recorded(operator, "tenant_resumed", { tenantId, reason: why }, async () => {
    const t = await getTenantDirectory().setStatus({
      tenantId,
      from: ["suspended"],
      to: "active",
      by: operator.userId,
      reason: why,
    });
    return t ? ok(t) : stateConflict(tenantId, "suspended");
  });
}

async function stateConflict<T>(
  tenantId: string,
  expected: string
): Promise<OperatorResult<T>> {
  const t = await tenantById(tenantId);
  return t
    ? fail("tenant.state_conflict", "state", { status: t.status, expected })
    : fail("tenant.not_found", "no_tenant");
}

// ── Deletion: two operators ───────────────────────────────────────────

export interface DeletionRequest {
  readonly id: string;
  readonly tenantId: string;
  readonly requestedBy: string;
  readonly reason: string;
  readonly status: "pending" | "executed" | "rejected" | "expired";
  readonly createdAt: string;
  readonly expiresAt: string;
}

interface RequestRow {
  id: string;
  tenant_id: string;
  requested_by: string;
  reason: string;
  status: DeletionRequest["status"];
  created_at: Date;
  expires_at: Date;
}

const request = (r: RequestRow): DeletionRequest => ({
  id: r.id,
  tenantId: r.tenant_id,
  requestedBy: r.requested_by,
  reason: r.reason,
  status: r.status,
  createdAt: r.created_at.toISOString(),
  expiresAt: r.expires_at.toISOString(),
});

/**
 * Ask for a tenant to be deleted. Nothing changes until a different operator approves; the
 * request expires after 7 days. A tenant has at most one open request.
 */
export async function requestTenantDeletion(
  operator: Operator,
  tenantId: string,
  reason: string
): Promise<OperatorResult<DeletionRequest>> {
  const why = reasonOf(reason);
  if (!why) return fail("tenant.invalid", "reason_text");
  if (!isTenantId(tenantId)) return fail("tenant.not_found", "no_tenant");
  if (ownTenant(tenantId)) {
    return fail("tenant.own_tenant", "own_delete");
  }
  // A request no other operator could approve is refused, never left to expire (N-24).
  const noOne = await secondOperatorRefusal<DeletionRequest>("tenant deletion", operator);
  if (noOne) return noOne;
  return recorded(operator, "tenant_deletion_requested", { tenantId, reason: why }, () =>
    withOwnerTx("tenant-lifecycle", async (tx) => {
      const t = await tx.query<{ status: string }>(
        "select status from tenants where id = $1::uuid for update",
        [tenantId]
      );
      if (!t.rows[0]) return fail<DeletionRequest>("tenant.not_found", "no_tenant");
      if (t.rows[0].status === "deleted") {
        return fail<DeletionRequest>("tenant.state_conflict", "already_deleted");
      }
      // An expired open request no longer counts.
      await tx.query(
        `update tenant_lifecycle_requests set status = 'expired', decided_at = now()
          where tenant_id = $1::uuid and status = 'pending' and expires_at <= now()`,
        [tenantId]
      );
      const { rows } = await tx.query<RequestRow>(
        `insert into tenant_lifecycle_requests (tenant_id, action, reason, requested_by)
         values ($1::uuid, 'delete', $2, $3)
         on conflict (tenant_id, action) where status = 'pending' do nothing
         returning id, tenant_id, requested_by, reason, status, created_at, expires_at`,
        [tenantId, why, operator.userId]
      );
      return rows[0]
        ? ok(request(rows[0]))
        : fail<DeletionRequest>("tenant.state_conflict", "deletion_pending");
    })
  );
}

/**
 * Decide a deletion request. Approval must come from an operator other than the requester; it
 * marks the tenant deleted (every request refused at once) and sets its purge time — in the
 * same transaction that marks the request executed, so a request is never executed while its
 * tenant stays undeleted, nor a tenant deleted with its request still open. The requester may
 * reject (withdraw) their own request.
 */
export async function decideTenantDeletion(
  operator: Operator,
  requestId: string,
  approve: boolean,
  note: string
): Promise<OperatorResult<DeletionRequest>> {
  if (!isTenantId(requestId)) return fail("tenant.request_not_found", "no_request");
  return recorded(
    operator,
    approve ? "tenant_deletion_approved" : "tenant_deletion_rejected",
    { requestId, note },
    async () => {
      const outcome = await withOwnerTx("tenant-lifecycle", async (tx) => {
        const { rows } = await tx.query<RequestRow>(
          `select id, tenant_id, requested_by, reason, status, created_at, expires_at
             from tenant_lifecycle_requests where id = $1::uuid for update`,
          [requestId]
        );
        const r = rows[0];
        if (!r) return fail<DeletionRequest>("tenant.request_not_found", "no_request");
        if (r.status !== "pending") {
          return fail<DeletionRequest>("tenant.state_conflict", "request_state", {
            status: r.status,
          });
        }
        if (r.expires_at <= new Date()) {
          await tx.query(
            "update tenant_lifecycle_requests set status = 'expired', decided_at = now() where id = $1::uuid",
            [requestId]
          );
          return fail<DeletionRequest>("tenant.state_conflict", "request_expired");
        }
        if (approve && sameId(r.requested_by, operator.userId)) {
          return fail<DeletionRequest>("tenant.self_approval", "self_approval");
        }
        if (approve && ownTenant(r.tenant_id)) {
          return fail<DeletionRequest>("tenant.own_tenant", "own_delete");
        }
        if (approve) {
          // First, so a tenant not in a deletable state leaves the request as it was. Its
          // operators no longer act for the other tenants: under the two-approver floor
          // (TASK-232) — refused, the request stays pending.
          const deleted = await keepApproverFloor(
            tx,
            {
              affected: { tenant: r.tenant_id },
              how: "leaves",
              scope: "deployment",
              ignoreTenants: [r.tenant_id],
            },
            () =>
              tx.query(
                // free-text-writer: copies the request's reason, funnelled when it was written
                `update tenants
                set status = 'deleted', status_changed_at = now(), status_changed_by = $2,
                    status_reason = $3, updated_at = now(),
                    purge_after = now() + make_interval(days => $4)
              where id = $1::uuid and status in ('active', 'suspended')`,
                [r.tenant_id, operator.userId, r.reason, TENANT_PURGE_AFTER_DAYS]
              )
          ).catch((err: unknown) => {
            if (isFloorRefusal(err)) return err;
            throw err;
          });
          if (isFloorRefusal(deleted)) {
            return fail<DeletionRequest>("approvals.approver_floor", "approver_floor", {
              left: String(deleted.left),
              counted: deleted.counted,
              workspace: deleted.workspace,
            });
          }
          if (deleted.rowCount !== 1) {
            return fail<DeletionRequest>("tenant.state_conflict", "not_active");
          }
        }
        const decided = await tx.query<RequestRow>(
          `update tenant_lifecycle_requests
              set status = $2, decided_by = $3, decided_at = now(), decision_note = $4
            where id = $1::uuid and status = 'pending'
            returning id, tenant_id, requested_by, reason, status, created_at, expires_at`,
          [
            requestId,
            approve ? "executed" : "rejected",
            operator.userId,
            storedFreeText(note).slice(0, 500),
          ]
        );
        return ok(request(decided.rows[0]));
      });
      if (outcome.ok && approve) directoryChanged();
      return outcome;
    }
  );
}

/**
 * Bring a deleted tenant back, suspended, before its data is purged. One statement changes the
 * tenant only while it is deleted and not purged; a purge locks the same row and re-reads its
 * state (049 tenant_purge), so a restore and a purge at once end with exactly one of them done.
 */
export async function restoreTenant(
  operator: Operator,
  tenantId: string,
  reason: string
): Promise<OperatorResult<TenantRecord>> {
  const why = reasonOf(reason);
  if (!why) return fail("tenant.invalid", "reason_text");
  if (!isTenantId(tenantId)) return fail("tenant.not_found", "no_tenant");
  const before = await withOwnerTx("tenant-lifecycle", (tx) =>
    tx.query<{ purged_at: Date | null }>(
      "select purged_at from tenants where id = $1::uuid",
      [tenantId]
    )
  );
  if (!before.rows[0]) return fail("tenant.not_found", "no_tenant");
  if (before.rows[0].purged_at) return purgedAlready();
  return recorded(operator, "tenant_restored", { tenantId, reason: why }, async () => {
    const { rows } = await withOwnerTx("tenant-lifecycle", (tx) =>
      tx.query<TenantRow>(
        `update tenants
            set status = 'suspended', status_changed_at = now(), status_changed_by = $2,
                status_reason = $3, updated_at = now(), purge_after = null
          where id = $1::uuid and status = 'deleted' and purged_at is null
          returning id, slug, name, status, created_at, updated_at, status_changed_at,
                    status_changed_by, status_reason`,
        [tenantId, operator.userId, why]
      )
    );
    if (rows[0]) {
      directoryChanged();
      return ok(tenantOf(rows[0]));
    }
    const now = await withOwnerTx("tenant-lifecycle", (tx) =>
      tx.query<{ purged_at: Date | null }>(
        "select purged_at from tenants where id = $1::uuid",
        [tenantId]
      )
    );
    return now.rows[0]?.purged_at ? purgedAlready() : stateConflict(tenantId, "deleted");
  });
}

function purgedAlready<T>(): OperatorResult<T> {
  return fail("tenant.state_conflict", "purged");
}

/**
 * Purge the data of every deleted tenant whose purge time has passed — by an operator (the
 * console's "purge due"), or by the tenancy.purge-due platform job on its schedule.
 *
 * @scheduled tenancy.purge-due
 */
export async function purgeDueTenants(
  actor: Operator | SystemActor,
  options: { readonly signal?: AbortSignal } = {}
): Promise<OperatorResult<readonly { tenantId: string; rows: number }[]>> {
  const due = await withOwnerTx("tenant-lifecycle", (tx) =>
    tx.query<{ id: string }>(
      `select id from tenants
        where status = 'deleted' and purged_at is null and purge_after <= now()
        order by purge_after`
    )
  );
  const done: { tenantId: string; rows: number }[] = [];
  for (const { id } of due.rows) {
    // Told to stop (the job's time is up, or the instance is stopping): between tenants, never
    // inside one purge. The rest stay due; the caller sees fewer purged than were due.
    if (options.signal?.aborted) break;
    const r = await recorded(actor, "tenant_purged", { tenantId: id }, async () => {
      const { rows } = await withOwnerTx("tenant-lifecycle", (tx) =>
        tx.query<{ deleted: string }>(
          "select deleted from public.tenant_purge($1::uuid)",
          [id]
        )
      );
      return ok(rows.reduce((n, x) => n + Number(x.deleted), 0));
    });
    if (!r.ok) return r;
    done.push({ tenantId: id, rows: r.value });
  }
  return ok(done);
}

// ── Export ────────────────────────────────────────────────────────────

/** A tenant table no export register classifies: the export is refused, never guessed at. */
export class UnclassifiedTenantTableError extends Error {
  constructor(readonly table: string) {
    super(
      `tenant export: ${table} has no classified column (platform/auth/user-data.ts TENANT_EXPORT_COLUMNS)`
    );
    this.name = "UnclassifiedTenantTableError";
  }
}

/**
 * Write every row a tenant owns to `write`, as newline-delimited JSON — one
 * `{ "table": …, "row": … }` per line — from one consistent snapshot, read through a cursor so a
 * large tenant is never held in memory. `write` may wait (a slow reader); the snapshot waits
 * with it. Returns the number of rows written.
 *
 * A row is its exported columns only, by name (TASK-215, audit A-7): the register
 * TENANT_EXPORT_COLUMNS (platform/auth/user-data.ts) and an app's own (./app-tenant-export.ts) say which, and
 * why the others are not — never a network address, a job's payload or lease, an erasure's kept
 * hash or subject. A table none of whose columns is exported is not read; one no register
 * classifies refuses the whole export (UnclassifiedTenantTableError) before any line is written.
 */
export async function writeTenantExport(
  tenantId: string,
  write: (chunk: string) => Promise<void>
): Promise<number> {
  return withOwnerSnapshot("tenant-lifecycle", async (tx) => {
    // First line: what this export is — the tenant, its addresses, and the snapshot's time —
    // so a file says whose data it holds and as of when, without the operator's notes.
    const { rows: head } = await tx.query<{ header: unknown }>(
      `select json_build_object(
                'format', 1,
                'tenant', json_build_object('id', t.id, 'slug', t.slug, 'name', t.name,
                                            'status', t.status, 'createdAt', t.created_at),
                'domains', coalesce((select json_agg(d.host order by d.host)
                                       from public.tenant_domains d where d.tenant_id = t.id),
                                    '[]'::json),
                'at', transaction_timestamp()) as header
         from public.tenants t where t.id = $1::uuid`,
      [tenantId]
    );
    const { rows: tables } = await tx.query<{ table_name: string }>(
      "select table_name from public.tenant_tables()"
    );
    const columns = new Map<string, readonly string[]>();
    for (const { table_name } of tables) {
      const named = tenantExportColumns(table_name, APP_TENANT_EXPORT);
      if (named === undefined) throw new UnclassifiedTenantTableError(table_name);
      columns.set(table_name, named);
    }
    await write(JSON.stringify({ export: head[0]?.header ?? null }) + "\n");
    let count = 0;
    for (const { table_name } of tables) {
      const named = columns.get(table_name) as readonly string[];
      if (named.length === 0) continue;
      await tx.query(
        "declare tenant_export no scroll cursor for select r from public.tenant_export_rows($1, $2::uuid, $3::text[]) r",
        [table_name, tenantId, named]
      );
      for (;;) {
        const { rows } = await tx.query<{ r: unknown }>("fetch 500 from tenant_export");
        if (rows.length === 0) break;
        let chunk = "";
        for (const { r } of rows)
          chunk += JSON.stringify({ table: table_name, row: r }) + "\n";
        count += rows.length;
        await write(chunk);
      }
      await tx.query("close tenant_export");
    }
    return count;
  });
}

/** Record an export (no record, no export), then stream it to `write`. */
export async function exportTenantData(
  operator: Operator,
  tenantId: string,
  write: (chunk: string) => Promise<void>
): Promise<OperatorResult<number>> {
  const t = await tenantById(tenantId);
  if (!t) return fail("tenant.not_found", "no_tenant");
  return recorded(operator, "tenant_exported", { tenantId }, async () =>
    ok(await writeTenantExport(tenantId, write))
  );
}

// ── The first administrator ───────────────────────────────────────────

interface CandidateRow {
  id: string;
  email_verified: boolean;
}

/**
 * Make a user of the tenant (found by email) its administrator — how a new tenant gets its first
 * admin. The user must already exist in that tenant (signed up at one of its addresses), and be
 * the one live account with that address: not deleted, its email verified (users.email_verified,
 * recorded from the identity provider when the account was created). Exactly one such account
 * is promoted, or none: the candidates are locked and counted first, so an address shared by two
 * accounts never makes both administrators.
 *
 * The role rules apply, to the operator (TASK-194, audit C-5): the change goes through the one
 * role writer (platform/auth/role-assignment.ts assignUserRole) — never the operator's own
 * account, never a protected role's (a super_admin is not demoted by being "made admin": that
 * role changes in the database only, ADR-013), and only with every permission of both roles.
 * Before, this set role_id = 'admin' on the owner connection with no rule at all.
 *
 * Emails are not unique per tenant in the schema: nothing at sign-up stops two identities of one
 * tenant from carrying the same address, so a unique index on (tenant_id, lower(email)) could
 * fail on existing data and is not added; the refusal below covers it.
 */
export async function makeTenantAdmin(
  operator: Operator,
  tenantId: string,
  email: string
): Promise<OperatorResult<{ readonly userId: string }>> {
  const address = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+$/.test(address) || address.length > 320) {
    return fail("tenant.invalid", "email");
  }
  if (!isTenantId(tenantId)) return fail("tenant.not_found", "no_tenant");
  const actor = operator.admin;
  if (!actor) {
    // Fail closed: the rules cannot be applied to an operator not verified here.
    return fail("tenant.invalid", "operator_unverified");
  }
  // The record names the account, never the address typed (TASK-193, audit A-3): it is written
  // in the operator's tenant, which the account's erasure reaches by its id, and an address typed
  // by mistake is no one's to keep. Read first; the promotion below counts again under its lock
  // and promotes only the account recorded.
  const candidates = (
    await withOwnerTx("tenant-lifecycle", (tx) =>
      tx.query<{ id: string }>(
        "select id from users where tenant_id = $1::uuid and lower(email) = $2 and deleted_at is null limit 2",
        [tenantId, address]
      )
    )
  ).rows;
  const recordedId = candidates.length === 1 ? candidates[0].id : null;
  // Invalidated once the promotion has committed, on every instance (RR-9).
  let promotedSub: string | null = null;
  return recorded(
    operator,
    "tenant_admin_granted",
    { tenantId, found: candidates.length, ...(recordedId ? { userId: recordedId } : {}) },
    async () => {
      const promoteLocked = async (tx: Tx) => {
        const { rows } = await tx.query<CandidateRow>(
          `select id, email_verified from users
            where tenant_id = $1::uuid and lower(email) = $2 and deleted_at is null
            for update`,
          [tenantId, address]
        );
        if (rows.length === 0) {
          return fail<{ userId: string }>("tenant.user_not_found", "no_user");
        }
        if (rows.length > 1) {
          return fail<{ userId: string }>("tenant.state_conflict", "email_shared");
        }
        if (!rows[0].email_verified) {
          return fail<{ userId: string }>("tenant.state_conflict", "email_unverified");
        }
        // Only the account recorded (TASK-193, audit A-3): one that replaced it since is not
        // the account the record names.
        if (!sameId(rows[0].id, recordedId)) {
          return fail<{ userId: string }>("tenant.state_conflict", "account_changed");
        }
        // An owner transaction: the floor reads every tenant.
        const assigned = await assignUserRole(
          tx,
          actor,
          rows[0].id,
          { name: "admin" },
          { scope: "deployment" }
        );
        if (assigned.kind === "refused") {
          return {
            ok: false as const,
            code: "tenant.role_refused" as const,
            reason: "role_refused",
            refusal: assigned.refusal,
          };
        }
        // The two-approver floor (TASK-232): said as the role rule that refused it.
        if (assigned.kind === "approver_floor") {
          return {
            ok: false as const,
            code: "tenant.role_refused" as const,
            reason: "approver_floor",
            refusal: approverFloorRefusal(assigned),
          };
        }
        if (assigned.kind === "not_found" || assigned.kind === "stale") {
          return fail<{ userId: string }>("tenant.state_conflict", "role_changed");
        }
        promotedSub = assigned.target.cognitoSub;
        return ok({ userId: assigned.target.id });
      };
      const result = await withOwnerTx("tenant-lifecycle", (tx) =>
        // One lock order (reviews R4-A L-3, R4-B L-2): the floor's lock before the account's row.
        withFloorOrder(tx, recordedId ? [recordedId] : [], "deployment", () =>
          promoteLocked(tx)
        )
      );
      if (promotedSub) await invalidatePermissions(promotedSub);
      // A session opened under the old role does not carry on under the new one (ADR-057 D6).
      // The account's sessions are its own tenant's rows — not the operator's, in whose tenant
      // this runs — so they are ended there.
      const acting = peekTenant();
      await runWithTenant({ tenantId, mode: acting?.mode ?? "single" }, () =>
        endSubjectSessions(promotedSub, "role_changed")
      );
      return result;
    }
  );
}

/** The role a tenant's users start with, re-exported for the operator console's display. */
export const TENANT_DEFAULT_ROLE = DEFAULT_USER_ROLE;
