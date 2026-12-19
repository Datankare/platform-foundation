/**
 * __tests__/helpers/lock-wait.ts — bounded waits for the deterministic race tests (TASK-232, batch
 * 56e-3c-2 round 4): a race test holds one transaction open and waits, by state, for the other to
 * queue on an advisory lock. Every wait here has a deadline and fails by name when it passes, so a
 * defect (or a lock nobody releases) is a red test, never a run that hangs.
 *
 * The lock is watched by its own key in this database only (pg_locks: an advisory lock taken with
 * pg_advisory_xact_lock(hashtextextended(key, 0)) is held as classid = the high 32 bits, objid =
 * the low 32 bits, objsubid 1), so a waiter of another test, another key or another database never
 * counts. Two runs sharing one database and one key (the deployment-wide floor key) can still see
 * each other's waiters: the gates run one at a time.
 */

/** Waiters, not granted, on the advisory lock of key $1 in the current database. */
export const ADVISORY_WAITERS_SQL = `select count(*)::int as n
  from pg_locks l cross join (select hashtextextended($1, 0) as h) k
 where l.locktype = 'advisory' and not l.granted
   and l.database = (select oid from pg_database where datname = current_database())
   and l.classid = ((k.h >> 32) & 4294967295)::oid
   and l.objid = (k.h & 4294967295)::oid
   and l.objsubid = 1`;

/** Holders, granted, of the advisory lock of key $1 in the current database. */
export const ADVISORY_HOLDERS_SQL = ADVISORY_WAITERS_SQL.replace(
  "not l.granted",
  "l.granted"
);

/** Backends of this database waiting on a row (a transaction's or a tuple's lock). */
export const ROW_WAITERS_SQL = `select count(*)::int as n from pg_stat_activity
 where datname = current_database() and wait_event_type = 'Lock'
   and wait_event in ('transactionid', 'tuple')`;

/**
 * The deadline every wait has unless it names another: load-safe — a 12-worker sweep on a slow
 * machine still settles a single transaction well inside it — and inside RACE_TEST_MS, the
 * timeout the race tests give jest, so a wait that runs out fails by its own name first (review
 * R4-B N2).
 */
export const RACE_WAIT_MS = 45_000;

/** The jest timeout of a race test: room for its waits, each bounded by RACE_WAIT_MS. */
export const RACE_TEST_MS = 120_000;

/** Reads a count with the owner's connection (the caller's own helper). */
export type CountReader = (sql: string, params: unknown[]) => Promise<number>;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Whether `p` has settled, watched without changing it (a rejection is still the caller's). */
function settledFlag(p: Promise<unknown>): { readonly settled: () => boolean } {
  let settled = false;
  p.then(
    () => (settled = true),
    () => (settled = true)
  );
  return { settled: () => settled };
}

/**
 * Until `condition` holds; refused by name if `other` settles first (it will never hold) or the
 * deadline passes.
 */
export async function until(
  condition: () => boolean,
  what: string,
  other?: Promise<unknown>,
  ms = RACE_WAIT_MS
): Promise<void> {
  const watched = other ? settledFlag(other) : null;
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (watched?.settled()) throw new Error(`${what}: the other side settled first`);
    if (Date.now() > deadline) throw new Error(`${what}: not reached within ${ms} ms`);
    await pause(2);
  }
}

/**
 * A gate's opening (`entered`), bounded: refused by name if `other` settles first or time passes.
 */
export async function entered(
  wait: Promise<void>,
  what: string,
  other: Promise<unknown>,
  ms = RACE_WAIT_MS
): Promise<void> {
  let done = false;
  void wait.then(() => (done = true));
  await until(() => done, what, other, ms);
}

/**
 * Until a backend waits on `key`'s advisory lock (true), or `other` settles first (false: it did
 * not wait — the defect the race test is for). Past the deadline: refused by name.
 */
export async function waitsOnAdvisoryLock(
  read: CountReader,
  key: string,
  other: Promise<unknown>,
  what: string,
  ms = RACE_WAIT_MS
): Promise<boolean> {
  const watched = settledFlag(other);
  const deadline = Date.now() + ms;
  for (;;) {
    if (watched.settled()) return false;
    if ((await read(ADVISORY_WAITERS_SQL, [key])) > 0) return true;
    if (Date.now() > deadline)
      throw new Error(`${what}: neither waited on ${key} nor finished within ${ms} ms`);
    await pause(5);
  }
}

/** Which settles first: `p` ("done"), or `ms` passing ("waited"); the timer always cleared. */
export async function firstOf(
  p: Promise<unknown>,
  ms: number
): Promise<"done" | "waited"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p.then(() => "done" as const),
      new Promise<"waited">((r) => (timer = setTimeout(() => r("waited"), ms))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Until a backend of this database waits on a row lock (true), or `other` settles first (false).
 * Past the deadline: refused by name.
 */
export async function waitsOnRowLock(
  read: CountReader,
  other: Promise<unknown>,
  what: string,
  ms = RACE_WAIT_MS
): Promise<boolean> {
  const watched = settledFlag(other);
  const deadline = Date.now() + ms;
  for (;;) {
    if (watched.settled()) return false;
    if ((await read(ROW_WAITERS_SQL, [])) > 0) return true;
    if (Date.now() > deadline)
      throw new Error(`${what}: neither waited on a row nor finished within ${ms} ms`);
    await pause(5);
  }
}

/** That `key`'s advisory lock is held now (granted) — checked, never assumed. */
export async function holdsAdvisoryLock(
  read: CountReader,
  key: string
): Promise<boolean> {
  return (await read(ADVISORY_HOLDERS_SQL, [key])) > 0;
}
