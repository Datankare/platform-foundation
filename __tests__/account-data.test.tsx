/** @jest-environment jsdom */
/**
 * __tests__/account-data.test.tsx — a copy of your data, from the account page (TASK-225, E-126)
 *
 * components/account/YourData.tsx's copy, answered with the route's own answers
 * (__tests__/fixtures/route-responses.json): the copy is saved only when it arrived whole, and a
 * refusal saves nothing and says why. Nothing is put in the browser's storage. Deleting the
 * account is __tests__/your-data-delete.test.tsx (TASK-232).
 *
 * hostile:role n/a: the routes check the account's own permission (their tests); the page shows
 *   their refusal
 * hostile:self n/a: every call is the session's own account; the page sends no account id
 * hostile:store-down the export refused (too large): said, and nothing saved
 * hostile:id-spelling n/a: no id is read or sent
 */
import React from "react";
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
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
}));

import YourData, { wholeExport } from "@/components/account/YourData";

const t = (key: string, values?: Record<string, string>) =>
  renderMessage(`screens.account.data.${key}`, values);

type Call = { url: string; method: string; body: unknown };
const calls: Call[] = [];

const answers = new Map<string, RouteFixtureName>();
/** fetch answered by route with its own fixture; the export's body as the file the route sends. */
function routes(map: Record<string, RouteFixtureName>, exportCut = false) {
  answers.clear();
  for (const [k, v] of Object.entries(map)) answers.set(k, v);
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({
      url: String(url),
      method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const name = answers.get(`${method} ${url}`);
    if (!name) throw new Error(`no answer for ${method} ${url}`);
    const [status, body] = routeAnswer(name);
    const text = JSON.stringify(body);
    const sent = exportCut ? text.slice(0, -5) : text;
    return {
      ok: status < 300,
      status,
      json: async () => body,
      headers: new Headers({
        "content-disposition": 'attachment; filename="my-data.json"',
      }),
      blob: async () => new Blob([sent], { type: "application/json" }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

const saved: string[] = [];
beforeEach(() => {
  calls.length = 0;
  saved.length = 0;
  URL.createObjectURL = jest.fn(() => "blob:copy");
  URL.revokeObjectURL = jest.fn();
  jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    saved.push(this.download);
  });
});
afterEach(() => jest.restoreAllMocks());

describe("a copy of your data (E-126)", () => {
  it("downloaded whole: saved under the route's name, and said", async () => {
    routes({ "GET /api/account/export": "GET /api/account/export — the copy" });
    render(<YourData email="me@example.test" onDeleted={jest.fn()} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t("export") }));
    });
    expect(
      await screen.findByText(t("export_done", { file: "my-data.json" }))
    ).toBeInTheDocument();
    expect(saved).toEqual(["my-data.json"]);
  });

  it("refused (too large): said in the route's words, nothing saved", async () => {
    routes({
      "GET /api/account/export": "GET /api/account/export — refused (too large)",
    });
    render(<YourData email="me@example.test" onDeleted={jest.fn()} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t("export") }));
    });
    expect(
      await screen.findByText(/more than one download can carry/)
    ).toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  it("a file that stopped part-way is never saved as if whole", async () => {
    routes({ "GET /api/account/export": "GET /api/account/export — the copy" }, true);
    render(<YourData email="me@example.test" onDeleted={jest.fn()} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t("export") }));
    });
    // Said as not done (no answer that was whole), and nothing saved.
    expect(await screen.findByText("Not done")).toBeInTheDocument();
    expect(saved).toEqual([]);
    expect(screen.queryByText(t("export_done", { file: "my-data.json" }))).toBeNull();
    expect(wholeExport('{"a":1}\n')).toBe(true);
    expect(wholeExport('{"a":')).toBe(false);
  });

  it("nothing is kept in the browser's storage", async () => {
    const before = { local: localStorage.length, session: sessionStorage.length };
    routes({ "GET /api/account/export": "GET /api/account/export — the copy" });
    render(<YourData email="me@example.test" onDeleted={jest.fn()} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t("export") }));
    });
    await screen.findByText(t("export_done", { file: "my-data.json" }));
    expect(localStorage.length).toBe(before.local);
    expect(sessionStorage.length).toBe(before.session);
  });
});
