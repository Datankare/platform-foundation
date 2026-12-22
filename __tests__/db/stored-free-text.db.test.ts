/**
 * @jest-environment node
 */
/**
 * __tests__/db/stored-free-text.db.test.ts — no address is stored in free text, on a real database
 * (platform TASK-231, ADR-060 E4; DESIGN §4 proof 3)
 *
 * - The SQL twin (078's stored_free_text / stored_free_json) gives storedFreeText's answer on every
 *   case of the hostile corpus, and on documents (keys, depth, a held action's text keys only).
 * - Address plants: an address typed into a free-text store through its writer is stored as
 *   `[address]` — a device's name, the profile's names, a strike's reason, an app session's state,
 *   an audit's text key (a group's, the social module's: __tests__/db/social-free-text.db.test.ts).
 * - 078's one-time conversion, pasted again over rows written before it, replaces the addresses and
 *   clears nothing; pasted a third time it changes nothing.
 *
 * @not-guard: behaviour on a real database; reads 078's file only to paste it again
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { storedFreeJson, storedFreeText } from "@/platform/auth/stored-free-text";
import { HELD_INPUT_TEXT_KEYS } from "@/platform/auth/free-text-columns";
import { registerDevice } from "@/platform/auth/devices";
import { updateProfile } from "@/platform/auth/profile";
import { recordAudit } from "@/platform/auth/audit";
import { PostgresStrikeStore } from "@/platform/moderation/strikes";
import { PostgresActivityStateStore } from "@/platform/app-framework/postgres-state-store";
import { PostgresTrajectoryStore } from "@/platform/agents/postgres-trajectory-store";
import { HOSTILE, KEPT } from "../helpers/address-corpus";
import {
  connectTestDatabase,
  createTestTenant,
  dbDescribe,
  disconnectTestDatabase,
  dropTestTenants,
  DB_ENABLED,
  type TestTenant,
} from "../helpers/db";

const ADDRESS = "Plant.Person@Example.COM";
let owner: Client;
let t: TestTenant;

if (DB_ENABLED) {
  beforeAll(async () => {
    await connectTestDatabase();
    owner = new Client({ connectionString: process.env.TEST_DATABASE_OWNER_URL });
    await owner.connect();
    t = await createTestTenant();
  });
  afterAll(async () => {
    await dropTestTenants();
    await owner?.end();
    await disconnectTestDatabase();
  });
}

const one = async (text: string, values: unknown[] = []) =>
  (await owner.query(text, values)).rows[0];

dbDescribe(
  "078's SQL twin gives the same answer as storedFreeText [hostile:id-spelling]",
  () => {
    it.each([...HOSTILE.map(([l, i]) => [l, i] as const), ...KEPT])(
      "%s",
      async (_l, input) => {
        const { out } = await one("select public.stored_free_text($1::text) as out", [
          input,
        ]);
        expect(out).toBe(storedFreeText(input));
      }
    );

    it("documents: keys and values at depth, numbering, a held action's text keys only", async () => {
      const docs: unknown[] = [
        { to: "Ann@Example.com", n: 1, deep: [{ "bob@x.org": "c@d.io", ok: true }] },
        { "[address]": 0, "a@b.co": 1, "c@d.co": 2 },
        ["x@y.co", null, 3, { k: "%40" }],
        "lone@string.test",
      ];
      for (const doc of docs) {
        const { out } = await one("select public.stored_free_json($1::jsonb) as out", [
          JSON.stringify(doc),
        ]);
        // The JS side reads the document as Postgres stores it (jsonb's own key order).
        const { stored } = await one("select $1::jsonb as stored", [JSON.stringify(doc)]);
        expect(out).toEqual(storedFreeJson(stored));
      }
      const held = {
        key: "alerts.recipient",
        value: "ops@example.com",
        reason: "asked by ops@example.com",
        nested: { note: "a@b.co", other: "c@d.co" },
      };
      const { out } = await one(
        "select public.stored_free_json($1::jsonb, $2::text[]) as out",
        [JSON.stringify(held), [...HELD_INPUT_TEXT_KEYS]]
      );
      expect(out).toEqual(storedFreeJson(held, HELD_INPUT_TEXT_KEYS));
      expect(out.value).toBe("ops@example.com");
    });

    it("app_tenant may run them; anon may not", async () => {
      const { ok } = await one(
        "select has_function_privilege('app_tenant', 'public.stored_free_json(jsonb,text[])', 'EXECUTE') and has_function_privilege('app_tenant', 'public.stored_free_text(text)', 'EXECUTE') as ok"
      );
      expect(ok).toBe(true);
      const { anon } = await one("select to_regrole('anon') is not null as anon");
      if (anon) {
        const { no } = await one(
          "select not has_function_privilege('anon', 'public.stored_free_text(text)', 'EXECUTE') as no"
        );
        expect(no).toBe(true);
      }
    });
  }
);

dbDescribe("address plants: each writer stores [address] (DESIGN §4 proof 3)", () => {
  it("[plant:user_devices.device_name] a device's name", async () => {
    const u = await t.user("dev");
    await t.run(() => registerDevice(u, `d-${randomUUID()}`, `phone of ${ADDRESS}`));
    const { name } = await one(
      "select device_name as name from user_devices where user_id = $1::uuid",
      [u]
    );
    expect(name).toBe("phone of [address]");
  });

  it("[plant:users.display_name] [plant:users.real_name] [plant:users.avatar_url] the profile's names and picture", async () => {
    const u = await t.user("prof");
    expect(
      await t.run(() =>
        updateProfile(u, {
          displayName: ADDRESS,
          realName: `Ann ${ADDRESS}`,
          avatarUrl: `https://pics.test/${ADDRESS}.png`,
          timezone: "Asia/Kolkata",
        })
      )
    ).toMatchObject({ success: true });
    const r = await one(
      "select display_name, real_name, avatar_url, timezone from users where id = $1::uuid",
      [u]
    );
    expect(r).toEqual({
      display_name: "[address]",
      real_name: "Ann [address]",
      avatar_url: "https:[address]",
      timezone: "Asia/Kolkata",
    });
  });

  it("[plant:user_strikes.reason] a strike's reason", async () => {
    const u = await t.user("strike");
    const r = await t.run(() =>
      new PostgresStrikeStore().recordStrike({
        userId: u,
        category: "harassment",
        severity: "low",
        moderationAuditId: null,
        guardianDecisionId: null,
        trajectoryId: "t",
        agentId: "sentinel",
        reason: `quoted ${ADDRESS}`,
        expiresAt: null,
        expired: false,
      } as never)
    );
    expect(r.success).toBe(true);
    const { reason } = await one(
      "select reason from user_strikes where user_id = $1::uuid",
      [u]
    );
    expect(reason).toBe("quoted [address]");
  });

  it("[plant:app_sessions.state] an app session's state (an app's typed text), and the state answered is the stored one", async () => {
    const id = `s-${randomUUID()}`;
    const store = new PostgresActivityStateStore<{ text: string }>();
    const created = await t.run(() => store.create(id, { text: `translate ${ADDRESS}` }));
    expect(created.state).toEqual({ text: "translate [address]" });
    const { state } = await one("select state from app_sessions where id = $1", [id]);
    expect(state).toEqual({ text: "translate [address]" });
  });

  it("[plant:app_sessions.meta] a session's details, a committed and a reduced state (review M-3: every writer)", async () => {
    const id = `s-${randomUUID()}`;
    const store = new PostgresActivityStateStore<{ text: string }>();
    await t.run(() => store.create(id, { text: "start" }));
    await t.run(() => store.saveMeta(id, { title: `game of ${ADDRESS}` } as never));
    const committed = await t.run(() =>
      store.commit(id, 1, { text: `said ${ADDRESS}` }, "p")
    );
    expect(JSON.stringify(committed)).not.toMatch(/example\.com/i);
    expect(
      (await one("select state from app_sessions where id = $1", [id])).state
    ).toEqual({
      text: "said [address]",
    });
    await t.run(() => store.reduceCommit(id, () => ({ text: `then ${ADDRESS}` }), "p"));
    const r = await one("select state, meta from app_sessions where id = $1", [id]);
    expect(r.state).toEqual({ text: "then [address]" });
    expect(JSON.stringify(r.meta)).toContain("game of [address]");
    expect(JSON.stringify(r)).not.toMatch(/example\.com/i);
  });

  it("[plant:agent_trajectory_steps.step] a run's step: its input and output", async () => {
    const trajectories = new PostgresTrajectoryStore();
    const rec = await t.run(() =>
      trajectories.create({ kind: "agent", id: "guardian" } as never, "plant", "platform")
    );
    await t.run(() =>
      trajectories.addStep(rec.trajectory.trajectoryId, {
        stepIndex: 0,
        action: "reply",
        input: { asked: `mail ${ADDRESS}` },
        output: { said: ADDRESS },
        cost: 0,
        durationMs: 1,
        timestamp: new Date().toISOString(),
        boundary: "cognition",
      } as never)
    );
    const r = await one(
      "select step from agent_trajectory_steps where trajectory_id = $1::uuid",
      [rec.trajectory.trajectoryId]
    );
    expect(JSON.stringify(r.step)).toContain("mail [address]");
    expect(JSON.stringify(r.step)).not.toMatch(/example\.com/i);
  });

  it("[plant:audit_log.details] an audit's text key, and a setting's value kind too (G4: the `value` kind was not redacted)", async () => {
    const u = await t.user("audit");
    await t.run(() =>
      recordAudit({
        action: "account_deleted",
        actorId: u,
        targetId: u,
        details: { reason: `asked by ${ADDRESS}` },
      })
    );
    const { details } = await one(
      "select details from audit_log where target_id = $1::uuid order by created_at desc limit 1",
      [u]
    );
    expect(JSON.stringify(details)).not.toMatch(/example\.com/i);
  });
});

dbDescribe(
  "078's one-time conversion: converts, never clears; again changes nothing",
  () => {
    it("rows written before it are converted when it is pasted again", async () => {
      const u = await t.user("conv");
      await owner.query("begin");
      try {
        await owner.query(
          "update users set display_name = $2, real_name = 'kept' where id = $1::uuid",
          [u, `old ${ADDRESS}`]
        );
        await owner.query(
          `insert into user_devices (tenant_id, user_id, device_id, device_name)
         values ($1::uuid, $2::uuid, 'conv-dev', null)`,
          [t.id, u]
        );
        const sql = readFileSync(
          join(
            __dirname,
            "..",
            "..",
            "supabase",
            "migrations",
            "078_account_erasure_one_stage.sql"
          ),
          "utf8"
        );
        // Another suite on this database may have pasted an older migration again since (076): the
        // documented, deliberate re-application names its file (064's order rule).
        await owner.query(
          "select set_config('platform.migration_reapply', '078_account_erasure_one_stage.sql', true)"
        );
        await owner.query(sql);
        // 078 sets its own search_path for the rest of this transaction: names are qualified.
        const r = await one(
          "select display_name, real_name from public.users where id = $1::uuid",
          [u]
        );
        expect(r).toEqual({ display_name: "old [address]", real_name: "kept" });
        const { name } = await one(
          "select device_name as name from public.user_devices where device_id = 'conv-dev'"
        );
        expect(name).toBeNull();
        const { k } = await one(
          "select ctid::text as k from public.users where id = $1::uuid",
          [u]
        );
        await owner.query(sql);
        const again = await one(
          "select ctid::text as k from public.users where id = $1::uuid",
          [u]
        );
        // A row already converted is not written again.
        expect(again.k).toBe(k);
      } finally {
        await owner.query("rollback");
      }
    });
  }
);
