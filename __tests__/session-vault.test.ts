/**
 * platform/auth/session-vault.ts — a session's provider tokens, sealed (ADR-057 D2)
 *
 * What is stored is unreadable without the application's key, bound to its own session, opened
 * only for a named use, and survives a key rotation. Hostile: a sealed value moved to another
 * session's row, edited ciphertext, a truncated value, another deployment's key, a value sealed
 * under a retired key, production with no key at all.
 */

import { createCipheriv, createDecipheriv } from "node:crypto";
import { Secret, isSecret } from "@/platform/kernel/secret";
import { secretWith } from "@/__tests__/helpers/secret-match";
import {
  SessionVaultError,
  openForProvider,
  openIdentity,
  resealFor,
  resealRenewed,
  sealTokens,
  sealedUnderCurrentKey,
  vaultReady,
} from "@/platform/auth/session-vault";
import { revealSecret } from "@/platform/kernel/secret-reveal";
import { revealMaybe } from "./helpers/reveal";

// The real cipher, watched: the vault's calls go through unchanged and their options are seen.
jest.mock("node:crypto", () => {
  const actual = jest.requireActual<typeof import("node:crypto")>("node:crypto");
  return {
    ...actual,
    createCipheriv: jest.fn(actual.createCipheriv),
    createDecipheriv: jest.fn(actual.createDecipheriv),
  };
});

const KEY_A = "a".repeat(48);
const KEY_B = "b".repeat(48);
const ID_1 = "1".repeat(64);
const ID_2 = "2".repeat(64);
const ACCESS = "header.payload.signature";
const REFRESH = "refresh-token-value";
/** The tokens the vault seals: Secrets (TASK-241 round 2 — the AuthProvider seam). */
const USER = {
  kind: "user" as const,
  accessToken: Secret.of(ACCESS),
  refreshToken: Secret.of(REFRESH),
  expiresAt: 1_900_000_000,
};
/** An opened token's value, read for the assertion. */
const valueOf = (token: Secret): string => revealSecret(token, "session-vault.seal");

const saved = { ...process.env };
function setEnv(values: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else
      Object.defineProperty(process.env, k, {
        value: v,
        configurable: true,
        writable: true,
        enumerable: true,
      });
  }
}

beforeEach(() =>
  setEnv({ SESSION_ENCRYPTION_KEY: KEY_A, SESSION_ENCRYPTION_KEY_PREVIOUS: undefined })
);
afterAll(() =>
  setEnv({
    SESSION_ENCRYPTION_KEY: saved.SESSION_ENCRYPTION_KEY,
    SESSION_ENCRYPTION_KEY_PREVIOUS: saved.SESSION_ENCRYPTION_KEY_PREVIOUS,
    NODE_ENV: saved.NODE_ENV,
    DEPLOYMENT_HOST: saved.DEPLOYMENT_HOST,
  })
);

describe("sealing", () => {
  it("the sealed text holds neither token in the clear, nor the key", () => {
    const sealedSecret = sealTokens(USER, ID_1);
    expect(String(sealedSecret)).toBe("[redacted]");
    const sealed = revealSecret(sealedSecret, "session-vault.sealed.store");
    expect(sealed).toMatch(/^v1\.[0-9a-f]{8}\.[\w-]{16}\.[\w-]+$/);
    for (const secret of [ACCESS, REFRESH, KEY_A]) {
      expect(sealed).not.toContain(secret);
      expect(
        Buffer.from(sealed.split(".")[3], "base64url").toString("latin1")
      ).not.toContain(secret);
    }
  });

  it("sealing the same tokens twice gives different text (a fresh nonce each time)", () => {
    expect(revealSecret(sealTokens(USER, ID_1), "session-vault.sealed.store")).not.toBe(
      revealSecret(sealTokens(USER, ID_1), "session-vault.sealed.store")
    );
  });

  it("opens to what was sealed, each use getting only what it needs", () => {
    const sealed = sealTokens(USER, ID_1);
    expect(openIdentity(sealed, ID_1)).toEqual({
      kind: "user",
      token: secretWith(ACCESS, "session-vault.seal"),
      expiresAt: USER.expiresAt,
      renewable: true,
    });
    expect(
      revealMaybe(openForProvider(sealed, ID_1, "renewal"), "session-vault.sealed.open")
    ).toBe(REFRESH);
    expect(String(openForProvider(sealed, ID_1, "renewal"))).toBe("[redacted]");
    expect(
      revealMaybe(
        openForProvider(sealed, ID_1, "revocation"),
        "session-vault.sealed.open"
      )
    ).toBe(REFRESH);
    expect(
      revealMaybe(
        openForProvider(sealed, ID_1, "totp_enrolment"),
        "session-vault.sealed.open"
      )
    ).toBe(ACCESS);
  });

  it("a guest's session holds its guest token and nothing a provider call could use", () => {
    const sealed = sealTokens(
      { kind: "guest", token: Secret.of("guest.x.y"), expiresAt: 5 },
      ID_1
    );
    expect(openIdentity(sealed, ID_1)).toEqual({
      kind: "guest",
      token: secretWith("guest.x.y", "session-vault.seal"),
      expiresAt: 5,
      renewable: false,
    });
    for (const use of ["renewal", "revocation", "totp_enrolment"] as const) {
      expect(openForProvider(sealed, ID_1, use)).toBeNull();
    }
  });

  it("a user session without a refresh token is not renewable", () => {
    const sealed = sealTokens(
      { kind: "user", accessToken: Secret.of("a.b.c"), expiresAt: 9 },
      ID_1
    );
    expect(openIdentity(sealed, ID_1).renewable).toBe(false);
    expect(openForProvider(sealed, ID_1, "renewal")).toBeNull();
  });
});

describe("hostile: what does not open", () => {
  const unreadable = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      expect(err).toBeInstanceOf(SessionVaultError);
      return (err as SessionVaultError).reason;
    }
    throw new Error("it opened");
  };

  it("a sealed value copied onto another session's row", () => {
    const sealed = sealTokens(USER, ID_1);
    expect(unreadable(() => openIdentity(sealed, ID_2))).toBe("unreadable");
  });

  it("edited ciphertext, an edited tag, an edited nonce, an edited key id", () => {
    const [v, kid, nonce, body] = revealSecret(
      sealTokens(USER, ID_1),
      "session-vault.sealed.store"
    ).split(".");
    const flip = (s: string, at: number) =>
      s.slice(0, at) + (s[at] === "A" ? "B" : "A") + s.slice(at + 1);
    for (const tampered of [
      [v, kid, nonce, flip(body, 3)],
      [v, kid, nonce, flip(body, body.length - 2)],
      [v, kid, flip(nonce, 2), body],
      [v, kid === "00000000" ? "11111111" : "00000000", nonce, body],
    ]) {
      expect(unreadable(() => openIdentity(Secret.of(tampered.join(".")), ID_1))).toBe(
        "unreadable"
      );
    }
  });

  it("the cipher is told the tag's length both ways, so a shorter tag is never verified", () => {
    const sealed = sealTokens(USER, ID_1);
    openIdentity(sealed, ID_1);
    expect(jest.mocked(createCipheriv).mock.calls.at(-1)?.[3]).toEqual({
      authTagLength: 16,
    });
    expect(jest.mocked(createDecipheriv).mock.calls.at(-1)?.[3]).toEqual({
      authTagLength: 16,
    });
  });

  it("a truncated value, an empty one, another version, plain JSON", () => {
    const sealed = revealSecret(sealTokens(USER, ID_1), "session-vault.sealed.store");
    for (const bad of [
      sealed.slice(0, sealed.length - 30),
      " ",
      sealed.replace(/^v1/, "v2"),
      JSON.stringify(USER),
      "v1.00000000.AAAAAAAAAAAAAAAA.AAAA",
    ]) {
      expect(unreadable(() => openIdentity(Secret.of(bad), ID_1))).toBe("unreadable");
    }
  });

  it("a value sealed by a deployment holding another key", () => {
    const sealed = sealTokens(USER, ID_1);
    setEnv({ SESSION_ENCRYPTION_KEY: KEY_B });
    expect(unreadable(() => openIdentity(sealed, ID_1))).toBe("unreadable");
  });

  it("sealed JSON that is not a session's tokens", () => {
    // Sealed correctly, but not the shape: built through the same key by sealing a lie.
    // An expiry that is not a finite number seals (as null) and is refused on opening.
    const lie = sealTokens(
      { kind: "user", accessToken: Secret.of("a.b.c"), expiresAt: Number.NaN },
      ID_1
    );
    expect(unreadable(() => openIdentity(lie, ID_1))).toBe("unreadable");
  });

  it("[hostile] a token handed to the vault as a string, or a forged Secret, is refused", () => {
    // TASK-241 round 2: the vault takes provider tokens only as Secrets.
    const forged = Object.create(Secret.prototype) as Secret;
    for (const bad of ["header.payload.signature", forged, { reveal: () => "x" }]) {
      expect(() =>
        sealTokens({ kind: "user", accessToken: bad as never, expiresAt: 1 }, ID_1)
      ).toThrow(TypeError);
      expect(() =>
        sealTokens({ kind: "guest", token: bad as never, expiresAt: 1 }, ID_1)
      ).toThrow(TypeError);
    }
  });

  it("every token comes out of the vault a Secret, never a string", () => {
    const sealed = sealTokens(USER, ID_1);
    const opened = openIdentity(sealed, ID_1);
    expect(isSecret(opened.token)).toBe(true);
    expect(JSON.stringify(opened)).not.toContain(ACCESS);
    expect(String(opened.token)).toBe("[redacted]");
    for (const use of ["renewal", "revocation", "totp_enrolment"] as const) {
      const t = openForProvider(sealed, ID_1, use);
      expect(isSecret(t)).toBe(true);
      expect(JSON.stringify({ t })).toBe('{"t":"[redacted]"}');
    }
  });
});

describe("key rotation", () => {
  it("a session sealed under the previous key still opens, and is sealed anew under the current one", () => {
    const old = sealTokens(USER, ID_1);
    setEnv({ SESSION_ENCRYPTION_KEY: KEY_B, SESSION_ENCRYPTION_KEY_PREVIOUS: KEY_A });
    expect(sealedUnderCurrentKey(old)).toBe(false);
    expect(valueOf(openIdentity(old, ID_1).token)).toBe(ACCESS);

    const renewed = resealRenewed(old, ID_1, {
      accessToken: Secret.of("new.access.token"),
      expiresAt: 7,
    });
    expect(sealedUnderCurrentKey(renewed)).toBe(true);
    expect(openIdentity(renewed, ID_1)).toMatchObject({
      token: secretWith("new.access.token", "session-vault.seal"),
      expiresAt: 7,
    });
    // The provider returned no new refresh token: the one held stands.
    expect(
      revealMaybe(openForProvider(renewed, ID_1, "renewal"), "session-vault.sealed.open")
    ).toBe(REFRESH);

    // The previous key removed: what was sealed anew still opens, what was not does not.
    setEnv({ SESSION_ENCRYPTION_KEY_PREVIOUS: undefined });
    expect(valueOf(openIdentity(renewed, ID_1).token)).toBe("new.access.token");
    expect(() => openIdentity(old, ID_1)).toThrow(SessionVaultError);
  });

  it("nothing is sealed with the previous key", () => {
    setEnv({ SESSION_ENCRYPTION_KEY: KEY_B, SESSION_ENCRYPTION_KEY_PREVIOUS: KEY_A });
    const sealed = sealTokens(USER, ID_1);
    setEnv({ SESSION_ENCRYPTION_KEY_PREVIOUS: undefined });
    expect(valueOf(openIdentity(sealed, ID_1).token)).toBe(ACCESS);
  });

  it("a rotated refresh token replaces the one held", () => {
    const renewed = resealRenewed(sealTokens(USER, ID_1), ID_1, {
      accessToken: Secret.of("a2"),
      refreshToken: Secret.of("r2"),
      expiresAt: 8,
    });
    expect(
      revealMaybe(openForProvider(renewed, ID_1, "renewal"), "session-vault.sealed.open")
    ).toBe("r2");
  });

  it("moving a session to a new id re-binds its tokens to that id", () => {
    const moved = resealFor(sealTokens(USER, ID_1), ID_1, ID_2);
    expect(valueOf(openIdentity(moved, ID_2).token)).toBe(ACCESS);
    expect(() => openIdentity(moved, ID_1)).toThrow(SessionVaultError);
  });
});

describe("without a key", () => {
  it("outside production a key is made for the process, so local work needs none", () => {
    setEnv({ SESSION_ENCRYPTION_KEY: undefined, NODE_ENV: "test" });
    expect(vaultReady()).toBe(true);
    const sealed = sealTokens(USER, ID_1);
    expect(valueOf(openIdentity(sealed, ID_1).token)).toBe(ACCESS);
  });

  it("in production nothing is sealed or opened without the key", () => {
    setEnv({
      SESSION_ENCRYPTION_KEY: undefined,
      NODE_ENV: "production",
      DEPLOYMENT_HOST: "vercel",
    });
    expect(vaultReady()).toBe(false);
    expect(() => sealTokens(USER, ID_1)).toThrow(/no_key/);
    expect(() =>
      openIdentity(
        Secret.of("v1.00000000.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAA"),
        ID_1
      )
    ).toThrow(/no_key/);
  });
});
