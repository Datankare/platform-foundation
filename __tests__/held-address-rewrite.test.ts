/**
 * __tests__/held-address-rewrite.test.ts — the erased account's own address in a held action's
 * operands, as a whole address only, in either case (platform TASK-231, review M-2, L-4)
 *
 * The DB side (the rows read and rewritten at the soft delete) is
 * __tests__/db/rv9-erasure.db.test.ts.
 */

import { addressAnywhere } from "@/platform/auth/gdpr-deletion";
import { mapJsonText } from "@/platform/auth/stored-free-text";

const swap = (address: string, text: string) =>
  text.replace(addressAnywhere(address), "ID");

describe("addressAnywhere [hostile:id-spelling]", () => {
  it.each([
    ["whole, other case", "ann@corp.example", "ANN@Corp.Example", "ID"],
    ["in a sentence", "ann@corp.example", "to ann@corp.example, bob", "to ID, bob"],
    ["before a full stop", "ann@corp.example", "mail ann@corp.example.", "mail ID."],
    ["in a URL", "ann@corp.example", "x:ann@corp.example/p", "x:ID/p"],
    ["twice", "a@b.co", "a@b.co a@b.co", "ID ID"],
    [
      "not the tail of a longer local part",
      "ann@corp.example",
      "joann@corp.example",
      "joann@corp.example",
    ],
    [
      "not the head of a longer domain",
      "ann@corp.example",
      "ann@corp.example.org",
      "ann@corp.example.org",
    ],
    ["not a longer label", "ann@corp.example", "ann@corp.examples", "ann@corp.examples"],
    [
      "regular-expression characters taken as themselves",
      "a.b+c-d@x-y.io",
      "a.b+c-d@x-y.io axb+c-d@x-y.io",
      "ID axb+c-d@x-y.io",
    ],
    ["a quoted local part", '"a (b)"@x.io', 'to "a (b)"@x.io', "to ID"],
    ["non-ASCII is not case-folded", "élan@x.io", "ÉLAN@x.io élan@X.IO", "ÉLAN@x.io ID"],
  ])("%s", (_label, address, text, want) => {
    expect(swap(address, text)).toBe(want);
  });

  it("keys too, numbered rather than merged", () => {
    expect(
      mapJsonText({ ID: 1, "a@b.co": 2, list: ["x a@b.co"] }, (t) => swap("a@b.co", t))
    ).toEqual({ ID: 1, "ID#2": 2, list: ["x ID"] });
  });
});
