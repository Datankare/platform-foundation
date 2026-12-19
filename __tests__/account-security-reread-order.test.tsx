/** @jest-environment jsdom */
/**
 * __tests__/account-security-reread-order.test.tsx — of two reads of how the account signs in,
 * the page shows the latest one's answer, whatever order they answer in (TASK-232; review R2-A
 * N-11, R2-B N-6)
 *
 * app/account/AccountClient.tsx numbers each read: an answer is kept only while its read is the
 * latest. The section is a stand-in here that asks for two reads at once (as two quick changes of
 * two-step verification would); the first read answers last. Without the numbering the older
 * answer would be the one shown, and the deletion dialog would ask for what the account no longer
 * needs.
 *
 * hostile:role n/a: the page's own account
 * hostile:self n/a: no account id is sent
 * hostile:store-down n/a: account-security.test.tsx
 * hostile:id-spelling n/a: no id
 */
import React from "react";
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { routeAnswer } from "@/__tests__/fixtures/route-responses";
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
// The section: a stand-in that asks the page for two reads at once (the real one's readSecurity).
jest.mock("@/components/account/SignInSecurity", () => {
  const actual = jest.requireActual("@/components/account/SignInSecurity");
  return {
    ...actual,
    __esModule: true,
    default: ({ onReload }: { onReload: () => void }) => (
      <button
        type="button"
        onClick={() => {
          onReload();
          onReload();
        }}
      >
        read twice
      </button>
    ),
  };
});

import AccountClient from "@/app/account/AccountClient";

const data = (key: string) => renderMessage(`screens.account.data.${key}`);

const ON = routeAnswer("GET /api/account/security — signed in, two-step verification on");
const OFF = routeAnswer(
  "GET /api/account/security — signed in, two-step verification off"
);

/** Each security read waits until the test answers it. */
const pending: ((answer: readonly [number, unknown]) => void)[] = [];

beforeEach(() => {
  pending.length = 0;
  global.fetch = jest.fn(async (url: string) => {
    if (String(url) === "/api/account/security") {
      const [status, body] = await new Promise<readonly [number, unknown]>((resolve) =>
        pending.push(resolve)
      );
      return {
        ok: status < 300,
        status,
        json: async () => body,
        headers: new Headers(),
      } as unknown as Response;
    }
    const [status, body] = routeAnswer("GET /api/moderation/appeals — none");
    return {
      ok: status < 300,
      status,
      json: async () => body,
      headers: new Headers(),
    } as unknown as Response;
  }) as unknown as typeof fetch;
});

async function answer(i: number, with_: readonly [number, unknown]) {
  await act(async () => {
    pending[i]!(with_);
    await new Promise((r) => setTimeout(r, 0));
  });
}

it("the first read answering last does not replace the latest answer", async () => {
  render(<AccountClient />);
  const yours = screen.getByRole("region", { name: data("title") });
  // The page's first read: on.
  await answer(0, ON);
  // Two reads at once; the second answers first (off), then the first (on, now old).
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "read twice" }));
  });
  expect(pending).toHaveLength(3);
  await answer(2, OFF);
  await answer(1, ON);
  fireEvent.click(within(yours).getByRole("button", { name: data("delete") }));
  const dialog = within(yours).getByRole("alertdialog");
  // Off, as the latest read said: no code asked.
  expect(within(dialog).queryByLabelText(data("delete_code"))).toBeNull();
});
