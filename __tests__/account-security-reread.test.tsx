/** @jest-environment jsdom */
/**
 * __tests__/account-security-reread.test.tsx — the account page reads how the account signs in
 * again when two-step verification is turned on or off, and both sections follow it (TASK-232;
 * reviews A-1, A-2, B-2, B-10, R2-A N-1, R2-B M-2)
 *
 * app/account/AccountClient.tsx owns the page's one read of GET /api/account/security and hands
 * it to "Sign-in and security" (controlled: `read` and `onReload`) and to the deletion dialog.
 * After a change of two-step verification the section asks the page to read again (`onReload`):
 * a second GET, the section showing the new state, and the deletion dialog asking for what the
 * account now needs — before any server refusal. Round 2 had no test of this half: a no-op
 * `onReload` passed every suite (both reviews' mutant). Every answer is the route's own
 * (__tests__/fixtures/route-responses.json).
 *
 * hostile:role n/a: the page's own account; the routes check permissions
 * hostile:self n/a: the page sends no account id
 * hostile:store-down n/a: a failed read is account-security.test.tsx's and your-data-delete's
 * hostile:id-spelling n/a: no id is read or sent
 */
import React from "react";
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { routeAnswer, type RouteFixtureName } from "@/__tests__/fixtures/route-responses";
import { renderMessage } from "@/platform/errors/messages";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  usePathname: () => "/account",
}));
jest.mock("@/platform/auth/context", () => ({
  ...jest.requireActual("@/platform/auth/context"),
  useAuth: () => ({
    user: { email: "me@example.test" },
    isLoading: false,
    isAuthenticated: true,
    isGuest: false,
    signOut: jest.fn(),
    signOutEverywhere: jest.fn(),
  }),
  noteCsrfToken: jest.fn(),
}));

import AccountClient from "@/app/account/AccountClient";

const sec = (key: string) => renderMessage(`screens.account.security.${key}`);
const data = (key: string) => renderMessage(`screens.account.data.${key}`);

const ON = "GET /api/account/security — signed in, two-step verification on";
const OFF = "GET /api/account/security — signed in, two-step verification off";

type Call = { url: string; method: string };
const calls: Call[] = [];
let answers = new Map<string, RouteFixtureName>();

function routes(map: Record<string, RouteFixtureName>) {
  answers = new Map(Object.entries(map));
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url: String(url), method });
    const name = answers.get(`${method} ${url}`);
    if (!name) throw new Error(`no answer for ${method} ${url}`);
    const [status, body] = routeAnswer(name);
    return {
      ok: status < 300,
      status,
      json: async () => body,
      headers: new Headers(),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

const securityReads = () =>
  calls.filter((c) => c.method === "GET" && c.url === "/api/account/security").length;

beforeEach(() => {
  calls.length = 0;
});

async function page(): Promise<{ security: HTMLElement; yours: HTMLElement }> {
  render(<AccountClient />);
  const security = screen.getByRole("region", { name: sec("title") });
  const yours = screen.getByRole("region", { name: data("title") });
  await within(security).findByTestId("mfa-state");
  return { security, yours };
}

/** The deletion dialog opened and closed again: whether it asks for the code. */
function deletionAsksForCode(yours: HTMLElement): boolean {
  fireEvent.click(within(yours).getByRole("button", { name: data("delete") }));
  const dialog = within(yours).getByRole("alertdialog");
  const asks = within(dialog).queryByLabelText(data("delete_code")) !== null;
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  return asks;
}

describe("two-step verification changed on the page: read again, both sections follow (M-2)", () => {
  it("on → off: a second read; the section says off; the deletion no longer asks for a code", async () => {
    routes({
      "GET /api/account/security": ON,
      "GET /api/moderation/appeals": "GET /api/moderation/appeals — none",
      "POST /api/auth/mfa/disable": "POST /api/auth/mfa/disable — turned off",
    });
    const { security, yours } = await page();
    expect(within(security).getByTestId("mfa-state")).toHaveTextContent(sec("mfa_is_on"));
    expect(deletionAsksForCode(yours)).toBe(true);
    expect(securityReads()).toBe(1);

    fireEvent.click(within(security).getByRole("button", { name: sec("mfa_turn_off") }));
    const dialog = within(security).getByRole("alertdialog");
    fireEvent.change(within(dialog).getByLabelText(sec("step_up_password")), {
      target: { value: "pw" },
    });
    fireEvent.change(within(dialog).getByLabelText(sec("step_up_code")), {
      target: { value: "123456" },
    });
    // From now on the account reads as off.
    answers.set("GET /api/account/security", OFF);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: sec("mfa_turn_off") }));
    });

    await waitFor(() => expect(securityReads()).toBe(2));
    await waitFor(() =>
      expect(within(security).getByTestId("mfa-state")).toHaveTextContent(
        sec("mfa_is_off")
      )
    );
    expect(deletionAsksForCode(yours)).toBe(false);
  });

  it("off → on (read as on now): a second read; the deletion asks for the code without a refusal first", async () => {
    routes({
      "GET /api/account/security": OFF,
      "GET /api/moderation/appeals": "GET /api/moderation/appeals — none",
      "POST /api/auth/mfa/setup": "POST /api/auth/mfa/setup — the secret and its URI",
      "POST /api/auth/mfa/verify": "POST /api/auth/mfa/verify — enabled",
    });
    const { security, yours } = await page();
    expect(deletionAsksForCode(yours)).toBe(false);
    await act(async () => {
      fireEvent.click(within(security).getByRole("button", { name: sec("mfa_turn_on") }));
    });
    const form = await within(security).findByRole("form", {
      name: sec("mfa_code_form"),
    });
    fireEvent.change(within(form).getByLabelText(sec("code_label")), {
      target: { value: "123456" },
    });
    answers.set("GET /api/account/security", ON);
    await act(async () => {
      fireEvent.click(within(form).getByRole("button", { name: sec("mfa_confirm") }));
    });

    await waitFor(() => expect(securityReads()).toBe(2));
    await waitFor(() =>
      expect(within(security).getByTestId("mfa-state")).toHaveTextContent(
        sec("mfa_is_on")
      )
    );
    expect(deletionAsksForCode(yours)).toBe(true);
    // Nothing was sent to the deletion route: the dialog knew before asking the server.
    expect(calls.some((c) => c.url === "/api/account/delete")).toBe(false);
  });
});
