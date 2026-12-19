/** @jest-environment jsdom */
/**
 * __tests__/your-data-delete.test.tsx — deleting your account from the account page: the address
 * typed, the proof asked for, every refusal in its own words inside the dialog (TASK-232, T-S5;
 * E-126, review C4, C5, E4, E6, E7; round 2: A-1, A-2, A-8, A-10–A-12, A-15, A-19, B-1–B-3,
 * B-6, B-7, B-10–B-15, B-17; round 3: R2-A N-8, N-10, R2-B L-3, L-4, L-8, N-3, N-4, N-5)
 *
 * components/account/DeleteAccount.tsx (in YourData) asks the person to type the email address
 * they sign in with — the field starts empty, and the dialog's own words do not show it — and,
 * for a password account, their password and, unless two-step verification is known off, the
 * authenticator's code; the route checks them. What it asks is fixed when it opens, from the
 * account page's one read of how the account signs in. A single sign-on account sends a request,
 * and the section then says it was asked. A refusal keeps the dialog open and is said inside it,
 * at the field at fault where there is one, with focus there, and read once (the control's
 * description, or the focused line — never also an alert); a refusal that ends the session
 * closes it and is said by the shared refusal. Every answer is the route's own
 * (__tests__/fixtures/route-responses.json).
 *
 * @not-guard: one case reads the message catalogue to show that the word DELETE is a value put into
 * its label, not text a translation could change; an instance check, not a scan of a class
 *
 * hostile:role n/a: the route checks the permission (account-delete-route.test.ts); the page shows
 *   its refusal
 * hostile:self n/a: the page sends no account id; the route deletes the session's own account
 * hostile:store-down the audit log down: said in the dialog in the route's words, the account as
 *   it was
 * hostile:id-spelling n/a: the typed address goes to the route as typed; the route compares it
 */
import React from "react";
import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { routeAnswer, type RouteFixtureName } from "@/__tests__/fixtures/route-responses";
import { renderMessage } from "@/platform/errors/messages";
import { ACCOUNT_DELETION_WORD } from "@/platform/auth/account-deletion-word";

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

import YourData from "@/components/account/YourData";
import AccountClient from "@/app/account/AccountClient";

const t = (key: string, values?: Record<string, string>) =>
  renderMessage(`screens.account.data.${key}`, values);

type Call = { url: string; method: string; body: unknown };
const calls: Call[] = [];

const answers = new Map<string, RouteFixtureName>();
/** fetch answered by route with its own fixture; every call kept. */
function routes(map: Record<string, RouteFixtureName>) {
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
    return {
      ok: status < 300,
      status,
      json: async () => body,
      headers: new Headers(),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  calls.length = 0;
});
afterEach(() => jest.restoreAllMocks());

const PASSWORD_2FA = { signInMethod: "password", mfaEnabled: true } as const;

/** The dialog, opened from the section's button. */
function open(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: t("delete") }));
  return screen.getByRole("alertdialog");
}

/** The label of the field an account with no address types the word into. */
const WORD_LABEL = () => t("delete_type_word", { word: ACCOUNT_DELETION_WORD });

/**
 * Where the dialog says its refusal, and that it is said once (reviews R2-B N-4, R3-B L-4): a
 * dialog-wide refusal is the focused line; a field's is said by the one polite live region,
 * whatever the reader's hints, and that region is the field's `aria-errormessage` — not in its
 * description, never an alert (round 10b: the message named is the one a reader is told; axe's
 * aria-valid-attr-value). Returns the element that shows it.
 */
function said(dialog: HTMLElement): HTMLElement {
  expect(within(dialog).queryByRole("alert")).toBeNull();
  const live = dialog.querySelector<HTMLElement>('[data-delete-live="true"]');
  expect(live).toHaveAttribute("aria-live", "polite");
  const line = dialog.querySelector<HTMLElement>('[data-delete-problem="true"]');
  if (line) {
    expect(live).toBeEmptyDOMElement();
    return line;
  }
  const errors = dialog.querySelectorAll<HTMLElement>('[id$="-error"]');
  expect(errors).toHaveLength(1);
  const error = errors[0]!;
  expect(live?.id).toBeTruthy();
  const controls = dialog.querySelectorAll(`[aria-errormessage="${live?.id}"]`);
  expect(controls).toHaveLength(1);
  const control = controls[0]!;
  expect(control).toHaveAttribute("aria-invalid", "true");
  expect(control.getAttribute("aria-describedby") ?? "").not.toContain(error.id);
  // Said once, in the live region, in the same words as the line shown.
  expect(live).toHaveTextContent(error.textContent ?? "");
  expect(control).toHaveAccessibleErrorMessage(error.textContent ?? "");
  expect(live?.children).toHaveLength(1);
  return error;
}

function fill(dialog: HTMLElement, label: string, value: string) {
  fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
}

async function confirm(dialog: HTMLElement, name = t("delete_confirm")) {
  await act(async () => {
    fireEvent.click(within(dialog).getByRole("button", { name }));
  });
  await settle();
}

/** Lets the focus the dialog moves after a refusal land (it moves once the fields are enabled). */
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const DELETE_ROUTE = "POST /api/account/delete";
/** One delete answered by `name`. */
function answers1(name: RouteFixtureName) {
  routes({ [DELETE_ROUTE]: name });
}

describe("a password account (E6)", () => {
  it("asks first, in red; the address field starts empty and the dialog does not show it; then the route with the address, password and code", async () => {
    answers1("POST /api/account/delete — deleted");
    const onDeleted = jest.fn();
    render(
      <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={onDeleted} />
    );
    const dialog = open();
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveAttribute("data-risk", "irreversible");
    expect(dialog).toHaveTextContent(t("delete_confirm_title"));
    // Not the section's heading again (review B-15).
    expect(t("delete_confirm_title")).not.toBe(t("delete_title"));
    // The two sentences the screens journey asserts (app-screens.spec.ts) stay (E4).
    expect(dialog).toHaveTextContent("This cannot be undone.");
    expect(dialog).toHaveTextContent("You cannot sign in to it again.");
    expect(dialog).toHaveTextContent(t("delete_consequence"));
    // Not filled, and nothing to copy from (T-S5's mutant: the address pre-filled).
    const address = within(dialog).getByLabelText(t("delete_type_address"));
    expect(address).toHaveValue("");
    expect(address).toHaveAttribute("autocomplete", "off");
    expect(address).toHaveAttribute("inputmode", "email");
    expect(dialog).not.toHaveTextContent("me@example.test");
    expect(within(dialog).getByLabelText(t("delete_password"))).toHaveAttribute(
      "type",
      "password"
    );
    fill(dialog, t("delete_type_address"), "me@example.test");
    fill(dialog, t("delete_password"), "the-password");
    fill(dialog, t("delete_code"), "12a3456");
    await confirm(dialog);
    expect(calls).toEqual([
      {
        url: "/api/account/delete",
        method: "POST",
        body: {
          confirm: "me@example.test",
          password: "the-password",
          currentCode: "123456",
        },
      },
    ]);
    expect(onDeleted).toHaveBeenCalledWith({ identityDeleted: true });
  });

  it("two-step verification off: no code field, and no code sent", async () => {
    answers1("POST /api/account/delete — deleted");
    render(
      <YourData
        email="me@example.test"
        signIn={{ signInMethod: "password", mfaEnabled: false }}
        onDeleted={jest.fn()}
      />
    );
    const dialog = open();
    expect(within(dialog).queryByLabelText(t("delete_code"))).toBeNull();
    fill(dialog, t("delete_type_address"), "me@example.test");
    fill(dialog, t("delete_password"), "the-password");
    await confirm(dialog);
    expect(calls[0]?.body).toEqual({
      confirm: "me@example.test",
      password: "the-password",
    });
  });

  it("the page's state was old (two-step turned on elsewhere): the server asks for the code, and the code field appears (review A-1, B-2)", async () => {
    answers1("POST /api/account/delete — refused (a code is needed)");
    render(
      <YourData
        email="me@example.test"
        signIn={{ signInMethod: "password", mfaEnabled: false }}
        onDeleted={jest.fn()}
      />
    );
    const dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    fill(dialog, t("delete_password"), "the-password");
    await confirm(dialog);
    // The code is what was missing: said at the code field just shown, which takes focus
    // (review R2-A N-8, R2-B N-3).
    const code = within(dialog).getByLabelText(t("delete_code"));
    expect(said(dialog)).toHaveTextContent(t("delete_code_required"));
    expect(code).toHaveAttribute("aria-invalid", "true");
    expect(code).toHaveFocus();
  });

  it("the page's state was old and no password was given: the code field appears, the proof asked at the password", async () => {
    answers1("POST /api/account/delete — refused (no password given)");
    render(
      <YourData
        email="me@example.test"
        signIn={{ signInMethod: "password", mfaEnabled: false }}
        onDeleted={jest.fn()}
      />
    );
    const dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    await confirm(dialog);
    expect(within(dialog).getByLabelText(t("delete_code"))).toBeInTheDocument();
    expect(said(dialog)).toHaveTextContent(t("delete_step_up_required"));
    expect(within(dialog).getByLabelText(t("delete_password"))).toHaveFocus();
  });

  it("unknown to the provider: the code field is shown, and says to leave it empty when off (review A-11)", () => {
    render(
      <YourData
        email="me@example.test"
        signIn={{ signInMethod: "password", mfaEnabled: null }}
        onDeleted={jest.fn()}
      />
    );
    const dialog = open();
    expect(within(dialog).getByLabelText(t("delete_code"))).toBeInTheDocument();
    expect(dialog).toHaveTextContent(t("delete_code_help"));
    expect(t("delete_code_help")).toMatch(/Leave it empty/);
  });

  it("the sign-in read failed: password and code, and a line for a person who signs in through a provider (review B-11)", () => {
    render(<YourData email="me@example.test" signIn={null} onDeleted={jest.fn()} />);
    const dialog = open();
    expect(dialog).toHaveTextContent(t("delete_method_unknown"));
    expect(within(dialog).getByLabelText(t("delete_password"))).toBeInTheDocument();
    expect(within(dialog).getByLabelText(t("delete_code"))).toBeInTheDocument();
  });

  it("while the read is under way: the button waits, saying so (review B-11)", () => {
    render(<YourData email="me@example.test" signIn="loading" onDeleted={jest.fn()} />);
    expect(screen.getByRole("button", { name: t("delete") })).toBeDisabled();
    expect(screen.getByText(t("delete_checking"))).toBeInTheDocument();
  });

  it("what the dialog asks is fixed once it is open (review B-11)", () => {
    const { rerender } = render(
      <YourData email="me@example.test" signIn={null} onDeleted={jest.fn()} />
    );
    const dialog = open();
    rerender(
      <YourData
        email="me@example.test"
        signIn={{ signInMethod: "sso", mfaEnabled: null }}
        onDeleted={jest.fn()}
      />
    );
    expect(within(dialog).getByLabelText(t("delete_password"))).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: t("delete_confirm") })
    ).toBeInTheDocument();
  });

  it.each([
    ["no address", ""],
    ["an address of spaces only (the server's test, review A-19)", "   "],
  ])("an account with %s is asked to type DELETE", (_l, email) => {
    render(<YourData email={email} signIn={PASSWORD_2FA} onDeleted={jest.fn()} />);
    const dialog = open();
    expect(within(dialog).getByLabelText(WORD_LABEL())).toHaveValue("");
  });

  it("the word is the route's, put into the translated label as a value: no translation can change it (review R2-B N-5)", () => {
    const { readFileSync } = jest.requireActual<typeof import("node:fs")>("node:fs");
    const catalogue = JSON.parse(
      readFileSync(`${process.cwd()}/messages/en.json`, "utf8")
    ) as { screens: { account: { data: Record<string, string> } } };
    const raw = catalogue.screens.account.data.delete_type_word!;
    expect(raw).toContain("{word}");
    expect(raw).not.toContain(ACCOUNT_DELETION_WORD);
    expect(WORD_LABEL()).toContain(ACCOUNT_DELETION_WORD);
    expect(ACCOUNT_DELETION_WORD).toBe("DELETE");
  });

  it("a password manager's fill-and-submit (the form submitted) sends (review R2-A N-10)", async () => {
    answers1("POST /api/account/delete — deleted");
    const onDeleted = jest.fn();
    render(
      <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={onDeleted} />
    );
    const dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    fill(dialog, t("delete_password"), "the-password");
    const form = within(dialog).getByLabelText(t("delete_password")).closest("form");
    expect(form).not.toBeNull();
    await act(async () => {
      fireEvent.submit(form!);
    });
    expect(calls).toHaveLength(1);
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("Enter in a field sends, as a form would (review B-13)", async () => {
    answers1("POST /api/account/delete — deleted");
    const onDeleted = jest.fn();
    render(
      <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={onDeleted} />
    );
    const dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    fill(dialog, t("delete_password"), "the-password");
    await act(async () => {
      fireEvent.keyDown(within(dialog).getByLabelText(t("delete_password")), {
        key: "Enter",
      });
    });
    expect(calls).toHaveLength(1);
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("two sends before the page re-renders send one request (review B-17)", async () => {
    answers1("POST /api/account/delete — deleted");
    render(
      <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={jest.fn()} />
    );
    const dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    fill(dialog, t("delete_password"), "the-password");
    const button = within(dialog).getByRole("button", { name: t("delete_confirm") });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(calls).toHaveLength(1);
  });
});

describe("refusals, each in its own words, inside the dialog; it stays open (E7, review B-1, A-15)", () => {
  it("a mismatch: said at the address, which takes focus; nothing deleted", async () => {
    answers1(
      "POST /api/account/delete — refused (the typed address is not the account's)"
    );
    const onDeleted = jest.fn();
    render(
      <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={onDeleted} />
    );
    const dialog = open();
    fill(dialog, t("delete_type_address"), "someone-else@test");
    fill(dialog, t("delete_password"), "the-password");
    await confirm(dialog);
    const address = within(dialog).getByLabelText(t("delete_type_address"));
    expect(said(dialog)).toHaveTextContent(
      renderMessage("errors.account.delete_confirm_mismatch")
    );
    expect(address).toHaveAttribute("aria-invalid", "true");
    // Neutral: an account with no address typed a word, not an address (review B-6).
    expect(renderMessage("errors.account.delete_confirm_mismatch")).not.toMatch(
      /address/
    );
    expect(address).toHaveFocus();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("each refusal at a field is announced once, a new node in the one polite live region (review R3-B L-4)", async () => {
    answers1(
      "POST /api/account/delete — refused (the typed address is not the account's)"
    );
    render(
      <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={jest.fn()} />
    );
    const dialog = open();
    fill(dialog, t("delete_type_address"), "a@b.c");
    fill(dialog, t("delete_password"), "pw");
    await confirm(dialog);
    const live = dialog.querySelector('[data-delete-live="true"]')!;
    const first = live.firstElementChild;
    expect(first).toHaveTextContent(
      renderMessage("errors.account.delete_confirm_mismatch")
    );
    await confirm(dialog);
    // The same words again are a new node, so a screen reader says them again — once.
    expect(live.children).toHaveLength(1);
    expect(live.firstElementChild).not.toBe(first);
  });

  it("no proof: the deletion's own words at the password, not two-step verification's", async () => {
    answers1("POST /api/account/delete — refused (no password given)");
    render(
      <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={jest.fn()} />
    );
    const dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    await confirm(dialog);
    expect(said(dialog)).toHaveTextContent(t("delete_step_up_required"));
    // With the way on for a person who has no password here (review R2-B L-4).
    expect(t("delete_step_up_required")).toMatch(
      /Google or your organization's sign-in.*sign in again with that service/
    );
    expect(dialog).not.toHaveTextContent("To change two-step verification");
    expect(within(dialog).getByLabelText(t("delete_password"))).toHaveFocus();
    expect(calls[0]?.body).toEqual({ confirm: "me@example.test" });
  });

  it.each([
    ["a wrong password", "POST /api/account/delete — refused (the password is wrong)"],
    [
      "the limit reached while the dialog is open",
      "POST /api/account/delete — refused (too many tries)",
    ],
    [
      "the audit log down [hostile:store-down]",
      "POST /api/account/delete — refused (the audit could not be written)",
    ],
    [
      "one of the last two who can approve an erasure (review R2-B L-8)",
      "POST /api/account/delete — refused (the last approvers of an erasure)",
    ],
  ] as const)(
    "%s: said in the dialog in the route's words, focus kept in it, the fields kept, nothing deleted",
    async (_l, name) => {
      answers1(name);
      const onDeleted = jest.fn();
      render(
        <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={onDeleted} />
      );
      const dialog = open();
      fill(dialog, t("delete_type_address"), "me@example.test");
      fill(dialog, t("delete_password"), "the-password");
      await confirm(dialog);
      const [, refused] = routeAnswer(name);
      const line = said(dialog);
      expect(line).toHaveTextContent((refused as { message: string }).message);
      expect(line).toHaveFocus();
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(within(dialog).getByLabelText(t("delete_type_address"))).toHaveValue(
        "me@example.test"
      );
      // Nothing outside the dialog (review B-1).
      expect(screen.queryByText("Not done")).toBeNull();
      expect(onDeleted).not.toHaveBeenCalled();
    }
  );

  it("an account that signs in only through a provider: told to sign in again with it (review A-10, B-3)", async () => {
    answers1(
      "POST /api/account/delete — refused (an account that signs in only through a provider)"
    );
    render(<YourData email="me@example.test" signIn={null} onDeleted={jest.fn()} />);
    const dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    fill(dialog, t("delete_password"), "anything");
    await confirm(dialog);
    expect(said(dialog)).toHaveTextContent(t("delete_sign_in_with_provider"));
    expect(dialog).not.toHaveTextContent("reset two-step verification");
  });

  it("the session ended mid-dialog: the dialog closes, the shared refusal says to sign in (review B-17)", async () => {
    answers1("POST /api/account/delete — refused (signed out)");
    render(
      <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={jest.fn()} />
    );
    const dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    fill(dialog, t("delete_password"), "the-password");
    await confirm(dialog);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(await screen.findByText("Sign in to continue.")).toBeInTheDocument();
  });

  it("Cancel and Escape send nothing, and give focus back; reopened, it starts empty", () => {
    answers1("POST /api/account/delete — deleted");
    render(
      <YourData email="me@example.test" signIn={PASSWORD_2FA} onDeleted={jest.fn()} />
    );
    const opener = screen.getByRole("button", { name: t("delete") });
    opener.focus();
    let dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("button", { name: t("delete") })).toHaveFocus();
    dialog = open();
    expect(within(dialog).getByLabelText(t("delete_type_address"))).toHaveValue("");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("button", { name: t("delete") })).toHaveFocus();
    expect(calls).toEqual([]);
  });
});

describe("a single sign-on account: a request, said as one (E2)", () => {
  const SSO = { signInMethod: "sso", mfaEnabled: null } as const;

  it("no password asked; Request deletion sends the address only; the section then says it was asked, not the button again (review A-8)", async () => {
    answers1("POST /api/account/delete — requested (a single sign-on account)");
    const onDeleted = jest.fn();
    render(<YourData email="me@example.test" signIn={SSO} onDeleted={onDeleted} />);
    const dialog = open();
    expect(dialog).toHaveTextContent(t("delete_request_title"));
    expect(dialog).toHaveTextContent(t("delete_operator_explained"));
    expect(t("delete_operator_explained")).not.toMatch(/single sign-on/);
    expect(within(dialog).queryByLabelText(t("delete_password"))).toBeNull();
    expect(within(dialog).queryByLabelText(t("delete_code"))).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: t("delete_confirm") })
    ).toBeNull();
    fill(dialog, t("delete_type_address"), "me@example.test");
    await confirm(dialog, t("delete_request"));
    expect(calls).toEqual([
      {
        url: "/api/account/delete",
        method: "POST",
        body: { confirm: "me@example.test" },
      },
    ]);
    expect(onDeleted).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(
      await screen.findByText(t("delete_requested", { email: "me@example.test" }))
    ).toBeInTheDocument();
    // Focus is not lost with the dialog and its opener (review R3-B N-7).
    expect(screen.getByText(t("delete_requested_already"))).toHaveFocus();
    expect(screen.queryByRole("button", { name: t("delete") })).toBeNull();
  });

  it("an approver whose erasure waits for a hand-over: the request is recorded all the same, and said so (review R3-B L-3)", async () => {
    answers1(
      "POST /api/account/delete — requested (an approver: the erasure waits for a hand-over)"
    );
    render(<YourData email="me@example.test" signIn={SSO} onDeleted={jest.fn()} />);
    const dialog = open();
    fill(dialog, t("delete_type_address"), "me@example.test");
    await confirm(dialog, t("delete_request"));
    expect(await screen.findByText(t("delete_requested_handover"))).toBeInTheDocument();
    expect(screen.getByText(t("delete_requested_already"))).toHaveFocus();
  });

  it("an account with no address: told before it sends that support confirms it, then a request; no broken sentence (review A-12, B-7, R2-B L-3)", async () => {
    answers1("POST /api/account/delete — requested (a single sign-on account)");
    render(<YourData email="" signIn={SSO} onDeleted={jest.fn()} />);
    const dialog = open();
    // No promise of a letter it cannot get (R2-B L-3).
    expect(dialog).toHaveTextContent(t("delete_operator_explained_no_address"));
    expect(dialog).not.toHaveTextContent(t("delete_operator_explained"));
    expect(dialog).not.toHaveTextContent(/we will write to you/i);
    fill(dialog, WORD_LABEL(), "DELETE");
    await confirm(dialog, t("delete_request"));
    expect(await screen.findByText(t("delete_requested_no_address"))).toBeInTheDocument();
    expect(screen.queryByText(/write to you at {2}/)).toBeNull();
  });

  it("a mismatch or the audit down: said in the dialog, the request not made (review B-17)", async () => {
    answers1(
      "POST /api/account/delete — refused (the typed address is not the account's)"
    );
    render(<YourData email="me@example.test" signIn={SSO} onDeleted={jest.fn()} />);
    let dialog = open();
    fill(dialog, t("delete_type_address"), "x@y.z");
    await confirm(dialog, t("delete_request"));
    expect(said(dialog)).toHaveTextContent(
      renderMessage("errors.account.delete_confirm_mismatch")
    );
    answers1("POST /api/account/delete — refused (the audit could not be written)");
    dialog = screen.getByRole("alertdialog");
    fill(dialog, t("delete_type_address"), "me@example.test");
    await confirm(dialog, t("delete_request"));
    expect(said(dialog)).toHaveTextContent(
      "This service is unavailable right now. Try again shortly."
    );
    expect(screen.getByRole("button", { name: t("delete_request") })).toBeInTheDocument();
  });
});

describe("the account page (AccountClient)", () => {
  it("one read of how the account signs in, for both sections: a single sign-on session is offered the request (review A-2, B-10)", async () => {
    routes({
      "GET /api/account/security":
        "GET /api/account/security — a single sign-on session, the provider not saying",
      "GET /api/moderation/appeals": "GET /api/moderation/appeals — none",
    });
    render(<AccountClient />);
    const data = screen.getByRole("region", { name: t("title") });
    // Once the page's read of the account's sign-in has answered.
    await within(data).findByRole("button", { name: t("delete") }, {});
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    fireEvent.click(within(data).getByRole("button", { name: t("delete") }));
    expect(
      within(data).getByRole("button", { name: t("delete_request") })
    ).toBeInTheDocument();
    expect(within(data).queryByLabelText(t("delete_password"))).toBeNull();
    expect(calls.filter((c) => c.url === "/api/account/security")).toHaveLength(1);
  });

  it("the read failed: the dialog asks for a password and a code (review B-17)", async () => {
    routes({
      "GET /api/account/security": "GET /api/account/security — signed out",
      "GET /api/moderation/appeals": "GET /api/moderation/appeals — none",
    });
    render(<AccountClient />);
    const data = screen.getByRole("region", { name: t("title") });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    fireEvent.click(within(data).getByRole("button", { name: t("delete") }));
    const dialog = within(data).getByRole("alertdialog");
    expect(dialog).toHaveTextContent(t("delete_method_unknown"));
    expect(within(dialog).getByLabelText(t("delete_code"))).toBeInTheDocument();
  });

  it("then says what was done, its sign-in's removal still under way", async () => {
    routes({
      "GET /api/account/security":
        "GET /api/account/security — signed in, two-step verification on",
      "GET /api/moderation/appeals": "GET /api/moderation/appeals — none",
      "POST /api/account/delete":
        "POST /api/account/delete — deleted, its sign-in still being removed",
    });
    render(<AccountClient />);
    const data = screen.getByRole("region", { name: t("title") });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    fireEvent.click(within(data).getByRole("button", { name: t("delete") }));
    const dialog = within(data).getByRole("alertdialog");
    fill(dialog, t("delete_type_address"), "me@example.test");
    fill(dialog, t("delete_password"), "the-password");
    fill(dialog, t("delete_code"), "123456");
    await confirm(dialog);
    expect(screen.getByRole("heading", { name: t("deleted_title") })).toBeInTheDocument();
    expect(screen.getByText(t("deleted_identity_pending"))).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: t("title") })).toBeNull();
    expect(screen.getByRole("link", { name: t("deleted_leave") })).toHaveAttribute(
      "href",
      "/auth"
    );
  });
});
