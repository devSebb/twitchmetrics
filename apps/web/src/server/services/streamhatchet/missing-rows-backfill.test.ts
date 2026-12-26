import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Prisma, PrismaClient } from "@twitchmetrics/database";
import { runDayTransaction } from "./db-retry";
import { planIntervalRows } from "./minute-interval-backfill";
import {
  absentChannelGameKeysSql,
  absentChannelsSql,
  applyMissingRows,
  conflictingModes,
  findAbsentKeys,
  planMissingRows,
} from "./missing-rows-backfill";
import {
  channelDayRow,
  channelGameRow,
  newMinuteIntervalCounts,
  type ChannelDayLine,
  type ChannelGameLine,
} from "./profile-game-rows";
import { acquireLease, LEASE_TTL_MS, LeaseLost, type Lease } from "./run-lease";

const DATE = "2026-12-07";
const DAY = new Date(`${DATE}T00:00:00Z`);
const flat = (sql: Prisma.Sql) => sql.text.replace(/\s+/g, " ").trim();

const cg = (
  user: string,
  game: string,
  over: Partial<ChannelGameLine> = {},
): ChannelGameLine => ({
  user_id: user,
  creator_profile_id: `00000000-0000-4000-8000-0000000000${user.padStart(2, "0")}`,
  display_name: `ch${user}`,
  game,
  game_id: null,
  airtime: 60,
  mw: 600,
  peak: 20,
  minute_state: "ok",
  minute_intervals: [[0, 60]],
  ...over,
});
const cd = (user: string): ChannelDayLine => ({
  user_id: user,
  creator_profile_id: `00000000-0000-4000-8000-0000000000${user.padStart(2, "0")}`,
  display_name: `ch${user}`,
  username: null,
  logo: null,
  followers: 10,
  start_followers: null,
  primary_game: "a",
  games: ["a"],
  languages: [],
  airtime: 60,
  mw: 600,
  peak: 20,
  peak_ts: null,
  intervals: [[0, 60]],
});

const dirs: string[] = [];
/** A scratch dir with cg.json and cd.json, one row per line as DuckDB writes. */
function dayDir(cgs: ChannelGameLine[], cds: ChannelDayLine[]): string {
  const dir = mkdtempSync(join(tmpdir(), "missing-rows-test-"));
  dirs.push(dir);
  writeFileSync(`${dir}/cg.json`, cgs.map((r) => JSON.stringify(r)).join("\n"));
  writeFileSync(`${dir}/cd.json`, cds.map((r) => JSON.stringify(r)).join("\n"));
  return dir;
}

describe("conflictingModes", () => {
  it("lets one mode through and refuses any two together", () => {
    const off = { force: false, intervalsOnly: false, missingRowsOnly: false };
    expect(conflictingModes(off)).toBeNull();
    expect(conflictingModes({ ...off, force: true })).toBeNull();
    expect(conflictingModes({ ...off, missingRowsOnly: true })).toBeNull();
    expect(
      conflictingModes({ ...off, force: true, missingRowsOnly: true }),
    ).toMatch(/^--force and --missing-rows-only go apart/);
    expect(
      conflictingModes({ ...off, intervalsOnly: true, missingRowsOnly: true }),
    ).toMatch(/^--intervals-only and --missing-rows-only go apart/);
    expect(
      conflictingModes({
        force: true,
        intervalsOnly: true,
        missingRowsOnly: true,
      }),
    ).toMatch(/^--force and --intervals-only and --missing-rows-only go apart/);
  });
});

describe("planMissingRows", () => {
  it("keys rows as stored, leaving out whole every key two rows share, as --intervals-only does", async () => {
    const cgs = [
      cg("2", "b"),
      cg("1", "Chess"),
      // Collides with "Chess" once stored, and is not exact: both skipped.
      cg("1", "Chess ", { minute_state: "empty" }),
      cg("1", "z"),
      cg("3", "Go\u0000"),
      cg("3", " Go"),
    ];
    const dir = dayDir(cgs, [cd("2"), cd("1"), cd("3"), cd("3")]);
    const plan = await planMissingRows(dir);
    expect(plan).toEqual({
      channelGames: 6,
      channelDays: 4,
      channelGameKeys: [
        { u: "1", g: "z" },
        { u: "2", g: "b" },
      ],
      duplicateKeys: 2,
      channels: ["1", "2"],
      duplicateChannels: 1,
    });
    // The same keys --intervals-only would fill.
    const intervals = planIntervalRows(
      cgs.map((r) => ({
        userId: r.user_id,
        game: r.game,
        airtime: r.airtime,
        intervals: r.minute_state === "ok" ? [[0, 60]] : null,
      })),
    );
    expect(intervals.duplicateKeys).toBe(plan.duplicateKeys);
    expect(intervals.rows.map(({ u, g }) => ({ u, g }))).toEqual(
      plan.channelGameKeys,
    );
  });
});

describe("the SQL", () => {
  it("finds the channel-game keys with no stored row: read only, one bound jsonb parameter, the unique key", () => {
    const keys = [
      { u: "1", g: "Chess" },
      { u: "2", g: "" },
    ];
    const sql = absentChannelGameKeysSql("kick", DATE, keys);
    expect(flat(sql)).toBe(
      [
        "SELECT k.u, k.g FROM jsonb_to_recordset($1::jsonb) AS k(u text, g text)",
        'WHERE NOT EXISTS ( SELECT 1 FROM "ShChannelGameDaily" AS t',
        "WHERE t.platform = $2 AND t.date = $3::date",
        'AND t."platformUserId" = k.u AND t."gameName" = k.g )',
      ].join(" "),
    );
    expect(sql.values).toEqual([JSON.stringify(keys), "kick", DATE]);
  });

  it("finds the channels with no stored day: read only, one bound jsonb parameter, the unique key", () => {
    const sql = absentChannelsSql("yt", DATE, ["1", "2"]);
    expect(flat(sql)).toBe(
      [
        "SELECT k.u FROM jsonb_array_elements_text($1::jsonb) AS k(u)",
        'WHERE NOT EXISTS ( SELECT 1 FROM "ShChannelDaily" AS t',
        'WHERE t.platform = $2 AND t.date = $3::date AND t."platformUserId" = k.u )',
      ].join(" "),
    );
    expect(sql.values).toEqual([JSON.stringify(["1", "2"]), "yt", DATE]);
  });

  it("neither writes", () => {
    for (const sql of [
      absentChannelGameKeysSql("twitch", DATE, []),
      absentChannelsSql("twitch", DATE, []),
    ]) {
      expect(flat(sql)).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/i);
    }
  });
});

/**
 * A database: the run lease (IngestionRun), the day's stored keys
 * (`storedGames` "user|game", `storedChannels`), and a log of every call in
 * order. Keys in `appearAtInsert` are not seen by the read but are there
 * when inserting (a conflict). Any other table or method touched is logged
 * as such, and fails the test.
 */
function fakeDb({
  storedGames = new Set<string>(),
  storedChannels = new Set<string>(),
  appearAtInsert = new Set<string>(),
} = {}) {
  const now = new Date(Date.UTC(2026, 11, 21, 12));
  const runs: {
    id: string;
    status: string;
    startedAt: Date;
    metadata: unknown;
  }[] = [];
  const calls: string[] = [];
  const inserted: { table: string; data: unknown[] }[] = [];
  let transactions = 0;
  const text = (query: TemplateStringsArray | Prisma.Sql) =>
    (Array.isArray(query)
      ? (query as TemplateStringsArray).join("?")
      : (query as Prisma.Sql).text
    ).replace(/\s+/g, " ");
  const queryRaw = async (
    query: TemplateStringsArray | Prisma.Sql,
    ...values: unknown[]
  ) => {
    const sql = text(query);
    calls.push(sql);
    if (/FOR UPDATE/.test(sql)) {
      const run = runs.find((r) => r.id === values[0]);
      return run ? [{ ...run, now }] : [];
    }
    if (/"ShChannelGameDaily"/.test(sql)) {
      const keys = JSON.parse((query as Prisma.Sql).values[0] as string) as {
        u: string;
        g: string;
      }[];
      return keys.filter((k) => !storedGames.has(`${k.u}|${k.g}`));
    }
    if (/"ShChannelDaily"/.test(sql)) {
      const users = JSON.parse(
        (query as Prisma.Sql).values[0] as string,
      ) as string[];
      return users.filter((u) => !storedChannels.has(u)).map((u) => ({ u }));
    }
    return [{ now }];
  };
  const ingestionRun = {
    async findMany() {
      return runs.filter((r) => r.status === "running");
    },
    async create({ data }: { data: { metadata: unknown } }) {
      const run = {
        id: `run-${runs.length + 1}`,
        status: "running",
        startedAt: now,
        metadata: data.metadata,
      };
      runs.push(run);
      return { id: run.id };
    },
    async updateMany({
      where,
      data,
    }: {
      where: { id: string };
      data: Record<string, unknown>;
    }) {
      const hit = runs.filter(
        (r) => r.id === where.id && r.status === "running",
      );
      for (const r of hit) Object.assign(r, data);
      return { count: hit.length };
    },
  };
  /** A table that only inserts, skipping keys already there. */
  const table = (
    name: string,
    stored: Set<string>,
    keyOf: (row: { platformUserId: string; gameName?: string }) => string,
  ) => ({
    async createMany({
      data,
      skipDuplicates,
    }: {
      data: { platformUserId: string; gameName?: string }[];
      skipDuplicates?: boolean;
    }) {
      calls.push(`createMany ${name} skipDuplicates=${skipDuplicates}`);
      inserted.push({ table: name, data });
      let count = 0;
      for (const row of data) {
        const key = keyOf(row);
        if (stored.has(key) || appearAtInsert.has(key)) continue;
        stored.add(key);
        count++;
      }
      return { count };
    },
  });
  const models: Record<string, unknown> = {
    $executeRaw: async (query: TemplateStringsArray | Prisma.Sql) => {
      calls.push(text(query));
      return 1;
    },
    $queryRaw: queryRaw,
    ingestionRun,
    shChannelGameDaily: table(
      "ShChannelGameDaily",
      storedGames,
      (r) => `${r.platformUserId}|${r.gameName}`,
    ),
    shChannelDaily: table(
      "ShChannelDaily",
      storedChannels,
      (r) => r.platformUserId,
    ),
  };
  /** Logs any table or method the fake does not have. */
  const tx = new Proxy(models, {
    get(target, prop) {
      if (typeof prop === "string" && !(prop in target)) {
        calls.push(`UNEXPECTED ${prop}`);
      }
      return target[prop as string];
    },
  });
  const db = {
    $transaction: (fn: (t: typeof tx) => Promise<unknown>) => {
      transactions++;
      return fn(tx);
    },
    $queryRaw: queryRaw,
    ingestionRun,
  } as unknown as PrismaClient;
  return {
    db,
    runs,
    calls,
    inserted,
    storedGames,
    storedChannels,
    transactions: () => transactions,
  };
}

const quiet = () => undefined;
const leases: Lease[] = [];
afterEach(async () => {
  for (const lease of leases.splice(0)) await lease.release("completed");
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function take(db: PrismaClient): Promise<Lease> {
  const got = await acquireLease(
    db,
    {
      jobType: "streamhatchet-profile-game",
      domain: "platform",
      scope: "profile-game",
    },
    quiet,
  );
  if ("heldBy" in got) throw new Error("expected the lease");
  leases.push(got);
  return got;
}

describe("adding a day's missing rows", () => {
  // Stored at import: channel 1 (games a, b). Linked since: 2 (a, with
  // ranges not exact) and 3 (c). 4's two rows collide once stored.
  const cgs = [
    cg("1", "a"),
    cg("1", "b"),
    cg("2", "a", { minute_state: "airtime-mismatch" }),
    cg("3", "c"),
    cg("4", "x"),
    cg("4", "x "),
  ];
  const cds = [cd("1"), cd("2"), cd("3"), cd("4")];
  const stored = () => ({
    storedGames: new Set(["1|a", "1|b"]),
    storedChannels: new Set(["1"]),
  });

  it("in one lease transaction: the fence first, the day's lock, the reads, then inserts of the absent keys only, with ON CONFLICT DO NOTHING", async () => {
    const dir = dayDir(cgs, cds);
    const plan = await planMissingRows(dir);
    const { db, calls, inserted, storedGames, storedChannels } =
      fakeDb(stored());
    const lease = await take(db);
    calls.length = 0;
    const out = await runDayTransaction(
      lease,
      "Missing rows write",
      (tx) => applyMissingRows(tx, "twitch", DATE, dir, plan),
      { log: quiet },
    );
    expect(calls).toEqual([
      expect.stringMatching(
        /^SELECT status, "startedAt", metadata.*FOR UPDATE/,
      ),
      expect.stringMatching(/^SELECT pg_advisory_xact_lock\(/),
      expect.stringMatching(/^SELECT k\.u, k\.g .*"ShChannelGameDaily"/),
      expect.stringMatching(/^SELECT k\.u .*"ShChannelDaily"/),
      "createMany ShChannelGameDaily skipDuplicates=true",
      "createMany ShChannelDaily skipDuplicates=true",
    ]);
    // Exactly the rows the full import builds from the same lines.
    const counts = newMinuteIntervalCounts();
    expect(inserted).toEqual([
      {
        table: "ShChannelGameDaily",
        data: [cgs[2]!, cgs[3]!].map((r) =>
          channelGameRow("twitch", DAY, r, counts),
        ),
      },
      {
        table: "ShChannelDaily",
        data: [cds[1]!, cds[2]!, cds[3]!].map((r) =>
          channelDayRow("twitch", DAY, r),
        ),
      },
    ]);
    // Channel 2's row goes in without ranges, as the full import would.
    expect(
      "minuteIntervals" in (inserted[0]!.data[0] as Record<string, unknown>),
    ).toBe(false);
    expect([...storedGames].sort()).toEqual(["1|a", "1|b", "2|a", "3|c"]);
    expect([...storedChannels].sort()).toEqual(["1", "2", "3", "4"]);
    expect(out.result).toMatchObject({
      missingChannelGames: 2,
      missingChannels: 3,
      channelGamesInserted: 2,
      channelsInserted: 3,
      channelGameConflicts: 0,
      channelConflicts: 0,
      minuteIntervals: {
        stored: 1,
        empty: 0,
        malformed: 0,
        "airtime-mismatch": 1,
      },
    });
    expect(out.attempts).toBe(1);
  });

  it("does nothing on a day with no rows missing but read", async () => {
    const dir = dayDir([cg("1", "a")], [cd("1")]);
    const plan = await planMissingRows(dir);
    const { db, calls, inserted } = fakeDb({
      storedGames: new Set(["1|a"]),
      storedChannels: new Set(["1"]),
    });
    const lease = await take(db);
    const out = await runDayTransaction(
      lease,
      "Missing rows write",
      (tx) => applyMissingRows(tx, "kick", DATE, dir, plan),
      { log: quiet },
    );
    expect(inserted).toEqual([]);
    expect(calls.some((c) => c.startsWith("UNEXPECTED"))).toBe(false);
    expect(out.result).toMatchObject({
      channelGamesInserted: 0,
      channelsInserted: 0,
    });
  });

  it("counts a row there by the time it is inserted as a conflict, and leaves it", async () => {
    const dir = dayDir(cgs, cds);
    const plan = await planMissingRows(dir);
    const { db } = fakeDb({
      ...stored(),
      appearAtInsert: new Set(["3|c", "3"]),
    });
    const lease = await take(db);
    const out = await runDayTransaction(
      lease,
      "Missing rows write",
      (tx) => applyMissingRows(tx, "twitch", DATE, dir, plan),
      { log: quiet },
    );
    expect(out.result).toMatchObject({
      missingChannelGames: 2,
      channelGamesInserted: 1,
      channelGameConflicts: 1,
      missingChannels: 3,
      channelsInserted: 2,
      channelConflicts: 1,
    });
  });

  it("reads and inserts in chunks and batches", async () => {
    const many = Array.from({ length: 5 }, (_, i) => cg(String(10 + i), "a"));
    const dir = dayDir(many, []);
    const plan = await planMissingRows(dir);
    const { db, calls, inserted } = fakeDb();
    const lease = await take(db);
    calls.length = 0;
    await runDayTransaction(
      lease,
      "Missing rows write",
      (tx) =>
        applyMissingRows(tx, "yt", DATE, dir, plan, {
          chunkSize: 2,
          batchSize: 2,
        }),
      { log: quiet },
    );
    expect(calls.filter((c) => c.includes("jsonb_to_recordset"))).toHaveLength(
      3,
    );
    expect(inserted.map((i) => i.data.length)).toEqual([2, 2, 1]);
  });

  it("writes nothing once the lease is lost", async () => {
    const dir = dayDir(cgs, cds);
    const plan = await planMissingRows(dir);
    const { db, calls, runs, inserted } = fakeDb(stored());
    const lease = await take(db);
    // Another run took the lease over.
    runs[0]!.status = "failed";
    runs[0]!.metadata = {
      leaseExpiresAt: new Date(
        Date.UTC(2026, 11, 21, 12) + LEASE_TTL_MS,
      ).toISOString(),
    };
    calls.length = 0;
    await expect(
      runDayTransaction(
        lease,
        "Missing rows write",
        (tx) => applyMissingRows(tx, "twitch", DATE, dir, plan),
        { log: quiet },
      ),
    ).rejects.toBeInstanceOf(LeaseLost);
    expect(calls).toEqual([expect.stringContaining("FOR UPDATE")]);
    expect(inserted).toEqual([]);
  });

  it("the dry run only reads, outside any transaction", async () => {
    const dir = dayDir(cgs, cds);
    const plan = await planMissingRows(dir);
    const { db, calls, inserted, transactions } = fakeDb(stored());
    const absent = await findAbsentKeys(db, "twitch", DATE, plan);
    expect(transactions()).toBe(0);
    expect(inserted).toEqual([]);
    expect(calls).toHaveLength(2);
    for (const sql of calls) {
      expect(sql).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b|pg_advisory/);
    }
    expect(absent.channelGames.size).toBe(2);
    expect([...absent.channels].sort()).toEqual(["2", "3", "4"]);
  });
});
