/**
 * __tests__/helpers/address-corpus.ts — the hostile corpus of address spellings (platform TASK-231,
 * ADR-060 E4): what storedFreeText (and its SQL twin, migration 078's stored_free_text) must
 * replace, and what it must keep. Shared by __tests__/stored-free-text.test.ts and
 * __tests__/db/stored-free-text.db.test.ts, which holds the two engines to the same answers.
 */

/** [label, input, stored] — every address-shaped part replaced. */
export const HOSTILE: ReadonlyArray<readonly [string, string, string]> = [
  ["plain", "write to ann@example.com today", "write to [address] today"],
  ["mixed case", "John.Smith@EXAMPLE.COM", "[address]"],
  ["plus address and sub-domains", "a+tag@mail.corp.example.co.uk.", "[address]."],
  ["quoted local part", 'mail "ann smith"@example.com now', "mail [address] now"],
  ["IDN (unicode)", "ann@exämple.com", "[address]"],
  ["IDN (punycode)", "ann@xn--exmple-cua.com", "[address]"],
  ["percent-encoded at", "ann%40example.com", "[address]"],
  ["percent-encoded at and dot, upper case", "ann%40example%2Ecom", "[address]"],
  ["JSON-escaped at", '{"to":"ann\\u0040example.com"}', '{"to":"[address]"}'],
  ["JSON-escaped at, upper case", "ann\\U0040example.com", "[address]"],
  ["HTML decimal reference", "ann&#64;example.com", "[address]"],
  ["HTML hex reference, zero-padded", "ann&#x0040;example.com", "[address]"],
  ["HTML named reference", "ann&commat;example.com", "[address]"],
  ["full-width at sign", "ann＠example.com", "[address]"],
  ["small at sign, ideographic dot", "ann﹫example。com", "[address]"],
  ["mailto URL", '<a href="mailto:ann@example.com">', '<a href="mailto:[address]">'],
  // A URL's other characters are ones a local part and a label can hold: taken with it. The domain
  // ends where a URL's path, query or fragment begins (`/ ? # = &`: review L-2).
  ["in a query string", "https://x.test/?to=ann@example.com&x=1", "https:[address]&x=1"],
  [
    "user and password in a URL",
    "https://ann:pw@host.example.com/x",
    "https://ann:[address]/x",
  ],
  ["two in one text", "a@b.co, c@d.io", "[address], [address]"],
  ["inside angle brackets", "Ann <ann@example.com>", "Ann <[address]>"],
  ["after a non-breaking space", "to\u00a0ann@example.com", "to\u00a0[address]"],
  // Review L-3: spellings the first rule missed.
  ["HTML decimal dot", "ann&#64;example&#46;com", "[address]"],
  ["HTML hex dot, zero-padded", "ann&#x40;example&#x002E;com", "[address]"],
  ["HTML named dot", "ann&commat;example&period;com", "[address]"],
  ["twice percent-encoded at", "ann%2540example.com", "[address]"],
  ["twice percent-encoded at and dot", "ann%2540example%252Ecom", "[address]"],
  ["\\x escape of the at sign", "ann\\x40example.com", "[address]"],
  ["\\x and \\u escapes of the dot", "ann\\x40example\\u002ecom", "[address]"],
  // Review L-3 (its Nit): a local part longer than 64 characters goes whole.
  ["a local part of 100 characters", `to ${"x".repeat(100)}@example.com`, "to [address]"],
  ["a local part of 300 characters", `${"y".repeat(300)}@example.com.`, "[address]."],
  // Review L-2: a URL's path ends the domain; the address in its query string is still one.
  [
    "a path, then an address in the query",
    "https://medium.com/@alice/post?cc=bob@example.org",
    "https://medium.com/@[address]",
  ],
  ["a top-level domain of letters after digits", "ann@192.example.io", "[address]"],
];

/** [label, input] — not an address: kept as written. */
export const KEPT: ReadonlyArray<readonly [string, string]> = [
  ["no at sign", "nothing to see here"],
  ["a handle", "ping @ann on chat"],
  ["no dot in the domain", "root@localhost"],
  ["a lone at sign", "a @ b"],
  ["an email-like id with no domain dot", "user@host"],
  ["the stand-in itself", "[address]"],
  // Review L-2: not addresses — a package's version, a URL's path, a literal IP.
  ["a package and its version", "npm i lodash@4.17.21"],
  ["two packages with versions", "use react@19.0.0 and next@16.1.2"],
  ["a scoped package", "npm i @types/node@22.10.1"],
  ["a URL's path with an at sign", "see https://medium.com/@alice/my-post.html"],
  [
    "a path segment, a query, a fragment",
    "x@y/z.com a@b?c.com d@e#f.com g@h=i.com j@k&l.com",
  ],
  ["a literal IP address", "root@192.0.2.1"],
  ["a stand-in with text before it, and no address", "foo[address]"],
];
