/**
 * platform/auth/stored-free-text.ts — no address is ever stored in free text (platform TASK-231,
 * ADR-060 E4)
 *
 * One rule, one place: every address-shaped part of a text a person (or a model, or a caller) can
 * write is replaced by `[address]` before the text is stored. It was the audit sanitiser's rule
 * (platform/auth/audit-details.ts, for audit details only, and not for a setting's value); it is
 * now the rule of every write to a free-text column or a free-text key — the closed register
 * FREE_TEXT_COLUMNS (./free-text-columns.ts), held to the schema by
 * __tests__/db/free-text-columns.db.test.ts, whose writers __tests__/free-text-writers.test.ts
 * holds to calling this. Because no stored document can hold an address, an account's erasure never
 * has to find one: its id is all it looks for (ADR-060).
 *
 * What is an address here (ADDRESS_SOURCE): a local part — up to 64 characters that are not white
 * space, `@` or a delimiter (`"'<>(),;:[]{}`), or a quoted local part `"…"` — then an at sign in
 * any spelling a stored text is known to carry it (`@`, the full-width `＠` and small `﹫`,
 * percent-encoded `%40` and twice-encoded `%2540`, the escapes `\u0040` and `\x40`, the HTML
 * references `&#64;` `&#x40;` `&commat;`), then a domain of labels (up to 63 characters each, none
 * of them a stop, a dot or `/ ? # = &`) with at least one dot in any of its spellings (`.`, `。`,
 * `．`, `｡`, `%2e`, `%252e`, `\u002e`, `\x2e`, `&#46;`, `&#x2e;`, `&period;`), whose last label
 * begins with a letter (a top-level domain does; a version such as `lodash@4.17.21` does not:
 * review L-2, L-3). Case is ignored, so `%2E`, `\U0040` and `John@EXAMPLE.COM` are found too; an
 * IDN (`ann@exämple.com`, `ann@xn--exmple-cua.com`) is an address like any other. An address inside
 * a URL (`mailto:`, a query string, `user:pass@host`) is replaced with the characters around it
 * that the local part can hold; a URL's path with an at sign in it
 * (`https://medium.com/@alice/x.html`) is not an address. A local part longer than 64 characters
 * goes whole: the characters before its last 64 join the stand-in (joinLocalPart).
 *
 * The same rule, in SQL, is migration 078's `public.stored_free_text(text)` (and
 * `public.stored_free_json(jsonb)`), which converts what was stored before this build (078's
 * conversion over the register); __tests__/db/stored-free-text.db.test.ts holds the two to the same
 * answer on every case of the hostile corpus. The pattern is written once (ADDRESS_SOURCE) in a
 * form both engines read the same way: bounded repeats, no back-references, no look-around, and an
 * explicit list of white space (never `\s`, whose meaning differs).
 *
 * Linear time: every repeat is bounded (64, 63, 8), a text with no at-sign spelling in it at all is
 * returned untouched without running the pattern (AT_ANYWHERE), and joinLocalPart walks back from
 * each stand-in once (SQL: one unanchored `[^…]+\[address\]`, which PostgreSQL's automaton runs in
 * linear time; in JavaScript's backtracking engine that pattern would not be, hence the walk).
 *
 * @module platform/auth
 */

/** What an address is replaced by. */
export const ADDRESS_STAND_IN = "[address]";

/**
 * White space, spelled out (the same set in JavaScript and in PostgreSQL's regular expressions).
 */
const SPACE =
  "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff";
/** What ends a local part or a domain label: white space, at signs and the delimiters. */
const STOP = `${SPACE}@＠﹫"'<>(),;:\\[\\]{}`;
/** The spellings of an at sign a stored text is known to carry. */
const AT = "(?:@|＠|﹫|%40|%2540|\\\\u0040|\\\\x40|&#0{0,6}64;|&#x0{0,6}40;|&commat;)";
/** The spellings of a dot between two labels. */
const DOT =
  "(?:\\.|。|．|｡|%2e|%252e|\\\\u002e|\\\\x2e|&#0{0,6}46;|&#x0{0,6}2e;|&period;)";
/**
 * What a domain label never holds: a stop, a dot, and the characters DNS never holds that a URL's
 * path, query or fragment begins with (`/ ? # = &`) — so `https://medium.com/@alice/post.html` is
 * not an address (review L-2).
 */
const NOT_LABEL = `${STOP}.。．｡/?#=&`;

/**
 * Where one address ends and none goes on, as a regular expression's source (`u` flag): the place
 * before it is no local-part character, the place after it no label character, nor a dot that goes
 * on with a label. For finding one known address inside a text (rewriteHeldAddress).
 */
export const ADDRESS_BOUNDS = {
  before: `(?<![^${STOP}])`,
  after: `(?![^${NOT_LABEL}])(?![.。．｡][^${NOT_LABEL}])`,
} as const;
/** One domain label: up to 63 characters that are not a stop or a dot. */
const LABEL = `[^${NOT_LABEL}]{1,63}`;
/**
 * The last label (the top-level domain): it begins with a letter, as every top-level domain does
 * (an IDN's `xn--…` too), so a version (`lodash@4.17.21`) is not an address (review L-2). A literal
 * address (`user@192.0.2.1`) is not either; a real one is written `user@[192.0.2.1]`.
 */
const LAST_LABEL = `[^${NOT_LABEL}0-9][^${NOT_LABEL}]{0,62}`;

/**
 * The address rule as a regular expression's source, read the same by JavaScript (`giu`) and by
 * PostgreSQL (`regexp_replace(…, 'gi')`, an advanced regular expression): migration 078's functions
 * carry this text (a test compares them).
 */
export const ADDRESS_SOURCE = `(?:"[^"\\r\\n]{1,64}"|[^${STOP}]{1,64})${AT}${LABEL}(?:${DOT}${LABEL}){0,7}${DOT}${LAST_LABEL}`;

// The source is PostgreSQL's too (078 carries the same text): it is written in the subset both
// engines read alike, not in the form JavaScript's own rules would prefer.
/* eslint-disable-next-line regexp/no-useless-escape, regexp/prefer-character-class */
const ADDRESS = new RegExp(ADDRESS_SOURCE, "giu");
/** Any spelling of an at sign at all: without one there is nothing to replace. */
/* eslint-disable-next-line regexp/no-useless-non-capturing-group, regexp/prefer-character-class */
const AT_ANYWHERE = new RegExp(AT, "iu");

/** `text` with every address-shaped part replaced by ADDRESS_STAND_IN. */
export function storedFreeText(text: string): string;
export function storedFreeText(text: string | null): string | null;
export function storedFreeText(
  text: string | null | undefined
): string | null | undefined;
export function storedFreeText(
  text: string | null | undefined
): string | null | undefined {
  if (typeof text !== "string" || !AT_ANYWHERE.test(text)) return text;
  const replaced = text.replace(ADDRESS, ADDRESS_STAND_IN);
  return replaced === text ? text : joinLocalPart(replaced);
}

/**
 * The SQL twin's second step (078's stored_free_text carries this text; a test compares them): a
 * run of local-part characters right before a stand-in, taken with it.
 */
export const JOIN_SOURCE = `[^${STOP}]+\\[address\\]`;
/** One character a local part can hold (not a stop). */
// STOP is written for both engines (it escapes `[` `]` for PostgreSQL); JavaScript reads it alike.
// eslint-disable-next-line regexp/no-useless-escape
const LOCAL_CHARACTER = new RegExp(`^[^${STOP}]$`, "u");

/**
 * Every run of local-part characters right before a stand-in joins it (`<100 x>@example.com` →
 * `[address]`, not `<36 x>[address]`: the rule takes 64). One walk back from each stand-in: linear.
 * The SQL twin: `regexp_replace(t, '[^STOP]+\[address\]', '[address]', 'g')`, run only when the
 * rule replaced something, as here.
 */
function joinLocalPart(text: string): string {
  let out = "";
  let from = 0;
  for (
    let at = text.indexOf(ADDRESS_STAND_IN);
    at !== -1;
    at = text.indexOf(ADDRESS_STAND_IN, at + ADDRESS_STAND_IN.length)
  ) {
    let start = at;
    while (start > from && LOCAL_CHARACTER.test(text[start - 1])) start--;
    out += text.slice(from, start) + ADDRESS_STAND_IN;
    from = at + ADDRESS_STAND_IN.length;
  }
  return out + text.slice(from);
}

/**
 * A JSON value as it may be stored: every string in it — values and object keys, at any depth —
 * passed through storedFreeText; numbers, booleans and null as they are. A key that would then
 * equal another key of the same object is numbered (`[address]#2`, `#3`, …), never merged: no value
 * is lost. `undefined` (an absent field) stays absent. Values that are not plain JSON (a Date, a
 * Map) are given as JSON.stringify would see them first.
 *
 * `textKeys`: only the strings under these keys, at any depth (and everything beneath them), are
 * passed through — for a document whose other values are instructions that must be kept as given (a
 * held action's input: a setting's value may be an address, and it is what runs once approved;
 * FREE_TEXT_COLUMNS names such a column's text keys).
 */
export function storedFreeJson<T>(value: T, textKeys?: ReadonlySet<string>): T {
  return (textKeys ? scrubKeys(value, textKeys, 0) : scrubJson(value, 0)) as T;
}

/** The deepest a value is walked; deeper parts are left to the database's bound (074). */
const MAX_DEPTH = 256;

/** The plain JSON a value stands for (its toJSON's answer), or the value itself. */
function plain(value: object): unknown {
  const json = (value as { toJSON?: () => unknown }).toJSON;
  return typeof json === "function" ? json.call(value) : value;
}

/**
 * `value` with every string in it — values and object keys, at any depth — given as `text` answers
 * for it; numbers, booleans and null as they are. A key that would then equal another key of the
 * same object is numbered (`<key>#2`, `#3`, …), never merged: no value is lost. The walk of
 * storedFreeJson, and of an erasure's rewrite of a held action's operands (rewriteHeldAddress).
 */
export function mapJsonText(value: unknown, text: (s: string) => string): unknown {
  return walkText(value, text, 0);
}

function walkText(value: unknown, text: (s: string) => string, depth: number): unknown {
  if (typeof value === "string") return text(value);
  if (value === null || typeof value !== "object" || depth > MAX_DEPTH) return value;
  const json = plain(value);
  if (json !== value) return walkText(json, text, depth + 1);
  if (Array.isArray(value)) return value.map((v) => walkText(v, text, depth + 1));
  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  // Keys kept as they are first, so a key that already reads "[address]" keeps its name and a
  // replaced key is the one numbered.
  const renamed: [string, unknown][] = [];
  for (const [key, v] of entries) {
    const clean = text(key);
    if (clean === key) out[key] = walkText(v, text, depth + 1);
    else renamed.push([clean, v]);
  }
  for (const [clean, v] of renamed) {
    let name = clean;
    for (let n = 2; Object.prototype.hasOwnProperty.call(out, name); n++)
      name = `${clean}#${n}`;
    out[name] = walkText(v, text, depth + 1);
  }
  return out;
}

function scrubJson(value: unknown, depth: number): unknown {
  return walkText(value, storedFreeText, depth);
}

function scrubKeys(value: unknown, keys: ReadonlySet<string>, depth: number): unknown {
  if (value === null || typeof value !== "object" || depth > MAX_DEPTH) return value;
  const json = plain(value);
  if (json !== value) return scrubKeys(json, keys, depth + 1);
  if (Array.isArray(value)) return value.map((v) => scrubKeys(v, keys, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>))
    out[key] = keys.has(key) ? scrubJson(v, depth + 1) : scrubKeys(v, keys, depth + 1);
  return out;
}
