/**
 * @jest-environment node
 */
/**
 * __tests__/db/social-free-text.db.test.ts — the social module stores no address in free text, on a
 * real database (platform TASK-231, ADR-060 E4; DESIGN §4 proof 3): a group's name, description and
 * details typed with an address are stored with `[address]`.
 */

jest.mock("@/lib/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { Client } from "pg";
import { PostgresSocialStore } from "@/platform/social/postgres-social-store";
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

dbDescribe("the social module's address plants store [address]", () => {
  it("[plant:groups.name] [plant:groups.description] [plant:groups.metadata] a group's name, description and details", async () => {
    const u = await t.user("group");
    const r = await t.run(() =>
      new PostgresSocialStore().createGroup({
        name: `Friends of ${ADDRESS}`,
        description: `ask ${ADDRESS}`,
        ownerId: u,
        metadata: { contact: ADDRESS, size: 3 },
      })
    );
    expect(r.success).toBe(true);
    const g = await one(
      "select name, description, metadata from groups where owner_id = $1::uuid",
      [u]
    );
    expect(g).toEqual({
      name: "Friends of [address]",
      description: "ask [address]",
      metadata: { contact: "[address]", size: 3 },
    });
  });
});
