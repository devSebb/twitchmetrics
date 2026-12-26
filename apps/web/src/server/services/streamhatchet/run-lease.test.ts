import { hostname } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@twitchmetrics/database";
import {
  acquireLease,
  LEASE_CLOCK_SKEW_MS,
  LEASE_RENEW_EVERY_MS,
  LEASE_TTL_MS,
  LeaseLost,
  assertLeaseHeld,
  leaseExpiresAt,
  leaseHeld,
  liveHolder,
  type Lease,
  type LeaseHeld,
} from "./run-lease";

type Row = {
  id: string;
  jobType: string;
  domain: string;
  scope: string;
  platform: string | null;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  errorSummary: string | null;
  metadata: unknown;
};

/** IngestionRun in memory; the database clock is `clock.now`. */
function fakeDb() {
  const clock = { now: new Date(Date.UTC(2026, 11, 19, 6)) };
  const rows: Row[] = [];
  let next = 1;
  const matches = (
    row: Row,
    where: {
      id?: string | { in: string[] };
      status?: string;
      jobType?: string;
    },
  ) =>
    (where.id === undefined ||
      (typeof where.id === "string"
        ? row.id === where.id
        : where.id.in.includes(row.id))) &&
    (where.status === undefined || row.status === where.status) &&
    (where.jobType === undefined || row.jobType === where.jobType);
  const ingestionRun = {
    async findMany({ where }: { where: Parameters<typeof matches>[1] }) {
      return rows
        .filter((r) => matches(r, where))
        .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
        .map(({ id, startedAt, metadata }) => ({ id, startedAt, metadata }));
    },
    async create({ data }: { data: Partial<Row> }) {
      const row = {
        id: `run-${next++}`,
        startedAt: clock.now,
        finishedAt: null,
        errorSummary: null,
        ...data,
      } as Row;
      rows.push(row);
      return { id: row.id };
    },
    async updateMany({
      where,
      data,
    }: {
      where: Parameters<typeof matches>[1];
      data: Partial<Row>;
    }) {
      const hit = rows.filter((r) => matches(r, where));
      for (const r of hit) Object.assign(r, data);
      return { count: hit.length };
    },
  };
  /** Every raw query, as SQL with $n for its values. */
  const queries: { sql: string; values: unknown[] }[] = [];
  const tx = {
    $executeRaw: async () => 1,
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const sql = strings.reduce((a, b, i) => `${a}$${i}${b}`);
      queries.push({ sql, values });
      if (!/FOR UPDATE/.test(sql)) return [{ now: clock.now }];
      const row = rows.find((r) => r.id === values[0]);
      return row
        ? [
            {
              status: row.status,
              startedAt: row.startedAt,
              metadata: row.metadata,
              now: clock.now,
            },
          ]
        : [];
    },
    ingestionRun,
  };
  const db = {
    $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    ingestionRun,
  } as unknown as PrismaClient;
  return { db, rows, clock, queries };
}

const RUN = {
  jobType: "streamhatchet-profile-game",
  domain: "platform",
  scope: "profile-game",
};
const quiet = () => undefined;
const leases: Lease[] = [];

async function take(db: PrismaClient): Promise<Lease | LeaseHeld> {
  const got = await acquireLease(db, RUN, quiet);
  if (!("heldBy" in got)) leases.push(got);
  return got;
}
function asLease(got: Lease | LeaseHeld): Lease {
  if ("heldBy" in got) throw new Error("expected the lease");
  return got;
}
const minutes = (n: number) => n * 60_000;
/** The fake's transaction client, outside a transaction. */
function fakeTx(db: PrismaClient) {
  let client: unknown;
  void (db.$transaction as unknown as (fn: (t: unknown) => unknown) => unknown)(
    (t) => (client = t),
  );
  return client as Parameters<typeof assertLeaseHeld>[0];
}

afterEach(async () => {
  // Stops their renewal timers.
  for (const lease of leases.splice(0)) await lease.release("completed");
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("run lease", () => {
  it("lets one run in; a second run while it holds the lease gets who holds it", async () => {
    const { db, rows, clock } = fakeDb();
    const first = asLease(await take(db));
    const second = await take(db);
    expect("heldBy" in second && second.heldBy).toMatchObject({
      id: first.id,
      expiresAt: new Date(clock.now.getTime() + LEASE_TTL_MS),
      holder: { token: expect.any(String), githubRun: expect.any(String) },
    });
    expect(rows.filter((r) => r.status === "running")).toHaveLength(1);
  });

  it("names its holder by a run token and the GitHub run, never the machine", async () => {
    for (const [runId, expected] of [
      ["123456789", "123456789"],
      [undefined, "local"],
    ] as const) {
      vi.stubEnv("GITHUB_RUN_ID", runId);
      const { db, rows } = fakeDb();
      asLease(await take(db));
      const holder = (rows[0]!.metadata as { holder: unknown }).holder;
      expect(holder).toEqual({
        token: expect.stringMatching(/^[0-9a-f-]{36}$/),
        githubRun: expected,
      });
      expect(JSON.stringify(rows[0]!.metadata)).not.toContain(hostname());
    }
  });

  it("is free again once released", async () => {
    const { db, rows } = fakeDb();
    const first = asLease(await take(db));
    await first.release("failed", "Day failed");
    expect(rows[0]).toMatchObject({
      status: "failed",
      errorSummary: "Day failed",
    });
    expect("heldBy" in (await take(db))).toBe(false);
  });

  it("renewing keeps it: a second run is still turned away past the first TTL", async () => {
    const { db, clock } = fakeDb();
    const first = asLease(await take(db));
    clock.now = new Date(clock.now.getTime() + LEASE_TTL_MS - minutes(1));
    await first.renew();
    clock.now = new Date(clock.now.getTime() + minutes(2));
    expect("heldBy" in (await take(db))).toBe(true);
  });

  it("an expired lease is taken over; the old run's next renewal throws LeaseLost, so it writes nothing more", async () => {
    const { db, rows, clock } = fakeDb();
    const old = asLease(await take(db));
    // The old run is stuck in a long DuckDB read, renewing nothing.
    clock.now = new Date(clock.now.getTime() + LEASE_TTL_MS + minutes(1));
    const fresh = asLease(await take(db));
    expect(rows.find((r) => r.id === old.id)).toMatchObject({
      status: "failed",
      errorSummary: expect.stringContaining("lease expired"),
    });
    await expect(old.renew()).rejects.toBeInstanceOf(LeaseLost);
    await expect(fresh.renew()).resolves.toBeUndefined();
    // Releasing the old run leaves the new one's row alone.
    await old.release("completed");
    expect(rows.find((r) => r.id === fresh.id)?.status).toBe("running");
  });

  it("an expired lease not taken over is still the run's to renew", async () => {
    const { db, clock } = fakeDb();
    const run = asLease(await take(db));
    clock.now = new Date(clock.now.getTime() + LEASE_TTL_MS + minutes(1));
    await expect(run.renew()).resolves.toBeUndefined();
    expect("heldBy" in (await take(db))).toBe(true);
  });

  it("renews on its own while Node is free, and stops once released", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { db, rows, clock } = fakeDb();
    const run = asLease(await take(db));
    const start = clock.now.getTime();
    clock.now = new Date(start + minutes(5));
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_EVERY_MS);
    expect(leaseExpiresAt(rows[0]!, clock.now).getTime()).toBe(
      start + minutes(5) + LEASE_TTL_MS,
    );
    await run.release("completed");
    clock.now = new Date(start + minutes(10));
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_EVERY_MS);
    expect(leaseExpiresAt(rows[0]!, clock.now).getTime()).toBe(
      start + minutes(5) + LEASE_TTL_MS,
    );
  });

  it("logs a failed renewal without the credentials in the error", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { db } = fakeDb();
    const logs: { message: string; data?: unknown }[] = [];
    const run = asLease(
      await acquireLease(db, RUN, (message, data) => {
        logs.push({ message, data });
      }),
    );
    leases.push(run);
    const transaction = db.$transaction;
    db.$transaction = (() =>
      Promise.reject(
        new Error(
          "Can't reach database server at postgresql://app:p@ss/w0rd@ep-x.neon.tech/neondb",
        ),
      )) as unknown as typeof db.$transaction;
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_EVERY_MS);
    db.$transaction = transaction;
    expect(logs.at(-1)).toEqual({
      message: "Run lease renewal failed",
      data: {
        error:
          "Can't reach database server at postgresql://***@ep-x.neon.tech/neondb",
      },
    });
    expect(JSON.stringify(logs)).not.toMatch(/p@ss|w0rd/);
  });
});

describe("fencing", () => {
  /**
   * What the lease guards: the day's source marker and rows, as two runs
   * of the importer write them (each write a fenced transaction).
   */
  type Day = { marker: string | null; rowsFrom: string | null };
  const write = (lease: Lease, day: Day, change: Partial<Day>) =>
    lease.transaction(async () => {
      Object.assign(day, change);
    });

  it("a run that stalled past its lease writes nothing after another run took over and published", async () => {
    const { db, rows, clock } = fakeDb();
    const day: Day = { marker: null, rowsFrom: null };
    const a = asLease(await take(db));
    await a.renew();
    // A is about to write its day (v1), and the laptop sleeps.
    clock.now = new Date(clock.now.getTime() + LEASE_TTL_MS + minutes(1));
    const b = asLease(await take(db));
    await write(b, day, { marker: "running" });
    await write(b, day, { rowsFrom: "v2" });
    await write(b, day, { marker: "completed" });
    const published = { ...day };
    // A wakes: its running upsert, day write, completed and failed updates.
    for (const change of [
      { marker: "running" },
      { rowsFrom: "v1" },
      { marker: "completed" },
      { marker: "failed" },
    ]) {
      await expect(write(a, day, change)).rejects.toBeInstanceOf(LeaseLost);
    }
    expect(day).toEqual(published);
    expect(rows.find((r) => r.id === b.id)?.status).toBe("running");
  });

  it("an expired lease fences writes even before anyone takes it over", async () => {
    const { db, clock } = fakeDb();
    const day: Day = { marker: null, rowsFrom: null };
    const a = asLease(await take(db));
    clock.now = new Date(clock.now.getTime() + LEASE_TTL_MS);
    await expect(write(a, day, { rowsFrom: "v1" })).rejects.toBeInstanceOf(
      LeaseLost,
    );
    expect(day).toEqual({ marker: null, rowsFrom: null });
  });

  it("a held lease lets the write through, after the check in the same transaction", async () => {
    const { db, queries } = fakeDb();
    const day: Day = { marker: null, rowsFrom: null };
    const a = asLease(await take(db));
    queries.length = 0;
    await a.transaction(async () => {
      // The fence query ran first, in this transaction.
      expect(queries).toHaveLength(1);
      day.rowsFrom = "v1";
    });
    expect(day.rowsFrom).toBe("v1");
  });

  it("the fence locks the run's own row and reads the database clock", async () => {
    const { db, queries, rows } = fakeDb();
    const a = asLease(await take(db));
    queries.length = 0;
    await assertLeaseHeld(fakeTx(db), "streamhatchet-profile-game", a.id);
    expect(queries).toHaveLength(1);
    const { sql, values } = queries[0]!;
    expect(sql.replace(/\s+/g, " ")).toBe(
      'SELECT status, "startedAt", metadata, now() AS now FROM "IngestionRun" WHERE id = $1::uuid FOR UPDATE',
    );
    expect(values).toEqual([a.id]);
    // Not this run's row (gone, or another id): lost.
    rows.length = 0;
    await expect(
      assertLeaseHeld(fakeTx(db), "streamhatchet-profile-game", a.id),
    ).rejects.toBeInstanceOf(LeaseLost);
  });

  it("the timer leaves the row alone while a fenced transaction is open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { db, rows, clock } = fakeDb();
    const a = asLease(await take(db));
    const before = leaseExpiresAt(rows[0]!, clock.now).getTime();
    let finish!: () => void;
    const open = a.transaction(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    clock.now = new Date(clock.now.getTime() + minutes(5));
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_EVERY_MS);
    expect(leaseExpiresAt(rows[0]!, clock.now).getTime()).toBe(before);
    finish();
    await open;
    await vi.advanceTimersByTimeAsync(LEASE_RENEW_EVERY_MS);
    expect(leaseExpiresAt(rows[0]!, clock.now).getTime()).toBe(
      clock.now.getTime() + LEASE_TTL_MS,
    );
  });
});

describe("leaseHeld", () => {
  const at = (ms: number) => new Date(Date.UTC(2026, 11, 19) + ms);
  const row = (status: string, expiresAt: Date) => ({
    status,
    startedAt: at(0),
    metadata: { leaseExpiresAt: expiresAt.toISOString() },
  });
  it("is true only while the row is running and its lease ends after now", () => {
    expect(leaseHeld(row("running", at(minutes(10))), at(minutes(5)))).toBe(
      true,
    );
    expect(leaseHeld(row("running", at(minutes(10))), at(minutes(10)))).toBe(
      false,
    );
    expect(leaseHeld(row("failed", at(minutes(10))), at(minutes(5)))).toBe(
      false,
    );
    expect(leaseHeld(undefined, at(0))).toBe(false);
  });
});

describe("liveHolder", () => {
  const at = (ms: number) => new Date(Date.UTC(2026, 11, 19) + ms);
  it("is the row whose lease has not ended; an unreadable lease ends TTL after its start", () => {
    const expired = {
      id: "a",
      startedAt: at(0),
      metadata: { leaseExpiresAt: at(minutes(10)).toISOString() },
    };
    const live = {
      id: "b",
      startedAt: at(0),
      metadata: { leaseExpiresAt: at(minutes(30)).toISOString() },
    };
    const unreadable = { id: "c", startedAt: at(0), metadata: null };
    expect(liveHolder([expired, live], at(minutes(20)))?.id).toBe("b");
    expect(liveHolder([expired], at(minutes(20)))).toBeNull();
    expect(liveHolder([expired, live], at(minutes(30)))).toBeNull();
    expect(leaseExpiresAt(unreadable, at(0))).toEqual(at(LEASE_TTL_MS));
    expect(liveHolder([unreadable], at(LEASE_TTL_MS - 1))?.id).toBe("c");
  });

  it("a lease no run could have written lapses TTL after the row's start", () => {
    const forever = {
      id: "f",
      status: "running",
      startedAt: at(0),
      metadata: { leaseExpiresAt: "9999-12-31T00:00:00.000Z" },
    };
    for (const now of [at(0), at(minutes(30)), at(LEASE_TTL_MS * 3)]) {
      expect(leaseExpiresAt(forever, now)).toEqual(at(LEASE_TTL_MS));
    }
    const later = at(LEASE_TTL_MS * 3);
    expect(leaseHeld(forever, later)).toBe(false);
    expect(liveHolder([forever], later)).toBeNull();

    // Beyond now + TTL by more than the skew allowance: unreadable.
    const now = at(LEASE_TTL_MS * 3);
    const ahead = (ms: number) => ({
      startedAt: at(0),
      metadata: {
        leaseExpiresAt: new Date(
          now.getTime() + LEASE_TTL_MS + ms,
        ).toISOString(),
      },
    });
    expect(leaseExpiresAt(ahead(LEASE_CLOCK_SKEW_MS + 1), now)).toEqual(
      at(LEASE_TTL_MS),
    );
    // Within it (a reader's clock a little behind): read, capped at now + TTL.
    expect(leaseExpiresAt(ahead(LEASE_CLOCK_SKEW_MS), now)).toEqual(
      new Date(now.getTime() + LEASE_TTL_MS),
    );
  });

  it("reads a normal lease as written", () => {
    const fresh = {
      startedAt: at(0),
      metadata: { leaseExpiresAt: at(minutes(90)).toISOString() },
    };
    expect(leaseExpiresAt(fresh, at(minutes(10)))).toEqual(at(minutes(90)));
  });
});
