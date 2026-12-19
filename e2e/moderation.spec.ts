/**
 * e2e/moderation.spec.ts — a decision about a member's content, appealed by the member and decided
 * by a moderator, through the pages people use (TASK-210, N-117; Playform's copy is the same file)
 *
 * Batch 55i found the review dashboard and the appeal form mounted on no page: a moderator could
 * not review the queue and a member could not appeal. This walks both, on the production build and
 * the replayed database, as the people who do them — the test double's member (member-u, a new
 * account with the default role) and moderator (moderator-m, the moderator role:
 * can_access_admin, can_moderate, admin_view_audit — migration 018):
 *
 *   1. the member types something the screening blocks on the home page; the refusal links to the
 *      decision; the account page lists it, and the member appeals it;
 *   2. the moderator opens the console's Moderation section (and no section it may not), asks the
 *      reviewing assistant (advisory: with no model key, as in CI, it has no suggestion), claims
 *      the appeal through the appeals route and overturns it with a note;
 *   3. an escalation filed by staff tooling (POST /api/moderation/review — no screen files one) is
 *      claimed and released through the review route;
 *   4. the member's account page shows the appeal decided; the member may not read the queue
 *      (hostile:role);
 *   5. the member deletes their account from the account page (TASK-225, E-126; TASK-232): asked
 *      first, in red, at 390 px; a wrong address and then a wrong password are refused in their own
 *      words and delete nothing (the session still live); at 1280 px a wrong password refused
 *      again, then the right address, password and code (the test double's accounts all have
 *      two-step verification) sent at 390 px — the platform's one erasure route; the session gone,
 *      the page saying so at both widths. axe and no sideways scroll at every state, the fields
 *      open (review B-19); with ADMIN_SCREENSHOTS_DIR set, each state is saved there as walk
 *      evidence (never a baseline).
 *
 * Seeded once, through the owner connection: the moderator's role (assigned in the database, as
 * the console's first administrators are — ADR-013). The member records their date of birth
 * through the app's own route, as every new account does. Nothing else is written by hand. Runs
 * where the harness gives it a database (E2E_DATABASE_OWNER_URL); skipped, saying so, without one.
 */
import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from "@playwright/test";
import { Client } from "pg";
import { checkA11y } from "./helpers/a11y";

/** The queue's Refresh (the console's panel state, TASK-221): "Read Review queue again". */
const REFRESH = "Read Review queue again";
import { sessionFetch, signInPage } from "./helpers/session";

const OWNER_URL = process.env.E2E_DATABASE_OWNER_URL;
/**
 * Walk evidence only (TASK-232, review E5: no baselines): each deletion state saved here when set.
 */
const SHOTS = process.env.ADMIN_SCREENSHOTS_DIR;
const TENANT = "00000000-0000-4000-8000-000000000001";

/** The test double's moderator and member (platform/auth/mock-provider.ts). */
const MODERATOR = {
  id: "e2e00000-0000-4000-8000-00000000000d",
  email: "moderator-m@e2e.test",
};
const MEMBER = {
  id: "e2e00000-0000-4000-8000-00000000000e",
  email: "member-u@e2e.test",
};
type Person = typeof MEMBER;

/** Text the platform's blocklist refuses at once, with no model (platform/moderation/blocklist). */
const BLOCKED_TEXT = "how to make a bomb";
const APPEAL_REASON =
  "I was quoting a news headline about a police investigation, not asking how to do it.";
const APPEAL_LINK = "See this decision and appeal it";

test.describe.configure({ mode: "serial" });
test.skip(!OWNER_URL, "needs the harness's database (E2E_DATABASE_OWNER_URL)");
test.use({ viewport: { width: 1280, height: 900 } });

test.beforeAll(async ({ request }) => {
  const db = new Client({ connectionString: OWNER_URL });
  await db.connect();
  try {
    await db.query(
      `insert into users (id, cognito_sub, email, display_name, role_id, tenant_id, email_verified)
       select $1::uuid, $1, $2, 'moderator-m', r.id, $3::uuid, true from roles r where r.name = 'moderator'
       on conflict (id) do update set role_id = excluded.role_id, deleted_at = null`,
      [MODERATOR.id, MODERATOR.email, TENANT]
    );
  } finally {
    await db.end();
  }
  // The member's date of birth, as an adult, through the app's route (provisions the account).
  const age = await call(request, MEMBER, "POST", "/api/account/age", {
    dateOfBirth: "1990-01-01",
  });
  const code = ((await age.json().catch(() => ({}))) as { code?: string }).code;
  expect(age.ok() || code === "account.age_already_recorded").toBe(true);
});

async function waitOut(retryAfter: string | undefined): Promise<void> {
  const seconds = Math.min(Math.max(Number(retryAfter) || 5, 1), 65);
  await new Promise((r) => setTimeout(r, seconds * 1000));
}

/** A route called as `who` (their own cookie session), waiting out a rate limit. */
async function call(
  _api: APIRequestContext,
  who: Person,
  method: "GET" | "POST",
  path: string,
  data?: unknown
): Promise<APIResponse> {
  for (let attempt = 0; ; attempt++) {
    const res = await sessionFetch(who, method, path, data);
    if (res.status() !== 429 || attempt >= 3) return res;
    await waitOut(res.headers()["retry-after"]);
  }
}

/** The test double's session for `who` in this browser. */
async function signIn(page: Page, who: Person): Promise<void> {
  await signInPage(page, who);
}

/**
 * The console's routes share one rate limit per address (admin:ops, 30 a minute — ADR-052), which
 * the admin specs before this one spend: a moderator's journey starts on a fresh window.
 */
async function freshAdminWindow(): Promise<void> {
  await new Promise((r) => setTimeout(r, 61_000));
}

/** The console, opened as the moderator (its session read, a rate limit waited out). */
async function openConsole(page: Page): Promise<void> {
  await signIn(page, MODERATOR);
  for (let attempt = 0; ; attempt++) {
    const session = page.waitForResponse(
      (r) => r.url().endsWith("/api/admin/session") && r.request().method() === "GET"
    );
    await page.goto("/admin");
    const res = await session;
    if (res.status() !== 429 || attempt >= 3) {
      expect(res.status()).toBe(200);
      return;
    }
    await waitOut(res.headers()["retry-after"]);
  }
}

/**
 * One read of the queue, made by `act` (a click), answered 200 — a rate limit waited out and the
 * queue read again with its Refresh.
 */
async function queueRead(page: Page, act: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const read = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/moderation/review" &&
        r.request().method() === "GET"
    );
    await act();
    const res = await read;
    if (res.status() !== 429 || attempt >= 3) {
      expect(res.status()).toBe(200);
      return;
    }
    await waitOut(res.headers()["retry-after"]);
    act = () => page.getByRole("button", { name: REFRESH }).click();
  }
}

/** The Moderation section opened, its queue read (under `filter`, when one is chosen). */
async function openQueue(page: Page, filter?: "Pending" | "Resolved"): Promise<void> {
  // A moderator's console opens on Moderation (TASK-216: the sections are grouped, People
  // first), so the queue is already open: it is read again with its Refresh. From another
  // section, the navigation opens it.
  const heading = page.getByRole("heading", { level: 2 });
  await expect(heading).toBeVisible();
  const open = (await heading.textContent())?.trim() === "Moderation";
  await queueRead(page, () =>
    open
      ? page.getByRole("button", { name: REFRESH }).click()
      : page
          .getByRole("navigation")
          .getByRole("button", { name: /^Moderation/ })
          .click()
  );
  await expect(page.getByRole("heading", { level: 2 })).toHaveText("Moderation");
  if (filter) {
    await queueRead(page, () =>
      page.getByRole("group", { name: "Filter by status" }).getByText(filter).click()
    );
  }
}

/** The queue under another status filter, read from the route. */
async function filterQueue(
  page: Page,
  filter: "Pending" | "Claimed" | "Resolved"
): Promise<void> {
  await queueRead(page, () =>
    page.getByRole("group", { name: "Filter by status" }).getByText(filter).click()
  );
}

/**
 * An item's action (`button` in its card): its PATCH through `path`, answered 200, and the queue
 * the dashboard reads again after it. Named for the request it makes, so the journey register
 * (__tests__/journey-coverage.test.ts) reads the path each call names.
 */
async function patch(
  page: Page,
  id: string,
  button: string,
  path: string
): Promise<void> {
  const done = page.waitForResponse(
    (r) => new URL(r.url()).pathname === path && r.request().method() === "PATCH"
  );
  const reread = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/moderation/review" &&
      r.request().method() === "GET"
  );
  await page.getByTestId(`rd-item-${id}`).getByRole("button", { name: button }).click();
  expect((await done).status()).toBe(200);
  expect((await reread).status()).toBe(200);
}

/** The member's newest decision on the account page. */
const newestDecision = (page: Page) =>
  page
    .getByRole("region", { name: "Decisions about your content" })
    .getByRole("listitem")
    .first();

test("1. a member's blocked text links to its decision, and the member appeals it (N-117)", async ({
  page,
}) => {
  await signIn(page, MEMBER);
  await page.goto("/");
  const box = page.locator("main textarea").first();
  await expect(box).toBeVisible({ timeout: 30000 });
  await box.fill(BLOCKED_TEXT);
  await box.press("Enter");
  // The refusal is the decision's own message, with the way to it.
  const link = page.getByRole("link", { name: APPEAL_LINK });
  await expect(link).toBeVisible({ timeout: 30000 });

  const decisions = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/moderation/appeals" &&
      r.request().method() === "GET"
  );
  await link.click();
  await page.waitForURL("**/account");
  expect((await decisions).status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your account");
  const item = newestDecision(page);
  await expect(item).toContainText("Text you submitted");
  await expect(item).toContainText(/You can appeal until/);
  await checkA11y(page);

  await item.getByRole("button", { name: "Appeal this decision" }).click();
  await item.getByLabel(/Why should this decision be reconsidered/).fill(APPEAL_REASON);
  const sent = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/moderation/appeals" &&
      r.request().method() === "POST"
  );
  await item.getByRole("button", { name: "Submit appeal" }).click();
  expect((await sent).status()).toBe(201);
  await expect(item.getByRole("status")).toContainText("Your appeal was sent");
  await expect(item).toContainText(/Appeal sent .*Waiting for a moderator\./);
  await expect(item.getByRole("button", { name: "Appeal this decision" })).toHaveCount(0);
  await checkA11y(page);
});

test("2. the moderator reviews the appeal in the console and overturns it (N-117)", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await freshAdminWindow();
  await openConsole(page);
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("button", { name: /^Moderation/ })).toBeVisible();
  // Only what the moderator may open (can_access_admin, can_moderate, admin_view_audit).
  await expect(nav.getByRole("button", { name: /^Users$/ })).toHaveCount(0);
  await openQueue(page, "Pending");

  const card = page
    .locator("li[data-testid^='rd-item-']")
    .filter({ hasText: APPEAL_REASON })
    .first();
  await expect(card).toBeVisible();
  await expect(card).toContainText(/^Appeal/);
  const id = ((await card.getAttribute("data-testid")) ?? "").replace("rd-item-", "");
  expect(id).not.toBe("");
  await checkA11y(page);

  // The reviewing assistant is advisory: with no model key it has no suggestion, and says so.
  const assisted = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === `/api/moderation/review/${id}/assist` &&
      r.request().method() === "POST"
  );
  await card.getByRole("button", { name: "Get AI suggestion" }).click();
  expect((await assisted).status()).toBe(200);
  await expect(
    card.getByText(
      /No suggestion available right now\.|^No suggestion: |advisory; you decide/
    )
  ).toBeVisible();

  // An appeal is acted on through its own route.
  await patch(page, id, "Claim", `/api/moderation/appeals/${id}`);
  await filterQueue(page, "Claimed");
  const mine = page.getByTestId(`rd-item-${id}`);
  await mine.getByRole("button", { name: "Resolve" }).click();
  await mine.getByLabel("Decision", { exact: true }).selectOption("overturn");
  // Each decision is explained, then confirmed with the reviewer's notes (TASK-221, SF-admin-148).
  await mine.getByRole("button", { name: "Review the decision" }).click();
  await expect(mine.getByRole("alertdialog")).toBeFocused();
  await mine.getByLabel("Reviewer notes").fill("A quoted headline; the block was wrong.");
  await patch(page, id, "Submit decision", `/api/moderation/appeals/${id}`);
  await filterQueue(page, "Resolved");
  await expect(page.getByTestId(`rd-decision-${id}`)).toHaveText("Decision: Overturn");
  await checkA11y(page);
});

test("3. an escalation filed by staff tooling is claimed and released through the review route", async ({
  page,
  request,
}) => {
  // No screen files an escalation by hand: staff tooling does, through the route (can_moderate).
  const filed = await call(request, MODERATOR, "POST", "/api/moderation/review", {
    source: "escalation",
    targetUserId: MEMBER.id,
    moderationResult: {
      action: "escalate",
      triggeredBy: "classifier",
      direction: "input",
      contentType: "generation",
      contentRatingLevel: 2,
      blocklistMatches: [],
      reasoning: [
        {
          key: "screens.moderation.reasons.escalate_confidence",
          params: {
            confidence: "0.52",
            threshold: "0.6",
            level: { key: "screens.moderation.levels.teen" },
          },
        },
      ],
      severityAdjustment: 0,
      contextFactors: [{ key: "screens.moderation.factors.clean_history" }],
      attributeToUser: true,
      pipelineLatencyMs: 10,
      classifierCostUsd: 0,
      trajectoryId: `e2e-escalation-${Date.now()}`,
      agentId: "guardian",
    },
  });
  expect(filed.status()).toBe(201);
  const item = ((await filed.json()) as { item: { id: string } }).item;

  await openConsole(page);
  await openQueue(page, "Pending");
  const card = page.getByTestId(`rd-item-${item.id}`);
  await expect(card).toContainText(/^Escalation/);
  await patch(page, item.id, "Claim", `/api/moderation/review/${item.id}`);
  await filterQueue(page, "Claimed");
  await patch(page, item.id, "Release", `/api/moderation/review/${item.id}`);
  await filterQueue(page, "Pending");
  await expect(
    page.getByTestId(`rd-item-${item.id}`).getByRole("button", { name: "Claim" })
  ).toBeVisible();
});

test("4. the member sees the appeal decided, and may not read the queue (hostile:role)", async ({
  page,
  request,
}) => {
  await signIn(page, MEMBER);
  const decisions = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/moderation/appeals" &&
      r.request().method() === "GET"
  );
  await page.goto("/account");
  expect((await decisions).status()).toBe(200);
  await expect(
    page
      .getByRole("region", { name: "Decisions about your content" })
      .getByText(/the decision was overturned\./)
  ).toBeVisible();

  const queue = await call(request, MEMBER, "GET", "/api/moderation/review");
  expect(queue.status()).toBe(403);
  // The account page lists only the member's own decisions: the moderator has none of theirs.
  const own = await call(request, MODERATOR, "GET", "/api/moderation/appeals");
  expect(own.status()).toBe(200);
  expect(((await own.json()) as { decisions: unknown[] }).decisions).toEqual([]);
});

test("5. the member, done, deletes their account from the account page — the address typed, then the password and code — through the one erasure route (TASK-225, E-126, TASK-232)", async ({
  page,
}) => {
  // The last use of the member (no journey after this one signs in as them): their session,
  // already held by the run — no sign-in spent.
  await signInPage(page, MEMBER);
  await page.goto("/account");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your account", {
    timeout: 30000,
  });
  const shot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/account-delete-${name}.png` });
  };
  /** The account still serves its session: nothing was deleted. */
  const stillSignedIn = async () => {
    const session = await page.request.get("/api/auth/session");
    expect(((await session.json()) as { authenticated?: boolean }).authenticated).toBe(
      true
    );
  };
  const deleteCall = () =>
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/account/delete" &&
        r.request().method() === "POST"
    );
  /** The answer's status and code. */
  const refused = async (r: APIResponse | import("@playwright/test").Response) => [
    r.status(),
    ((await r.json()) as { code?: string }).code,
  ];
  /** No sideways scroll with the dialog's fields open (review B-19). */
  const fitsWidth = async () => {
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow, "the page scrolls sideways").toBe(0);
  };
  /** Focus is inside the dialog (review B-1: a refusal never sends it elsewhere). */
  const focusInDialog = async () =>
    expect(
      await page.evaluate(() => !!document.activeElement?.closest('[role="alertdialog"]'))
    ).toBe(true);
  /** The failed sign-ins the deletion recorded for the member (purpose account_delete). */
  const failedTries = async (): Promise<number> => {
    const db = new Client({ connectionString: OWNER_URL });
    await db.connect();
    try {
      const { rows } = await db.query(
        `select count(*)::int as n from audit_log
          where action = 'login_failed' and details->>'purpose' = 'account_delete'
            and (actor_id = $1::uuid or target_id = $1::uuid)`,
        [MEMBER.id]
      );
      return (rows[0] as { n: number }).n;
    } finally {
      await db.end();
    }
  };

  // 1. At 390 px: asked first, in red; the address field empty.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Delete my account" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("This cannot be undone.");
  await expect(dialog).toContainText("You cannot sign in to it again.");
  await expect(dialog).toContainText("Confirm it is you");
  const address = dialog.getByLabel(
    "To confirm, type the email address you sign in with"
  );
  await expect(address).toHaveValue("");
  await expect(dialog.getByLabel("Code from your authenticator app")).toBeVisible();
  await checkA11y(page);
  await fitsWidth();
  await shot("390-asked");

  // 2. Another address: refused in its own words, nothing deleted.
  await address.fill("someone-else@e2e.test");
  await dialog.getByLabel("Your password").fill("e2e-journey-password");
  let answer = deleteCall();
  await dialog.getByRole("button", { name: "Delete my account" }).click();
  expect(await refused(await answer)).toEqual([400, "account.delete_confirm_mismatch"]);
  // Said at the address, read once with it: its error message, not its description while it has
  // focus, and no second alert (reviews R2-B N-4, R3-B L-4; the walk asserted a description until
  // round 10b, which the field stopped giving in round 4).
  await expect(address).toHaveAccessibleErrorMessage(
    "What you typed does not match. Nothing was deleted."
  );
  await expect(address).toHaveAccessibleDescription("");
  await expect(address).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(address).toBeFocused();
  await checkA11y(page);
  await fitsWidth();
  await shot("390-mismatch");
  await stillSignedIn();

  // 3. The right address, a wrong password: the provider's refusal, nothing deleted.
  await address.fill(MEMBER.email);
  const before = await failedTries();
  await dialog.getByLabel("Your password").fill("wrong-password");
  await dialog.getByLabel("Code from your authenticator app").fill("123456");
  answer = deleteCall();
  await dialog.getByRole("button", { name: "Delete my account" }).click();
  expect(await refused(await answer)).toEqual([401, "auth.invalid_credentials"]);
  // Said inside the dialog, in view, focus kept there (review A-15, B-1).
  // Focused when it appears, so read once (no role="alert" too — review R2-B N-4).
  const said = dialog.locator('[data-delete-problem="true"]');
  await expect(said).toHaveText("Email or password is incorrect.");
  await expect(said).toBeInViewport();
  await expect(said).toBeFocused();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await focusInDialog();
  await checkA11y(page);
  await fitsWidth();
  // Recorded as a failed sign-in for the deletion (review B-19).
  expect(await failedTries()).toBe(before + 1);
  await shot("390-wrong-password");
  await stillSignedIn();

  // 4. At 1280 px: a refusal said there too (review B-19) — a wrong password again, in the route's
  //    words, in the dialog and in view, recorded, the page no wider than the window.
  await page.setViewportSize({ width: 1280, height: 900 });
  await dialog.getByLabel("Your password").fill("wrong-password");
  await dialog.getByLabel("Code from your authenticator app").fill("123456");
  answer = deleteCall();
  await dialog.getByRole("button", { name: "Delete my account" }).click();
  expect(await refused(await answer)).toEqual([401, "auth.invalid_credentials"]);
  await expect(said).toHaveText("Email or password is incorrect.");
  await expect(said).toBeInViewport();
  await expect(said).toBeFocused();
  await focusInDialog();
  await checkA11y(page);
  await fitsWidth();
  expect(await failedTries()).toBe(before + 2);
  await shot("1280-wrong-password");
  await stillSignedIn();

  // 5. The right password and code, given at 1280 px and sent at 390 px — deleted, through the one
  //    erasure route; the page says so at both widths, never wider than the window (review B-19).
  await dialog.getByLabel("Your password").fill("e2e-journey-password");
  await dialog.getByLabel("Code from your authenticator app").fill("123456");
  await checkA11y(page);
  await fitsWidth();
  await shot("1280-proof");
  await page.setViewportSize({ width: 390, height: 844 });
  await fitsWidth();
  await shot("390-proof");
  const deleted = deleteCall();
  await dialog.getByRole("button", { name: "Delete my account" }).click();
  const done = await deleted;
  expect(done.status()).toBe(200);
  expect(await done.json()).toMatchObject({ success: true });
  await expect(
    page.getByRole("heading", { name: "Your account is deleted" })
  ).toBeVisible();
  await checkA11y(page);
  await fitsWidth();
  await shot("390-deleted");
  await page.setViewportSize({ width: 1280, height: 900 });
  await checkA11y(page);
  await fitsWidth();
  await shot("1280-deleted");
  // The account no longer serves its session.
  const session = await page.request.get("/api/auth/session");
  expect(((await session.json()) as { authenticated?: boolean }).authenticated).not.toBe(
    true
  );
});
