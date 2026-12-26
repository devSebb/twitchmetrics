import { afterEach, describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "@twitchmetrics/database";
import { runDayTransaction } from "./db-retry";
import {
  applyIntervalUpdates,
  chunked,
  countIntervalUpdates,
  dayLockSql,
  intervalCountSql,
  intervalsOnlyRefusal,
  intervalUpdateSql,
  countKeysWithoutRow,
  keysWithoutRowSql,
  planIntervalRows,
  storedText,
  type FileRow,
  type IntervalRow,
} from "./minute-interval-backfill";
import { acquireLease, LeaseLost, LEASE_TTL_MS, type Lease } from "./run-lease";

const row = (u: string, g: string, a = 60): IntervalRow => ({
  u,
  g,
  a,
  i: [[0, a]],
});
const flat = (sql: Prisma.Sql) => sql.text.replace(/\s+/g, " ").trim();

describe("intervalsOnlyRefusal", () => {
  it("fills only a day whose import completed from the same files", () => {
    expect(
      intervalsOnlyRefusal({ status: "completed", etag: "e1" }, "e1"),
    ).toBeNull();
    expect(
      intervalsOnlyRefusal({ status: "completed", etag: "e0" }, "e1"),
    ).toBe("files changed since the import");
    expect(intervalsOnlyRefusal({ status: "running", etag: "e1" }, "e1")).toBe(
      "import running",
    );
    expect(intervalsOnlyRefusal({ status: "failed", etag: "e1" }, "e1")).toBe(
      "import failed",
    );
    expect(intervalsOnlyRefusal(null, "e1")).toBe("never imported");
  });
});

/** A row of the file; intervals null: not valid. */
const fileRow = (
  userId: string,
  game: string,
  airtime = 60,
  intervals: IntervalRow["i"] | null = [[0, airtime]],
): FileRow => ({ userId, game, airtime, intervals });

describe("planIntervalRows", () => {
  it("sorts by key and drops every row of a key that came twice", () => {
    const { rows, keys, duplicateKeys } = planIntervalRows([
      fileRow("2", "b"),
      fileRow("1", "z"),
      fileRow("2", "a"),
      fileRow("1", "dup", 10),
      fileRow("1", "dup", 20),
    ]);
    expect(rows.map((r) => [r.u, r.g])).toEqual([
      ["1", "z"],
      ["2", "a"],
      ["2", "b"],
    ]);
    expect(rows[0]).toEqual(row("1", "z"));
    expect(keys).toEqual([
      { u: "1", g: "dup" },
      { u: "1", g: "z" },
      { u: "2", g: "a" },
      { u: "2", g: "b" },
    ]);
    expect(duplicateKeys).toBe(1);
  });

  it("keys rows by the stored game name: a valid and an invalid row whose names collide fill nothing", () => {
    const { rows, keys, duplicateKeys } = planIntervalRows([
      fileRow("1", "Chess", 60),
      fileRow("1", "Chess ", 60, null),
      fileRow("1", "Go\u0000", 30),
      fileRow("1", " Go", 30),
      fileRow("2", "   ", 5),
    ]);
    expect(rows).toEqual([row("2", "", 5)]);
    expect(keys).toEqual([
      { u: "1", g: "Chess" },
      { u: "1", g: "Go" },
      { u: "2", g: "" },
    ]);
    expect(duplicateKeys).toBe(2);
  });

  it("stores text as the importer does", () => {
    expect(storedText(" Chess\u0000 ", 300)).toBe("Chess");
    expect(storedText("abc", 2)).toBe("ab");
    expect(storedText("  ", 300)).toBeNull();
    expect(storedText(null, 300)).toBeNull();
    expect(storedText("a\ud800b", 300)).toBe("a�b");
  });

  it("chunks in order", () => {
    expect(chunked([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunked([], 2)).toEqual([]);
  });
});

describe("the SQL", () => {
  const rows = [row("11", "Chess"), row("12", "")];

  it("updates only minuteIntervals, only on stored rows with the same key and airtime, from one bound jsonb parameter", () => {
    const sql = intervalUpdateSql("twitch", "2026-12-08", rows);
    expect(flat(sql)).toBe(
      [
        "WITH r AS ( SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(u text, g text, a integer, i jsonb) ),",
        'm AS ( SELECT t."airtimeMinutes" = r.a AS same_airtime, t."minuteIntervals" IS NOT DISTINCT FROM r.i AS same_value',
        'FROM r JOIN "ShChannelGameDaily" AS t ON t.platform = $2 AND t.date = $3::date AND t."platformUserId" = r.u AND t."gameName" = r.g ),',
        'up AS ( UPDATE "ShChannelGameDaily" AS t SET "minuteIntervals" = r.i FROM r',
        'WHERE t.platform = $4 AND t.date = $5::date AND t."platformUserId" = r.u AND t."gameName" = r.g',
        'AND t."airtimeMinutes" = r.a AND t."minuteIntervals" IS DISTINCT FROM r.i RETURNING 1 )',
        "SELECT (SELECT count(*) FROM r)::int AS sent, (SELECT count(*) FROM m)::int AS matched,",
        '(SELECT count(*) FROM m WHERE NOT same_airtime)::int AS "airtimeMismatch",',
        "(SELECT count(*) FROM m WHERE same_airtime AND same_value)::int AS unchanged,",
        "(SELECT count(*) FROM up)::int AS updated",
      ].join(" "),
    );
    expect(sql.values).toEqual([
      JSON.stringify(rows),
      "twitch",
      "2026-12-08",
      "twitch",
      "2026-12-08",
    ]);
    expect(JSON.parse(sql.values[0] as string)).toEqual(rows);
    // One statement that changes one column of one table; nothing else.
    expect(flat(sql).match(/\b(UPDATE|INSERT|DELETE)\b/g)).toEqual(["UPDATE"]);
    expect(flat(sql).match(/\bSET\b[^]*?\bFROM\b/)?.[0]).toBe(
      'SET "minuteIntervals" = r.i FROM',
    );
    expect(flat(sql).match(/"Sh[A-Za-z]+"/g)).toEqual([
      '"ShChannelGameDaily"',
      '"ShChannelGameDaily"',
    ]);
  });

  it("the dry run's statement reads only", () => {
    const sql = intervalCountSql("yt", "2026-12-08", rows);
    expect(flat(sql)).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/);
    expect(flat(sql)).toContain(
      "(SELECT count(*) FROM m WHERE same_airtime AND NOT same_value)::int AS updated",
    );
    expect(sql.values).toEqual([JSON.stringify(rows), "yt", "2026-12-08"]);
  });

  it("takes the same (platform, day) lock as the full import", () => {
    const sql = dayLockSql("kick", "2026-12-08");
    expect(flat(sql)).toBe(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    );
    expect(sql.values).toEqual(["sh-profile-game:kick:2026-12-08"]);
  });

  it("counts the file's keys no stored row has, read only, from one bound jsonb parameter", () => {
    const keys = [
      { u: "11", g: "Chess" },
      { u: "12", g: "" },
    ];
    const sql = keysWithoutRowSql("kick", "2026-12-08", keys);
    expect(flat(sql)).toBe(
      [
        "SELECT count(*)::int AS missing FROM jsonb_to_recordset($1::jsonb) AS k(u text, g text)",
        'WHERE NOT EXISTS ( SELECT 1 FROM "ShChannelGameDaily" AS t',
        "WHERE t.platform = $2 AND t.date = $3::date",
        'AND t."platformUserId" = k.u AND t."gameName" = k.g )',
      ].join(" "),
    );
    expect(sql.values).toEqual([JSON.stringify(keys), "kick", "2026-12-08"]);
  });
});

/**
 * A database for the run lease (IngestionRun) that records every raw
 * statement, answers a minute-ranges chunk as if each row matched, and a
 * stored-keys count from `stored` ("platformUserId|gameName").
 */
function fakeDb(stored = new Set<string>()) {
  const now = new Date(Date.UTC(2026, 11, 21, 12));
  const runs: {
    id: string;
    status: string;
    startedAt: Date;
    metadata: unknown;
  }[] = [];
  const statements: string[] = [];
  /** The rows each UPDATE was sent. */
  const updated: unknown[][] = [];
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
    statements.push(sql);
    if (/FOR UPDATE/.test(sql)) {
      const run = runs.find((r) => r.id === values[0]);
      return run ? [{ ...run, now }] : [];
    }
    if (/NOT EXISTS/.test(sql)) {
      const keys = JSON.parse((query as Prisma.Sql).values[0] as string) as {
        u: string;
        g: string;
      }[];
      return [
        { missing: keys.filter((k) => !stored.has(`${k.u}|${k.g}`)).length },
      ];
    }
    if (/jsonb_to_recordset/.test(sql)) {
      const chunk = JSON.parse(
        (query as Prisma.Sql).values[0] as string,
      ) as unknown[];
      if (/\bUPDATE\b/.test(sql)) updated.push(chunk);
      const sent = chunk.length;
      return [
        {
          sent,
          matched: sent,
          airtimeMismatch: 0,
          unchanged: 0,
          updated: sent,
        },
      ];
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
  const tx = {
    $executeRaw: async (query: TemplateStringsArray | Prisma.Sql) => {
      statements.push(text(query));
      return 1;
    },
    $queryRaw: queryRaw,
    ingestionRun,
  };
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
    statements,
    updated,
    transactions: () => transactions,
  };
}

const quiet = () => undefined;
const leases: Lease[] = [];
afterEach(async () => {
  for (const lease of leases.splice(0)) await lease.release("completed");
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

describe("writing a day's minute ranges", () => {
  const rows = [row("1", "a"), row("2", "a"), row("3", "b")];

  it("runs in one lease transaction: the fence first, then the day's lock, then the chunks", async () => {
    const { db, statements } = fakeDb();
    const lease = await take(db);
    statements.length = 0;
    const out = await runDayTransaction(
      lease,
      "Minute ranges write",
      (tx) => applyIntervalUpdates(tx, "twitch", "2026-12-08", rows, 2),
      { log: quiet },
    );
    expect(statements).toEqual([
      expect.stringMatching(/^SELECT status, "startedAt", metadata/),
      expect.stringMatching(/^SELECT pg_advisory_xact_lock\(/),
      expect.stringMatching(/^WITH r AS .* UPDATE "ShChannelGameDaily"/),
      expect.stringMatching(/^WITH r AS .* UPDATE "ShChannelGameDaily"/),
    ]);
    expect(statements[0]).toContain("FOR UPDATE");
    expect(out.result).toEqual({
      sent: 3,
      matched: 3,
      airtimeMismatch: 0,
      unchanged: 0,
      updated: 3,
    });
    expect(out.attempts).toBe(1);
  });

  it("writes nothing once the lease is lost", async () => {
    const { db, statements, runs } = fakeDb();
    const lease = await take(db);
    // Another run took the lease over.
    runs[0]!.status = "failed";
    runs[0]!.metadata = {
      leaseExpiresAt: new Date(
        Date.UTC(2026, 11, 21, 12) + LEASE_TTL_MS,
      ).toISOString(),
    };
    statements.length = 0;
    await expect(
      runDayTransaction(
        lease,
        "Minute ranges write",
        (tx) => applyIntervalUpdates(tx, "twitch", "2026-12-08", rows),
        { log: quiet },
      ),
    ).rejects.toBeInstanceOf(LeaseLost);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("FOR UPDATE");
  });

  it("the dry run reads chunk by chunk, outside any transaction, and writes nothing", async () => {
    const { db, statements, transactions } = fakeDb();
    const out = await countIntervalUpdates(db, "yt", "2026-12-08", rows, 2);
    expect(transactions()).toBe(0);
    expect(statements).toHaveLength(2);
    for (const sql of statements) {
      expect(sql).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b|pg_advisory/);
    }
    expect(out.sent).toBe(3);
  });

  it("counts a key with no stored row whatever its rows (invalid, duplicate), and fills nothing for it", async () => {
    // Stored: 1|a and 2|Chess. The file adds an invalid row with no stored
    // row (9|x) and a colliding pair with none (8|Go).
    const { db, statements, updated } = fakeDb(new Set(["1|a", "2|Chess"]));
    const plan = planIntervalRows([
      fileRow("1", "a"),
      fileRow("2", "Chess", 60),
      fileRow("2", "Chess ", 60, null),
      fileRow("9", "x", 30, null),
      fileRow("8", "Go"),
      fileRow("8", "Go "),
    ]);
    expect(plan.rows).toEqual([row("1", "a")]);
    expect(plan.duplicateKeys).toBe(2);
    expect(
      await countKeysWithoutRow(db, "yt", "2026-12-08", plan.keys, 2),
    ).toBe(2);
    // Chunked, read only.
    expect(statements).toHaveLength(2);
    for (const sql of statements) {
      expect(sql).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/);
    }

    const lease = await take(db);
    await runDayTransaction(
      lease,
      "Minute ranges write",
      (tx) => applyIntervalUpdates(tx, "yt", "2026-12-08", plan.rows),
      { log: quiet },
    );
    // One UPDATE, sent only the one fillable row.
    expect(updated).toEqual([[row("1", "a")]]);
  });
});
