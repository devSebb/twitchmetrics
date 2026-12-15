/**
 * upsertStreamSessionFacts against a real Postgres: what a replayed or
 * corrected export leaves in the row. The merge rule lives in the SQL, so only
 * a database can show it.
 *
 * Skipped unless SESSION_FACTS_TEST=1. Needs DATABASE_URL to name a local,
 * migrated, disposable database (named qa_*, test_* or *_test). Every case
 * runs in a transaction that is rolled back.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma as db, type Prisma } from "@twitchmetrics/database";
import {
  collectTwitchSessions,
  upsertStreamSessionFacts,
  type StreamFactInput,
} from "./facts";

// Read before the imports run: Prisma loads .env files when imported, and only
// a URL the caller passed in may be written to.
const env = vi.hoisted(() => ({
  enabled: process.env.SESSION_FACTS_TEST === "1",
  url: process.env.DATABASE_URL ?? "",
}));

const TEST_DB_NAME = /^(?:(?:qa|test)_\w+|\w+_test)$/;

function assertLocalTestUrl(value: string) {
  const url = new URL(value);
  // `?host=` overrides the authority, so it must be a socket directory.
  const socket = url.searchParams.get("host");
  if (
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    (socket !== null && !socket.startsWith("/")) ||
    !TEST_DB_NAME.test(url.pathname.slice(1))
  ) {
    throw new Error("Refusing to run: DATABASE_URL is not a local test DB");
  }
}

describe.skipIf(!env.enabled)("upsertStreamSessionFacts on Postgres", () => {
  beforeAll(async () => {
    assertLocalTestUrl(env.url);
    const [server] = await db.$queryRaw<
      { name: string; addr: string | null }[]
    >`
      SELECT current_database()::text AS name,
             host(inet_server_addr()) AS addr`;
    // NULL address means a Unix socket.
    if (
      !TEST_DB_NAME.test(server?.name ?? "") ||
      ![null, "127.0.0.1", "::1"].includes(server?.addr ?? null)
    ) {
      throw new Error(
        "Refusing to run: connected server is not a local test DB",
      );
    }
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  type Sighting = Partial<StreamFactInput>;

  /** Runs `body` with a synthetic channel, then rolls everything back. */
  async function rolledBack(
    body: (ctx: {
      upsert: (
        ...sightings: Sighting[]
      ) => ReturnType<typeof upsertStreamSessionFacts>;
      /** A file read to its end: rows added one at a time, written at EOF. */
      importFile: (
        ...sightings: Sighting[]
      ) => Promise<{ rows: number; sessions: number }>;
      /**
       * A plain upsert (input possibly incomplete) that must leave the stored
       * row as it was, down to its source, title and updatedAt.
       */
      expectIgnored: (...sightings: Sighting[]) => Promise<void>;
      rows: () => Promise<
        Prisma.StreamSessionFactGetPayload<Record<string, never>>[]
      >;
    }) => Promise<void>,
  ) {
    const rollback = new Error("rollback");
    await db
      .$transaction(async (tx) => {
        const key = `synthetic-${randomUUID()}`;
        const source = await tx.streamHatchetSourceObject.create({
          data: { bucket: "synthetic", key },
        });
        const other = await tx.streamHatchetSourceObject.create({
          data: { bucket: "synthetic", key: `${key}-other` },
        });
        const base = {
          source: "streamhatchet",
          sourceObjectId: source.id,
          platform: "twitch",
          platformUserId: key,
          platformVideoId: `video-${key}`,
          platformUsername: "synthetic",
          aggregation: "basic",
          rowHash: "synthetic",
        };
        const fact = (s: Sighting) => ({ ...base, ...s }) as StreamFactInput;
        const rows = () =>
          tx.streamSessionFact.findMany({
            where: { platformUserId: key },
            orderBy: { streamBeginsAt: "asc" },
          });
        await body({
          rows,
          expectIgnored: async (...sightings) => {
            // now() is fixed within a transaction, so age the row first.
            await tx.streamSessionFact.updateMany({
              where: { platformUserId: key },
              data: { updatedAt: new Date("2000-01-01T00:00:00.000Z") },
            });
            const before = await rows();
            await upsertStreamSessionFacts(
              tx,
              sightings.map((s) =>
                fact({ ...s, sourceObjectId: other.id, sessionTitle: "part" }),
              ),
            );
            expect(await rows()).toEqual(before);
          },
          upsert: (...sightings) =>
            upsertStreamSessionFacts(tx, sightings.map(fact)),
          importFile: async (...sightings) => {
            const file = collectTwitchSessions();
            for (const sighting of sightings) file.add(fact(sighting));
            const sessions = file.sessions();
            await upsertStreamSessionFacts(tx, sessions, {
              completeFile: true,
            });
            return { rows: file.rowCount(), sessions: sessions.length };
          },
        });
        throw rollback;
      })
      // Anything else is the body's own failure; report it as it is.
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
  }

  const at = (iso: string) => new Date(`${iso}:00.000Z`);

  /**
   * As exported: airtime is not the 313 minute span, and watch time is not
   * average times airtime. Neither may be recomputed on a replay.
   */
  const exported = {
    partitionDate: at("2026-10-04T00:00"),
    streamBeginsAt: at("2026-10-03T19:56"),
    streamEndsAt: at("2026-10-04T01:09"),
    airtimeMinutes: 311,
    minutesWatched: 7018776n,
    averageViewers: 7018776 / 312,
    peakViewers: 36243,
    peakViewersAt: at("2026-10-03T21:25"),
  };

  /** `exported` as read back: Prisma may differ in a float's last digit. */
  const persisted = {
    ...exported,
    averageViewers: expect.closeTo(exported.averageViewers, 8),
  };

  it("keeps the exported numbers when a sighting is repeated in a batch and replayed", async () => {
    await rolledBack(async ({ upsert, importFile, expectIgnored, rows }) => {
      // One export row per category, so each has its own hash.
      const first = {
        ...exported,
        rowHash: "game-a",
        allGameNames: ["Game A"],
      };
      const second = {
        ...exported,
        rowHash: "game-b",
        allGameNames: ["Game B"],
      };

      expect((await upsert(first, second)).inserted).toBe(1);
      const before = await rows();
      expect(before).toMatchObject([persisted]);

      expect((await upsert(first)).inserted).toBe(0);
      const stored = await rows();
      expect(stored).toMatchObject([persisted]);
      expect(stored[0]!.averageViewers).toBe(before[0]!.averageViewers);
      expect([...stored[0]!.allGameNames].sort()).toEqual(["Game A", "Game B"]);

      // A later file corrects the session, again as one row per category.
      const later = {
        ...exported,
        partitionDate: at("2026-10-05T00:00"),
        airtimeMinutes: 311,
        minutesWatched: 6240000n,
        averageViewers: 20000,
        peakViewers: 31000,
        peakViewersAt: at("2026-10-03T22:10"),
      };
      const laterRows = [
        { ...first, ...later, rowHash: "later-a" },
        { ...second, ...later, rowHash: "later-b" },
      ];
      await expectIgnored(...laterRows);
      await importFile(...laterRows);
      const corrected = await rows();
      expect(corrected).toMatchObject([later]);
      expect([...corrected[0]!.allGameNames].sort()).toEqual([
        "Game A",
        "Game B",
      ]);

      // The original, now older, rows arrive again.
      await expectIgnored(first, second);
      await importFile(first, second);
      expect(await rows()).toMatchObject([later]);
    });
  });

  it("does not shift a merged Twitch session when one category row is retried", async () => {
    await rolledBack(async ({ upsert, expectIgnored, rows }) => {
      const bounds = {
        partitionDate: at("2026-12-13T00:00"),
        streamBeginsAt: at("2026-12-13T10:00"),
        streamEndsAt: at("2026-12-13T14:04"),
        allGameNames: [],
      };
      const a = {
        ...bounds,
        rowHash: "category-a",
        primaryGameName: "Game A",
        airtimeMinutes: 39,
        minutesWatched: 1788n,
        averageViewers: 44.7,
        peakViewers: 90,
        peakViewersAt: at("2026-12-13T10:20"),
        sessionViews: 500n,
      };
      const b = {
        ...bounds,
        rowHash: "category-b",
        primaryGameName: "Game B",
        airtimeMinutes: 204,
        minutesWatched: 12210n,
        averageViewers: 59.5609756097561,
        peakViewers: 85,
        peakViewersAt: at("2026-12-13T12:30"),
        sessionViews: 300n,
      };

      await upsert(a, b);
      const [merged] = await rows();
      expect(merged).toMatchObject({
        airtimeMinutes: 244,
        minutesWatched: 13951n,
        peakViewers: 90,
        peakViewersAt: a.peakViewersAt,
        sessionViews: 500n,
      });
      expect(merged!.averageViewers).toBeCloseTo(
        (44.7 * 39 + 59.5609756097561 * 204) / (39 + 204),
        8,
      );

      await expectIgnored(b);
    });
  });

  it("replaces all the numbers with a corrected export, and ignores an older one", async () => {
    await rolledBack(async ({ upsert, importFile, expectIgnored, rows }) => {
      // One category throughout: these are versions of one row, not a split.
      const game = { primaryGameName: "Game A", allGameNames: ["Game A"] };
      await upsert({
        ...exported,
        ...game,
        rowHash: "wrong",
        airtimeMinutes: 313,
        minutesWatched: 15650000n,
        averageViewers: 50000,
        peakViewers: 90000,
        peakViewersAt: at("2026-10-03T20:00"),
        averageViewersGlobal: 80000,
        sessionViews: 900000n,
      });

      // Same video, bounds and partition; every number lower or different.
      const corrected = {
        ...exported,
        averageViewersGlobal: 23000,
        sessionViews: 100000n,
      };
      const storedCorrection = {
        ...corrected,
        averageViewers: persisted.averageViewers,
      };
      const fix = { ...corrected, ...game, rowHash: "corrected" };
      await expectIgnored(fix);
      await importFile(fix);
      expect(await rows()).toMatchObject([storedCorrection]);

      const older = {
        ...exported,
        ...game,
        rowHash: "older",
        partitionDate: at("2026-10-03T00:00"),
        airtimeMinutes: 200,
        minutesWatched: 20000000n,
        averageViewers: 100000,
        peakViewers: 120000,
        peakViewersAt: at("2026-10-03T23:00"),
        averageViewersGlobal: 110000,
        sessionViews: 2000000n,
      };
      await expectIgnored(older);
      await importFile(older);
      expect(await rows()).toMatchObject([storedCorrection]);

      const later = {
        ...exported,
        partitionDate: at("2026-10-05T00:00"),
        airtimeMinutes: 309,
        minutesWatched: 6000000n,
        averageViewers: 19300,
        peakViewers: 30000,
        peakViewersAt: at("2026-10-03T22:10"),
        averageViewersGlobal: null,
        sessionViews: null,
      };
      const newer = { ...later, ...game, rowHash: "later" };
      await expectIgnored(newer);
      await importFile(newer);
      expect(await rows()).toMatchObject([later]);
    });
  });

  it("merges the two category rows of one YouTube video with identical bounds", async () => {
    await rolledBack(async ({ upsert, rows }) => {
      const bounds = {
        platform: "yt",
        partitionDate: at("2026-12-13T00:00"),
        streamBeginsAt: at("2026-12-13T10:00"),
        streamEndsAt: at("2026-12-13T14:04"),
      };
      const short = {
        ...bounds,
        rowHash: "category-short",
        primaryGameName: "Game A",
        allGameNames: ["Game A"],
        airtimeMinutes: 39,
        minutesWatched: 1788n,
        averageViewers: 44.7,
        peakViewers: 56,
        peakViewersAt: at("2026-12-13T10:20"),
      };
      const long = {
        ...bounds,
        rowHash: "category-long",
        primaryGameName: "Game B",
        allGameNames: ["Game B"],
        airtimeMinutes: 204,
        minutesWatched: 12210n,
        averageViewers: 59.5609756097561,
        peakViewers: 85,
        peakViewersAt: at("2026-12-13T12:30"),
      };

      await upsert(short, long);

      const stored = await rows();
      expect(stored).toMatchObject([
        {
          ...bounds,
          airtimeMinutes: 244,
          minutesWatched: 13951n,
          peakViewers: 85,
          peakViewersAt: long.peakViewersAt,
        },
      ]);
      expect(stored[0]!.averageViewers).toBeCloseTo(
        (44.7 * 39 + 59.5609756097561 * 204) / (39 + 204),
        8,
      );
      expect([...stored[0]!.allGameNames].sort()).toEqual(["Game A", "Game B"]);
    });
  });

  it("still merges a sliding YouTube stream that has one video id", async () => {
    await rolledBack(async ({ upsert, rows }) => {
      const early = {
        platform: "yt",
        partitionDate: at("2026-09-21T00:00"),
        streamBeginsAt: at("2026-09-19T00:00"),
        streamEndsAt: at("2026-09-21T23:59"),
        airtimeMinutes: 4319,
        minutesWatched: 431900n,
        averageViewers: 100,
        peakViewers: 500,
        peakViewersAt: at("2026-09-19T12:00"),
      };
      const late = {
        ...early,
        partitionDate: at("2026-09-22T00:00"),
        streamBeginsAt: at("2026-09-20T00:00"),
        streamEndsAt: at("2026-09-22T23:59"),
        minutesWatched: 863800n,
        averageViewers: 200,
        peakViewers: 400,
        peakViewersAt: at("2026-09-22T12:00"),
      };

      await upsert(early);
      await upsert(late);

      const epoch = (date: Date) => date.getTime() / 1000;
      expect(await rows()).toMatchObject([
        {
          partitionDate: late.partitionDate,
          streamBeginsAt: early.streamBeginsAt,
          streamEndsAt: late.streamEndsAt,
          airtimeMinutes: 5759,
          averageViewers: 150,
          minutesWatched: 863850n,
          peakViewers: 500,
          peakViewersAt: early.peakViewersAt,
          sightingsByDay: {
            "2026-09-21": [100, 500, epoch(early.peakViewersAt)],
            "2026-09-22": [200, 400, epoch(late.peakViewersAt)],
          },
        },
      ]);
    });
  });

  it("keeps a retried Kick stream (no video id) and keys it on its begin time", async () => {
    await rolledBack(async ({ upsert, rows }) => {
      const stream = { ...exported, platform: "kick", platformVideoId: null };
      const next = {
        ...stream,
        streamBeginsAt: at("2026-10-04T02:00"),
        streamEndsAt: at("2026-10-04T03:00"),
        airtimeMinutes: 58,
      };

      await upsert(stream, stream, next);
      const before = await rows();
      await upsert(stream);

      const stored = await rows();
      expect(stored).toMatchObject([
        { ...stream, averageViewers: persisted.averageViewers },
        { ...next, averageViewers: persisted.averageViewers },
      ]);
      expect(stored.map((row) => row.averageViewers)).toEqual(
        before.map((row) => row.averageViewers),
      );
    });
  });

  /** One category's row of a 244 minute Twitch session, as one file has it. */
  const component = (
    game: string,
    airtimeMinutes: number,
    averageViewers: number,
    peakViewers: number,
    peakTime: string,
    day = "2026-12-13",
  ) => ({
    partitionDate: at(`${day}T00:00`),
    streamBeginsAt: at("2026-12-13T10:00"),
    streamEndsAt: at("2026-12-13T14:04"),
    rowHash: `${day}-${game}`,
    primaryGameName: game,
    allGameNames: [game],
    airtimeMinutes,
    minutesWatched: BigInt(airtimeMinutes * averageViewers),
    averageViewers,
    peakViewers,
    peakViewersAt: at(`2026-12-13T${peakTime}`),
    sessionViews: BigInt(peakViewers * 10),
  });

  type Row = Prisma.StreamSessionFactGetPayload<Record<string, never>>;

  /** Everything a repeat or an older file must leave exactly as it was. */
  const totals = (row: Row) => ({
    partitionDate: row.partitionDate,
    airtimeMinutes: row.airtimeMinutes,
    minutesWatched: row.minutesWatched,
    averageViewers: row.averageViewers,
    peakViewers: row.peakViewers,
    peakViewersAt: row.peakViewersAt,
    sessionViews: row.sessionViews,
    games: [...row.allGameNames].sort(),
  });

  it("treats three category rows of one file as one session, through retries and corrections", async () => {
    await rolledBack(async ({ upsert, importFile, expectIgnored, rows }) => {
      const a = component("A", 39, 40, 60, "10:20");
      const b = component("B", 160, 50, 70, "11:30");
      const c = component("C", 45, 80, 120, "13:40");

      await upsert(a, b, c);
      const first = totals((await rows())[0]!);
      expect(first).toMatchObject({
        airtimeMinutes: 244,
        minutesWatched: 13160n, // 39*40 + 160*50 + 45*80
        averageViewers: expect.closeTo(13160 / 244, 8),
        peakViewers: 120,
        peakViewersAt: c.peakViewersAt,
        sessionViews: 1200n,
        games: ["A", "B", "C"],
      });

      for (const retry of [[a], [b], [c], [c, a, b]]) {
        await expectIgnored(...retry);
      }

      // Every number drops in the later file.
      const day = "2026-12-14";
      const later = [
        component("A", 40, 30, 50, "10:25", day),
        component("B", 150, 35, 90, "11:45", day),
        component("C", 54, 20, 45, "13:30", day),
      ];
      expect(await importFile(...later)).toEqual({ rows: 3, sessions: 1 });
      const corrected = totals((await rows())[0]!);
      expect(corrected).toMatchObject({
        partitionDate: later[0]!.partitionDate,
        airtimeMinutes: 244,
        minutesWatched: 7530n, // 40*30 + 150*35 + 54*20
        averageViewers: expect.closeTo(7530 / 244, 8),
        peakViewers: 90,
        peakViewersAt: later[1]!.peakViewersAt,
        sessionViews: 900n,
        games: ["A", "B", "C"],
      });

      await expectIgnored(a, b, c);

      // Two of the three rows of the stored file are a part, not a new group.
      await expectIgnored(later[0]!, later[1]!);

      // Neither is a part of a newer file.
      const newer = [
        component("A", 100, 10, 40, "10:30", "2026-12-15"),
        component("B", 144, 20, 55, "12:00", "2026-12-15"),
      ];
      await expectIgnored(...newer);
      await expectIgnored(newer[0]!);

      // A lone row may be a partial retry: the group stays.
      const single = {
        ...component("A", 242, 30, 50, "10:25", day),
        rowHash: "s",
      };
      await expectIgnored(single);

      // The whole file says the session is now this one row.
      await importFile(single);
      expect((await rows()).map(totals)).toMatchObject([
        {
          airtimeMinutes: 242,
          minutesWatched: 7260n,
          averageViewers: 30,
          peakViewers: 50,
          peakViewersAt: single.peakViewersAt,
          sessionViews: 500n,
          games: ["A", "B", "C"],
        },
      ]);

      // The newer file, read to its end, does correct it.
      await importFile(...newer);
      expect((await rows()).map(totals)).toMatchObject([
        {
          partitionDate: newer[0]!.partitionDate,
          airtimeMinutes: 244,
          minutesWatched: 3880n, // 100*10 + 144*20
          peakViewers: 55,
          peakViewersAt: newer[1]!.peakViewersAt,
          sessionViews: 550n,
          games: ["A", "B", "C"],
        },
      ]);
    });
  });

  it.each(["dominant first", "tiny first"])(
    "keeps a dominant category and its tiny sibling from one file (%s)",
    async (order) => {
      await rolledBack(async ({ upsert, rows }) => {
        const dominant = component("Main", 242, 100, 150, "11:00");
        const tiny = component("Tiny", 2, 222, 400, "14:02");

        await upsert(
          ...(order === "tiny first" ? [tiny, dominant] : [dominant, tiny]),
        );

        expect((await rows()).map(totals)).toMatchObject([
          {
            airtimeMinutes: 244,
            minutesWatched: 24644n, // 242*100 + 2*222
            averageViewers: expect.closeTo(24644 / 244, 8),
            peakViewers: 400,
            peakViewersAt: tiny.peakViewersAt,
            games: ["Main", "Tiny"],
          },
        ]);
      });
    },
  );

  it("keeps a corrected short session at its exported 28 of 30 minutes", async () => {
    await rolledBack(async ({ upsert, importFile, expectIgnored, rows }) => {
      const original = {
        ...component("A", 28, 100, 150, "10:10"),
        streamEndsAt: at("2026-12-13T10:30"),
      };
      const corrected = {
        ...original,
        partitionDate: at("2026-12-14T00:00"),
        rowHash: "corrected",
        minutesWatched: 2240n,
        averageViewers: 80,
        peakViewers: 130,
        peakViewersAt: at("2026-12-13T10:15"),
        sessionViews: 1300n,
      };

      await upsert(original);
      // A lone row without its whole file, from the same day or a later one.
      await expectIgnored({
        ...corrected,
        partitionDate: original.partitionDate,
      });
      await expectIgnored(corrected);

      await importFile(corrected);
      expect(await rows()).toMatchObject([corrected]);

      await expectIgnored(original);
      await importFile(original);
      expect(await rows()).toMatchObject([corrected]);
    });
  });
});
