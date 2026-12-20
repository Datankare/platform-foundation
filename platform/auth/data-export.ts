/**
 * platform/auth/data-export.ts — GDPR data export
 *
 * Implements the right of access (GDPR Article 15).
 * Users can request a copy of all their stored data.
 *
 * Returns a structured JSON object with data from all
 * registered export modules.
 *
 * Everything is read in the request's tenant (platform/data, ADR-053 D4), on one read-only
 * snapshot, so an export holds the user's rows in that tenant and nothing from another. Rows are
 * returned in their JSON form (to_jsonb), as the REST API returned them before.
 *
 * Every row (review 7 M2): each section is read page by page to its end — before, a section
 * stopped at 1000 rows and the audit trail at 500, and nothing said so. An export of more than
 * EXPORT_MAX_ROWS rows is refused whole ("export.too_large"; the route answers
 * account.export_too_large), never cut off; `_meta` says the export is complete and how many
 * rows each section holds. Only the user's own data (M1, M3): no staff member's address, browser,
 * id or notes from the audit trail, no other participant's part of a shared session, and the
 * profile by named column (PROFILE_COLUMNS, TASK-215: never who changed the account's standing, the
 * identity provider's subject or a parent's address).
 *
 * The platform's own notes in it are words (TASK-208, N-110): a record stores them as a catalog
 * key and values (platform/errors/recorded-text.ts) — a ban carried over to the account, who acted
 * in its audit trail, a run's recorded reason, a decision's record, a note erased — and the export
 * renders each from the catalog, in the requester's locale (renderRecords).
 *
 * Sprint 5, Task 5.3
 */

import { AuditWriteError, auditRowsForExport, recordAudit } from "@/platform/auth/audit";
import { withTenantSnapshot, type Tx } from "@/platform/data";
import {
  EXPORT_MAX_ROWS,
  EXPORT_PAGE_SIZE,
  ExportTooLargeError,
  PROFILE_COLUMNS,
  PROFILE_EXPORT_SQL,
  USER_DATA_TABLES,
  exportUserTables,
} from "@/platform/auth/user-data";
import { READ_FAILED, logCaught } from "@/platform/observability/caught-error";
import {
  EXPORT_ACTOR_KEYS,
  isRecordedText,
  strikeReasonText,
} from "@/platform/errors/recorded-text";
import {
  renderRecorded,
  renderRecordedDeep,
  runNoteShown,
} from "@/platform/errors/recorded-words";
import { renderShown } from "@/platform/errors/shown-text";
import { DEFAULT_LOCALE } from "@/platform/errors/messages";
import { logger } from "@/lib/logger";
import {
  stored,
  type ResponseSchema,
  type ResponseSchemaNode,
} from "@/platform/errors/response-schema";
import { getSingleton } from "@/platform/kernel/singleton";

/** The error an export over EXPORT_MAX_ROWS rows answers with (nothing is disclosed). */
export const EXPORT_TOO_LARGE = "export.too_large";

/** The platform's own sections: the profile, the audit log and the register's exported tables. */
const PLATFORM_SECTIONS = 2 + USER_DATA_TABLES.filter((t) => t.exportSql).length;

/**
 * What GET /api/account/export answers (TASK-215, audit A-13; platform/errors/response-schema.ts):
 * the profile's exported columns (PROFILE_COLUMNS) and the role by name; each register section's
 * rows, in the columns its exportSql names (USER_DATA_TABLES — the whole-row guard holds those to
 * named columns); the audit log's rows as auditRowsForExport builds them; _meta. A registered
 * module's section (registerExportModule) is the module's own export of the person's data — any
 * other top-level key is read as one.
 */
export const ACCOUNT_EXPORT_SCHEMA: ResponseSchema = (() => {
  const S: ResponseSchemaNode = { type: ["string", "null"] };
  const profile: Record<string, ResponseSchemaNode> = { role: S };
  for (const [column, c] of Object.entries(PROFILE_COLUMNS))
    if (c.exported) profile[column] = { type: ["string", "number", "boolean", "null"] };
  const row = stored(
    "a row of the person's own data, in the columns its register entry exports"
  );
  const sections: Record<string, ResponseSchemaNode> = {};
  for (const t of USER_DATA_TABLES)
    if (t.exportSql) sections[t.name] = { type: "array", items: row };
  return {
    type: "object",
    properties: {
      profile: { type: "object", properties: profile },
      ...sections,
      auditLog: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: S,
            action: S,
            created_at: S,
            actor_id: S,
            by: S,
            target_id: S,
            ip_address: S,
            user_agent: S,
            details: stored(
              "an audit record's details, as the export renders them for the person"
            ),
          },
        },
      },
      _meta: {
        type: "object",
        properties: {
          exportedAt: S,
          userId: S,
          moduleCount: { type: "number" },
          format: S,
          version: S,
          complete: { type: "boolean" },
          maxRows: { type: "number" },
          sectionRows: { type: "object", values: { type: "number" } },
        },
      },
    },
    values: stored("a registered module's own section: its export of the person's data"),
  };
})();

export interface ExportModule {
  moduleName: string;
  description: string;
  /** Collects all data this module holds for the user */
  collectData: (
    userId: string
  ) => Promise<{ data: Record<string, unknown>; error?: string }>;
}

/**
 * The registered export modules (one per process, ADR-032's registry, TASK-240 R2:
 * instrumentation's module copy and the routes' share it).
 */
const registeredExportModules: ExportModule[] = getSingleton(
  "platform.auth.data-export.modules",
  (): ExportModule[] => []
);

/**
 * Register a module's data export handler.
 */
export function registerExportModule(module: ExportModule): void {
  const existing = registeredExportModules.find(
    (m) => m.moduleName === module.moduleName
  );
  if (existing) {
    const idx = registeredExportModules.indexOf(existing);
    registeredExportModules[idx] = module;
    return;
  }
  registeredExportModules.push(module);
}

/**
 * Get all registered export modules.
 */
export function getExportModules(): ExportModule[] {
  return [...registeredExportModules];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A step's recorded words in `locale` (TASK-208, TASK-209): its `note` and `reason` when the
 * platform recorded them as a catalog key (an erased note, an abandoned run's reason), its
 * `decision` (a held action's record) rendered with its note, its `lastRunError` (a run's code)
 * by the code's sentence, and any other platform key in it (an effect's error). A note a person
 * wrote stays as written.
 */
function renderStep(step: unknown, locale: string): unknown {
  if (!isObject(step) || !isObject(step.output)) return step;
  const output: Record<string, unknown> = { ...step.output };
  for (const key of ["note", "reason"] as const) {
    const value = output[key];
    if (isRecordedText(value)) output[key] = renderRecorded(value, locale);
  }
  if (isRecordedText(output.decision))
    output.decision = renderRecorded(
      output.decision,
      locale,
      typeof output.note === "string" ? output.note : undefined
    );
  if (typeof output.lastRunError === "string") {
    const run = runNoteShown(output.lastRunError);
    output.lastRunError = typeof run === "string" ? run : renderShown(run, locale);
  }
  return { ...step, output: renderRecordedDeep(output, locale) };
}

/**
 * The platform's notes in an export, in words (TASK-208, N-110; TASK-209, N-112): the profile's
 * ban note, who acted in the audit trail (a code) and its details' platform words (a catalog key
 * and values, a run's reason key), a strike's reason (a code), and every run's
 * steps (any section whose rows have steps). What a person wrote is left as it is.
 */
export function renderRecords(data: Record<string, unknown>, locale: string): void {
  const profile = data.profile;
  if (isObject(profile) && isRecordedText(profile.ban_note))
    data.profile = { ...profile, ban_note: renderRecorded(profile.ban_note, locale) };
  for (const [name, section] of Object.entries(data)) {
    if (!Array.isArray(section)) continue;
    data[name] = section.map((row: unknown) => {
      if (!isObject(row)) return row;
      let out = row;
      if (name === "auditLog" && typeof row.by === "string" && EXPORT_ACTOR_KEYS[row.by])
        out = { ...out, by: renderShown(EXPORT_ACTOR_KEYS[row.by], locale) };
      // An audit record's platform words (a run's reason, a change's note: TASK-209), in words.
      if (name === "auditLog" && isObject(row.details))
        out = { ...out, details: renderRecordedDeep(row.details, locale) };
      if (name === "strikes") {
        const reason = strikeReasonText(row.reason, row);
        if (reason) out = { ...out, reason: renderShown(reason, locale) };
      }
      if (Array.isArray(row.steps))
        out = { ...out, steps: row.steps.map((s: unknown) => renderStep(s, locale)) };
      return out;
    });
  }
}

/**
 * Collect all of a user's data across all registered modules, without disclosing it. The id is
 * checked first (TASK-145 pattern): a non-UUID never reaches a query.
 */
async function collectUserData(
  userId: string,
  locale: string = DEFAULT_LOCALE
): Promise<{ data: Record<string, unknown>; errors: string[] }> {
  if (!UUID.test(userId)) return { data: {}, errors: ["invalid user id"] };
  const errors: string[] = [];
  const exportData: Record<string, unknown> = {};

  // The platform's tables in one transaction (platform/auth/user-data.ts: every table that
  // holds the user's data — audit X-15, E-8; before, four of them).
  const rowsOf = async (tx: Tx, text: string): Promise<Record<string, unknown>[]> => {
    const { rows } = await tx.query<{ r: Record<string, unknown> }>(text, [userId]);
    return rows.map((row) => row.r);
  };
  const sectionRows: Record<string, number> = {};
  try {
    await withTenantSnapshot(async (tx) => {
      // The account row's given columns, named (TASK-215, audit A-14: the whole row less one
      // column gave the identity provider's subject and a parent's address) — PROFILE_COLUMNS.
      const users = await rowsOf(tx, PROFILE_EXPORT_SQL);
      if (users.length === 1) exportData.profile = users[0];
      else errors.push("users: no live user row");
      const tables = await exportUserTables(tx, userId, {
        pageSize: EXPORT_PAGE_SIZE,
        maxRows: EXPORT_MAX_ROWS,
      });
      let used = 0;
      for (const [name, rows] of Object.entries(tables)) {
        sectionRows[name] = rows.length;
        used += rows.length;
      }
      Object.assign(exportData, tables);
      const audit = await auditRowsForExport(tx, userId, {
        pageSize: EXPORT_PAGE_SIZE,
        maxRows: EXPORT_MAX_ROWS - used,
      });
      exportData.auditLog = audit;
      sectionRows.auditLog = audit.length;
    });
    // The platform's notes, in the requester's words (TASK-208).
    renderRecords(exportData, locale);
  } catch (err) {
    if (err instanceof ExportTooLargeError)
      return { data: {}, errors: [EXPORT_TOO_LARGE] };
    logCaught(logger, "Data export: the platform's tables could not be read", err, {
      userId,
      route: "platform/auth/data-export",
    });
    errors.push(`store: ${READ_FAILED}`);
  }

  // 6. Registered module data
  for (const mod of registeredExportModules) {
    try {
      const result = await mod.collectData(userId);
      if (result.error) {
        errors.push(`${mod.moduleName}: ${result.error}`);
      } else {
        exportData[mod.moduleName] = result.data;
      }
    } catch (err) {
      logCaught(logger, "Data export: a module could not be read", err, {
        userId,
        module: mod.moduleName,
        route: "platform/auth/data-export",
      });
      errors.push(`${mod.moduleName}: ${READ_FAILED}`);
    }
  }

  // 7. Metadata
  exportData._meta = {
    exportedAt: new Date().toISOString(),
    userId,
    moduleCount: registeredExportModules.length + PLATFORM_SECTIONS,
    format: "JSON",
    version: "1.1",
    // Every row of every section: nothing is cut off (an export too large is refused instead).
    complete: true,
    maxRows: EXPORT_MAX_ROWS,
    sectionRows,
  };

  return { data: exportData, errors };
}

/**
 * Export all user data across all registered modules, as a structured JSON object suitable for
 * download. The export is recorded before anything is disclosed: collecting only reads, the
 * export takes effect when the data is returned, so no record means no data (Adversarial
 * Validation, practice 6).
 *
 * Complete or not at all (audit RR-23): when any part cannot be read — a table, a module, the
 * profile — nothing is returned, only the errors, so a partial export is never handed over as
 * the user's data. The platform's notes in it are in `options.locale`'s words (default English).
 */
export async function exportUserData(
  userId: string,
  options: { readonly locale?: string } = {}
): Promise<{ data: Record<string, unknown>; errors: string[] }> {
  const collected = await collectUserData(userId, options.locale);
  if (collected.errors.length > 0) return { data: {}, errors: collected.errors };
  try {
    await recordAudit({
      action: "data_exported",
      actorId: userId,
      targetId: userId,
      details: {
        moduleCount: registeredExportModules.length + PLATFORM_SECTIONS,
      },
    });
  } catch (err) {
    if (err instanceof AuditWriteError)
      return { data: {}, errors: ["audit unavailable"] };
    throw err;
  }
  return collected;
}

/**
 * Get the size estimate of a user's data export.
 * Useful for showing the user before they trigger the export.
 */
export async function estimateExportSize(
  userId: string
): Promise<{ estimatedBytes: number }> {
  // Only the size leaves this function, so this is not an export and is not recorded as one.
  const { data } = await collectUserData(userId);
  const json = JSON.stringify(data);
  return { estimatedBytes: new TextEncoder().encode(json).length };
}
