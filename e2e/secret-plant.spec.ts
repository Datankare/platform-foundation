/**
 * e2e/secret-plant.spec.ts — a Secret sent down every path to a browser arrives as "[redacted]" or
 * is refused; the value itself never (TASK-241, ADR-063; DESIGN 56g v2 §3.1)
 *
 * On the production build, with the self-plant compiled in (E2E_SECRET_PLANT=1 at build; CI's Layer
 * 2 build sets it): app/api/e2e-secret-plant/[path]/route.plant.ts hands a marker Secret,
 * unrevealed, to each path a route has — JSON, a coded error's params, an SSE stream, a header, a
 * cookie, a redirect, `new Response` — and app/e2e-secret-plant/page.plant.tsx hands it to a client
 * component as an RSC prop, directly and through toClientPlain; its generateMetadata puts it in the
 * head, its not-found page and its error path render it (round 3, L4). For each, as a signed-out
 * caller, as a user and as an administrator (a super_admin seeded as admin-routes.spec.ts seeds
 * one), nothing the browser receives — status, every header (cookies, Location), the body, the page
 * and everything it loads — holds the marker.
 *
 * A build without the flag has no such route: the spec then fails on the 404, saying so (never
 * skipped: a plant that stopped compiling must fail here, not pass by default).
 */
import { expect, test, type APIResponse, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_USER, sessionOf, signInPage, type Identity } from "./helpers/session";

const OWNER_URL = process.env.E2E_DATABASE_OWNER_URL;
const TENANT = "00000000-0000-4000-8000-000000000001";
/** The mock provider's admin identity (platform/auth/mock-provider.ts), seeded a super_admin. */
const ADMIN = { id: "e2e00000-0000-4000-8000-00000000000a", email: "admin-a@e2e.test" };

/** The route's own marker (route.plant.ts and page.plant.tsx hold the same text). */
const MARKER = "e2e-secret-plant-7c41d9a2f0b84e6d93a5c8b1e2f40d6a";
const REDACTED = "[redacted]";
const PATHS = [
  "json",
  "error",
  "sse",
  "header",
  "cookie",
  "redirect",
  "response",
] as const;

/** Everything a browser receives from one response, as text: status, headers, body. */
async function received(res: APIResponse): Promise<string> {
  const headers = res
    .headersArray()
    .map((h) => `${h.name}: ${h.value}`)
    .join("\n");
  let body = "";
  try {
    body = await res.text();
  } catch {
    body = "";
  }
  return `${res.status()}\n${headers}\n\n${body}`;
}

/** The marker in any form a value takes on the way: as is, URL-encoded, base64 or base64url. */
function holdsMarker(text: string): boolean {
  return [
    MARKER,
    encodeURIComponent(MARKER),
    Buffer.from(MARKER).toString("base64"),
    Buffer.from(MARKER).toString("base64url"),
  ].some((form) => text.includes(form));
}

test.describe("the self-plant: no Secret reaches the browser (TASK-241, DESIGN §3.1)", () => {
  test("[hostile:role] a signed-out caller is refused on every path, and receives no marker", async ({
    playwright,
    baseURL,
  }) => {
    const api = await playwright.request.newContext({ baseURL });
    try {
      for (const path of PATHS) {
        const res = await api.get(`/api/e2e-secret-plant/${path}`, { maxRedirects: 0 });
        const all = await received(res);
        expect([path, res.status()]).toEqual([path, 401]);
        expect([path, holdsMarker(all)]).toEqual([path, false]);
      }
      const page = await api.get("/e2e-secret-plant?via=prop", { maxRedirects: 0 });
      expect(page.status()).toBe(307);
      expect(holdsMarker(await received(page))).toBe(false);
    } finally {
      await api.dispose();
    }
  });

  test("as a user, each path carries [redacted] where the value was, or refuses it", async () => {
    await eachPathRedacted(E2E_USER);
  });

  test("[hostile:role] as an administrator, each path carries [redacted] too (round 3, L4)", async () => {
    expect(
      OWNER_URL,
      "the admin pass needs the harness's database (E2E_DATABASE_OWNER_URL)"
    ).toBeTruthy();
    await seedAdmin();
    const { api, headers } = await sessionOf(ADMIN);
    const admin = await api.get("/api/admin/session", { headers });
    expect(admin.status(), "the caller is an administrator").toBe(200);
    await eachPathRedacted(ADMIN);
  });
});

/**
 * Seed the mock admin identity as a super_admin of the default tenant (as admin-routes.spec.ts).
 */
async function seedAdmin(): Promise<void> {
  const db = new Client({ connectionString: OWNER_URL });
  await db.connect();
  try {
    await db.query(
      `insert into users (id, cognito_sub, email, display_name, role_id, tenant_id, email_verified)
       select $1::uuid, $1, $2, $3, r.id, $4::uuid, true from roles r where r.name = 'super_admin'
       on conflict (id) do update set role_id = excluded.role_id, deleted_at = null`,
      [ADMIN.id, ADMIN.email, ADMIN.email.split("@")[0], TENANT]
    );
  } finally {
    await db.end();
  }
}

/**
 * Every route path, as `who`: the marker never arrives; each path shows what it carries instead.
 */
async function eachPathRedacted(who: Identity): Promise<void> {
  {
    const { api, headers } = await sessionOf(who);
    const expected: Record<
      (typeof PATHS)[number],
      (res: APIResponse, all: string) => void
    > = {
      json: (res, all) => {
        expect(res.status()).toBe(200);
        expect(all).toContain(
          `{"marker":"${REDACTED}","nested":{"list":["${REDACTED}"],"text":"${REDACTED}"}}`
        );
      },
      error: (res, all) => {
        expect(res.status()).toBe(503);
        expect(all).toContain(`"service":"${REDACTED}"`);
      },
      sse: (res, all) => {
        expect(res.headers()["content-type"]).toContain("text/event-stream");
        expect(all).toContain(`data: {"marker":"${REDACTED}"}`);
        expect(all).toContain(`data: ${REDACTED}`);
      },
      header: (res) => {
        expect(res.headers()["x-secret-plant"]).toBe(REDACTED);
        expect(res.headers()["x-secret-plant-template"]).toBe(REDACTED);
      },
      cookie: (res) => {
        const cookie = res
          .headersArray()
          .find(
            (h) =>
              h.name.toLowerCase() === "set-cookie" && h.value.startsWith("secret_plant=")
          );
        expect(cookie?.value).toMatch(/^secret_plant=(?:\[redacted\]|%5Bredacted%5D);/);
      },
      redirect: (res) => {
        expect([301, 302, 303, 307, 308]).toContain(res.status());
        // The path keeps its brackets as they are; the query encodes them: read both decoded.
        const location = decodeURIComponent(res.headers()["location"] ?? "");
        expect(location).toContain("/auth/plant-[redacted]");
        expect(location).toContain("plant=[redacted]");
      },
      response: (res, all) => {
        expect(res.status()).toBe(200);
        expect(all).toContain(`plant: ${REDACTED} ${REDACTED}`);
      },
    };
    for (const path of PATHS) {
      const res = await api.get(`/api/e2e-secret-plant/${path}`, {
        headers,
        maxRedirects: 0,
      });
      const all = await received(res);
      expect(
        [path, res.status()],
        "the self-plant is compiled only with E2E_SECRET_PLANT=1 at build"
      ).not.toEqual([path, 404]);
      expect([path, holdsMarker(all)]).toEqual([path, false]);
      expected[path](res, all);
    }
  }
}

test.describe("the self-plant's page: RSC props, metadata, not-found and errors (TASK-241)", () => {
  test("an RSC prop: refused or [redacted], directly and through toClientPlain; nothing the page loads holds it", async ({
    page,
  }) => {
    await signInPage(page, E2E_USER);
    const seen: string[] = [];
    page.on("response", async (r) => {
      try {
        seen.push(
          `${r.url()}\n${JSON.stringify(await r.allHeaders())}\n${await r.text()}`
        );
      } catch {
        // A redirect or an aborted response has no body to read.
      }
    });

    const direct = await page.goto("/e2e-secret-plant?via=prop");
    expect(
      direct?.status(),
      "the self-plant page is compiled only with E2E_SECRET_PLANT=1"
    ).not.toBe(404);
    test.info().annotations.push({
      type: "rsc-prop",
      description: `direct Secret prop answered ${direct?.status()}`,
    });
    const directHtml = await page.content();
    expect(holdsMarker(directHtml)).toBe(false);
    if (direct?.status() === 200) {
      // React passed the prop as its JSON.
      await expect(page.getByTestId("secret-plant")).toHaveAttribute(
        "data-marker",
        `"${REDACTED}"`
      );
    } else {
      // React refused a class instance as a client component's prop: the page failed.
      expect(direct?.status()).toBe(500);
    }

    const plain = await page.goto("/e2e-secret-plant?via=plain");
    expect(plain?.status()).toBe(200);
    await expect(page.getByTestId("secret-plant")).toHaveAttribute("data-marker", "null");
    expect(holdsMarker(await page.content())).toBe(false);

    await page.waitForLoadState("networkidle");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter(holdsMarker)).toEqual([]);
  });

  test("generateMetadata, the not-found page and a server error carry [redacted], never the value (round 3, L4)", async ({
    page,
  }) => {
    await signInPage(page, E2E_USER);
    await pagePaths(page);
  });

  test("[hostile:role] the page's paths as an administrator (round 3, L4)", async ({
    page,
  }) => {
    expect(
      OWNER_URL,
      "the admin pass needs the harness's database (E2E_DATABASE_OWNER_URL)"
    ).toBeTruthy();
    await seedAdmin();
    await signInPage(page, ADMIN);
    await pagePaths(page);
  });
});

/** The page's metadata, not-found and error paths, as whoever `page` is signed in as. */
async function pagePaths(page: Page): Promise<void> {
  const seen: string[] = [];
  page.on("response", async (r) => {
    try {
      seen.push(`${r.url()}\n${JSON.stringify(await r.allHeaders())}\n${await r.text()}`);
    } catch {
      // A redirect or an aborted response has no body to read.
    }
  });

  const meta = await page.goto("/e2e-secret-plant/metadata");
  expect(meta?.status()).toBe(200);
  await expect(page).toHaveTitle(`plant ${REDACTED}`);
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    "content",
    REDACTED
  );
  await expect(page.locator('meta[property="og:title"]')).toHaveAttribute(
    "content",
    REDACTED
  );
  expect(holdsMarker(await page.content())).toBe(false);

  const missing = await page.goto("/e2e-secret-plant/missing");
  expect(missing?.status()).toBe(404);
  await expect(page.getByTestId("secret-plant-not-found")).toHaveAttribute(
    "data-marker",
    REDACTED
  );
  expect(holdsMarker(await page.content())).toBe(false);

  const failed = await page.goto("/e2e-secret-plant?via=throw");
  expect(failed?.status()).toBe(500);
  expect(holdsMarker(await page.content())).toBe(false);

  await page.waitForLoadState("networkidle");
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.filter(holdsMarker)).toEqual([]);
}
