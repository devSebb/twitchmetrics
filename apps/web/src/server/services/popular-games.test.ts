import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@twitchmetrics/database";

// The contact lookup's warning (creator-channel-eligibility.ts), read below.
const warn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({
  createLogger: () => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  ASMONGOLD,
  CAEDREL,
  DORMANT_YOUTUBE_SECONDARY,
  ISHOWSPEED,
  LOFIGIRL,
  MAIN_PROFILE,
  channel,
  creatorRow,
  fakeDb,
  freshTableDay,
  staleTableDay,
  type FakeDbData,
} from "./creator-channel-eligibility.fixtures";
import {
  getPopularGames,
  liveIntervalsByDayAndChannel,
  normalizePopularGameName,
  overlapFreeGameAirtime,
  removeGameAirtimeOverlap,
  popularGamesWindowEnd,
  popularGamesWindowStart,
  rankPopularGameContributions,
  snapshotToPopularGameContribution,
} from "./popular-games";

describe("popular game ranking", () => {
  it("normalizes equivalent game names into one identity", () => {
    const ranked = rankPopularGameContributions(
      [
        {
          gameName: "  Grand   Theft Auto V ",
          platform: "twitch",
          minutesWatched: 600n,
          airtimeMinutes: 10,
          sessionCount: 1,
          observationCount: 0,
          estimated: false,
        },
        {
          gameName: "grand theft auto v",
          platform: "kick",
          minutesWatched: 400n,
          airtimeMinutes: 5,
          sessionCount: 1,
          observationCount: 0,
          estimated: false,
        },
      ],
      6,
    );

    expect(normalizePopularGameName("  GRAND   THEFT AUTO V ")).toBe(
      "grand theft auto v",
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0]).toMatchObject({
      minutesWatched: 1000n,
      airtimeMinutes: 15,
      sessionCount: 2,
      platforms: ["kick", "twitch"],
    });
  });

  it("ranks by watch time, then Air Time, then real sessions", () => {
    const ranked = rankPopularGameContributions(
      [
        {
          gameName: "Many snapshots",
          platform: "twitch",
          minutesWatched: 900n,
          airtimeMinutes: 100,
          sessionCount: 10,
          observationCount: 0,
          estimated: false,
        },
        {
          gameName: "Audience winner",
          platform: "twitch",
          minutesWatched: 1000n,
          airtimeMinutes: 1,
          sessionCount: 1,
          observationCount: 0,
          estimated: false,
        },
        {
          gameName: "Air Time winner",
          platform: "kick",
          minutesWatched: 900n,
          airtimeMinutes: 120,
          sessionCount: 1,
          observationCount: 0,
          estimated: false,
        },
      ],
      3,
    );

    // Hours watched first (Stream Hatchet BI's order); air time breaks ties.
    expect(ranked.map((game) => game.gameName)).toEqual([
      "Audience winner",
      "Air Time winner",
      "Many snapshots",
    ]);
  });

  it("keeps observation-only games below any game with measured airtime", () => {
    const ranked = rankPopularGameContributions(
      [
        {
          gameName: "Observed only",
          platform: "twitch",
          minutesWatched: 100_000n,
          // 500 live samples, not 500 minutes of airtime.
          airtimeMinutes: 500,
          sessionCount: 0,
          observationCount: 500,
          estimated: true,
        },
        {
          gameName: "Measured",
          platform: "twitch",
          minutesWatched: 60n,
          airtimeMinutes: 30,
          sessionCount: 1,
          observationCount: 0,
          estimated: false,
        },
      ],
      3,
    );

    expect(ranked.map((game) => game.gameName)).toEqual([
      "Measured",
      "Observed only",
    ]);
  });

  it("rejects an offline snapshot even when its configured game is present", () => {
    expect(
      snapshotToPopularGameContribution({
        platform: "twitch",
        extendedMetrics: {
          IS_LIVE: 0,
          CURRENT_GAME: "Just Chatting",
          CURRENT_GAME_ID: "509658",
          AVG_VIEWERS: 1200,
        },
      }),
    ).toBeNull();
  });

  it("counts a live snapshot as an observation, never as a stream", () => {
    expect(
      snapshotToPopularGameContribution({
        platform: "twitch",
        extendedMetrics: {
          IS_LIVE: 1,
          CURRENT_GAME: "Just Chatting",
          CURRENT_GAME_ID: "509658",
          LIVE_VIEWER_COUNT: 1200,
        },
      }),
    ).toMatchObject({
      minutesWatched: 1200n,
      airtimeMinutes: 1,
      sessionCount: 0,
      observationCount: 1,
      estimated: true,
    });
  });

  it("uses one 30-day boundary for every queried source", async () => {
    // Since 2026-12-14 the window is the last 30 complete UTC days: both
    // ends are UTC midnights and today is not in it.
    const now = new Date("2026-07-20T12:00:00.000Z");
    const since = popularGamesWindowStart(now);
    const until = popularGamesWindowEnd(now);
    expect(since).toEqual(new Date("2026-06-20T00:00:00.000Z"));
    expect(until).toEqual(new Date("2026-07-20T00:00:00.000Z"));
    const fileFindMany = vi.fn().mockResolvedValue([]);
    const platformAccountFindMany = vi.fn().mockResolvedValue([]);
    const rollupFindMany = vi.fn().mockResolvedValue([]);
    const sessionFindMany = vi.fn().mockResolvedValue([]);
    const snapshotFindMany = vi.fn().mockResolvedValue([
      {
        platform: "twitch",
        snapshotAt: new Date("2026-07-10T12:00:00.000Z"),
        extendedMetrics: {
          IS_LIVE: true,
          CURRENT_GAME: "Unlinked Game",
          LIVE_VIEWER_COUNT: 75,
        },
      },
    ]);
    const gameFindMany = vi.fn().mockResolvedValue([]);
    const prisma = {
      platformAccount: { findMany: platformAccountFindMany },
      shChannelGameDaily: { findMany: fileFindMany },
      shChannelDaily: { findMany: fileFindMany },
      channelGameDailyRollup: { findMany: rollupFindMany },
      streamSessionFact: { findMany: sessionFindMany },
      metricSnapshot: { findMany: snapshotFindMany },
      game: { findMany: gameFindMany },
      platformGameMapping: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const games = await getPopularGames(prisma, {
      creatorProfileId: "creator-id",
      limit: 6,
      now,
    });

    // The two daily files: the 30 days by name, 06-20 to 07-19.
    expect(fileFindMany).toHaveBeenCalledTimes(2);
    for (const [args] of fileFindMany.mock.calls) {
      const days = (args.where.date.in as Date[]).map((day) =>
        day.toISOString().slice(0, 10),
      );
      expect(days).toHaveLength(30);
      expect(days[0]).toBe("2026-06-20");
      expect(days.at(-1)).toBe("2026-07-19");
    }
    expect(rollupFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ date: { gte: since, lt: until } }),
      }),
    );
    expect(sessionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // Three days earlier: streams that began before the window can
        // still be live inside it.
        where: expect.objectContaining({
          streamBeginsAt: {
            gte: new Date(since.getTime() - 3 * 24 * 60 * 60 * 1000),
            lt: until,
          },
        }),
      }),
    );
    expect(snapshotFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          snapshotAt: { gte: since, lt: until },
        }),
      }),
    );
    expect(games).toEqual([
      expect.objectContaining({
        gameName: "Unlinked Game",
        slug: null,
        streamCount: 0,
        observationCount: 1,
        measurement: "observed",
      }),
    ]);
  });
  it("ranks SH's names for one game as one row, linked to the catalog game", async () => {
    const rollup = (gameName: string, minutesWatched: bigint) => ({
      platform: "twitch",
      platformUserId: "channel-1",
      date: new Date("2026-07-10T00:00:00.000Z"),
      gameName,
      sessionCount: 1,
      airtimeMinutes: 60,
      minutesWatched,
    });
    const catalog = [
      { id: "cs2", name: "Counter-Strike 2", slug: "counter-strike-2" },
    ];
    const prisma = {
      platformAccount: { findMany: vi.fn().mockResolvedValue([]) },
      shChannelGameDaily: { findMany: vi.fn().mockResolvedValue([]) },
      shChannelDaily: { findMany: vi.fn().mockResolvedValue([]) },
      channelGameDailyRollup: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            rollup("Counter-Strike", 6_000n),
            rollup("counter-strike 2", 3_000n),
          ]),
      },
      streamSessionFact: { findMany: vi.fn().mockResolvedValue([]) },
      metricSnapshot: { findMany: vi.fn().mockResolvedValue([]) },
      game: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce(catalog)
          .mockResolvedValue([
            { ...catalog[0], coverImageUrl: null, twitchGameId: null },
          ]),
      },
      platformGameMapping: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { platformGameName: "Counter-Strike", gameId: "cs2" },
          ]),
      },
    } as unknown as PrismaClient;

    const games = await getPopularGames(prisma, {
      creatorProfileId: "creator-id",
      limit: 6,
    });

    expect(games).toEqual([
      expect.objectContaining({
        gameName: "Counter-Strike 2",
        slug: "counter-strike-2",
        streamCount: 2,
        airtimeMinutes: 120,
      }),
    ]);
  });
});

/**
 * A creator's game airtime counts time once across channels, as Stream
 * Hatchet BI's combined view does (QA round 3, 2026-11).
 */
describe("overlapFreeGameAirtime", () => {
  it("leaves a single channel as it is", () => {
    expect(
      overlapFreeGameAirtime([{ airtimeMinutes: 200, live: [[0, 300]] }]),
    ).toBe(200);
  });

  it("counts a simulcast once", () => {
    // TheBurntPeanut: the same 4 h stream on Twitch and Kick, half of it
    // on this game.
    expect(
      overlapFreeGameAirtime([
        { airtimeMinutes: 120, live: [[600, 840]] },
        { airtimeMinutes: 120, live: [[600, 840]] },
      ]),
    ).toBeCloseTo(120);
  });

  it("does not add a live stream on top of a 24/7 channel", () => {
    // HasanAbi: 8 h live while the waiting room runs all day.
    expect(
      overlapFreeGameAirtime([
        { airtimeMinutes: 480, live: [[900, 1380]] },
        { airtimeMinutes: 1440, live: [[0, 1440]] },
      ]),
    ).toBeCloseTo(1440);
  });

  it("adds channels that were live at different times", () => {
    expect(
      overlapFreeGameAirtime([
        { airtimeMinutes: 180, live: [[0, 180]] },
        { airtimeMinutes: 180, live: [[600, 780]] },
      ]),
    ).toBeCloseTo(360);
  });

  it("stays between the largest channel and the sum on a partial overlap", () => {
    const airtime = overlapFreeGameAirtime([
      { airtimeMinutes: 100, live: [[0, 200]] },
      { airtimeMinutes: 300, live: [[100, 400]] },
    ]);
    expect(airtime).toBeGreaterThanOrEqual(300);
    expect(airtime).toBeLessThanOrEqual(400);
    // 0-100 at half share, 100-400 at full share.
    expect(airtime).toBeCloseTo(350);
  });

  it("adds a channel with no known live time in full", () => {
    expect(
      overlapFreeGameAirtime([
        { airtimeMinutes: 60, live: [] },
        { airtimeMinutes: 90, live: [[0, 90]] },
      ]),
    ).toBeCloseTo(150);
  });
});

describe("liveIntervalsByDayAndChannel", () => {
  it("splits a stream at UTC midnight", () => {
    const live = liveIntervalsByDayAndChannel([
      {
        channelKey: "twitch:1",
        beginsAt: new Date("2026-11-10T22:00:00Z"),
        endsAt: new Date("2026-11-11T03:00:00Z"),
      },
    ]);
    expect(live.get("2026-11-10 twitch:1")).toEqual([[1320, 1440]]);
    expect(live.get("2026-11-11 twitch:1")).toEqual([[0, 180]]);
  });
});

describe("removeGameAirtimeOverlap", () => {
  const row = (
    channelKey: string,
    gameName: string,
    airtimeMinutes: number,
    dayKey = "2026-11-10",
  ) => ({
    gameName,
    platform: "twitch" as const,
    minutesWatched: 1000n,
    airtimeMinutes,
    sessionCount: 1,
    observationCount: 0,
    estimated: false,
    dayKey,
    channelKey,
  });

  it("scales a game's rows of one day down and keeps watch time", () => {
    const rows = [
      row("twitch:main", "Rob Run", 120),
      row("kick:main", "rob run", 120),
      row("twitch:main", "Rob Run", 120, "2026-11-11"),
    ];
    removeGameAirtimeOverlap(
      rows,
      new Map([
        ["2026-11-10 twitch:main", [[600, 720]]],
        ["2026-11-10 kick:main", [[600, 720]]],
      ]),
    );
    expect(rows[0]!.airtimeMinutes + rows[1]!.airtimeMinutes).toBeCloseTo(120);
    // Another day, one channel: untouched.
    expect(rows[2]!.airtimeMinutes).toBe(120);
    expect(rows.every((r) => r.minutesWatched === 1000n)).toBe(true);
  });

  it("leaves different games on overlapping channels alone", () => {
    const rows = [
      row("twitch:main", "Rob Run", 120),
      row("twitch:reruns", "Always On", 1440),
    ];
    removeGameAirtimeOverlap(
      rows,
      new Map([
        ["2026-11-10 twitch:main", [[600, 720]]],
        ["2026-11-10 twitch:reruns", [[0, 1440]]],
      ]),
    );
    expect(rows.map((r) => r.airtimeMinutes)).toEqual([120, 1440]);
  });

  /**
   * AlphaKep's Rocket League on Twitch and YouTube at once (QA round 3,
   * .team/logs/T-3-run2.txt): the file's minutes per channel and the exact
   * union of Stream Hatchet's stretches. The intervals below are shaped to
   * give those figures. No live time is passed: the estimate would then add
   * the channels up.
   */
  const timedRow = (
    channelKey: string,
    airtimeMinutes: number,
    minuteIntervals: [number, number][] | null,
    dayKey: string,
  ) => ({
    ...row(channelKey, "Rocket League", airtimeMinutes, dayKey),
    minuteIntervals,
  });

  it("AlphaKep 2026-11-19 Rocket League: Twitch 445 + YouTube 342 file minutes are 523 together, the exact union", () => {
    const rows = [
      timedRow("twitch:115994925", 445, [[600, 1045]], "2026-11-19"),
      timedRow(
        "youtube:UCG4lp2gYoPTnsOFySJyEsmg",
        342,
        [
          [781, 1045],
          [1100, 1178],
        ],
        "2026-11-19",
      ),
    ];
    removeGameAirtimeOverlap(rows, new Map());
    expect(rows[0]!.airtimeMinutes + rows[1]!.airtimeMinutes).toBeCloseTo(523);
    expect(rows.every((r) => r.minutesWatched === 1000n)).toBe(true);
  });

  it("AlphaKep 2026-11-22 Rocket League: Twitch 329 + YouTube 338 file minutes are 442 together, the exact union", () => {
    const rows = [
      timedRow("twitch:115994925", 329, [[700, 1029]], "2026-11-22"),
      timedRow(
        "youtube:UCG4lp2gYoPTnsOFySJyEsmg",
        338,
        [
          [804, 1029],
          [1100, 1213],
        ],
        "2026-11-22",
      ),
    ];
    removeGameAirtimeOverlap(rows, new Map());
    expect(rows[0]!.airtimeMinutes + rows[1]!.airtimeMinutes).toBeCloseTo(442);
  });

  it("a day where one channel has no minutes keeps the estimate, unchanged", () => {
    const live = new Map<string, [number, number][]>([
      ["2026-11-19 twitch:115994925", [[600, 1045]]],
      ["2026-11-19 youtube:UCG4lp2gYoPTnsOFySJyEsmg", [[781, 1178]]],
    ]);
    const mixed = [
      timedRow("twitch:115994925", 445, [[600, 1045]], "2026-11-19"),
      timedRow("youtube:UCG4lp2gYoPTnsOFySJyEsmg", 342, null, "2026-11-19"),
    ];
    const untimed = [
      row("twitch:115994925", "Rocket League", 445, "2026-11-19"),
      row(
        "youtube:UCG4lp2gYoPTnsOFySJyEsmg",
        "Rocket League",
        342,
        "2026-11-19",
      ),
    ];
    removeGameAirtimeOverlap(mixed, live);
    removeGameAirtimeOverlap(untimed, live);
    expect(mixed.map((r) => r.airtimeMinutes)).toEqual(
      untimed.map((r) => r.airtimeMinutes),
    );
    expect(mixed[0]!.airtimeMinutes + mixed[1]!.airtimeMinutes).not.toBeCloseTo(
      523,
    );
  });

  it("a row of the game's day without a channel (session, snapshot) keeps the estimate and is not scaled", () => {
    const live = new Map<string, [number, number][]>([
      ["2026-11-19 twitch:115994925", [[600, 1045]]],
      ["2026-11-19 youtube:UCG4lp2gYoPTnsOFySJyEsmg", [[600, 1045]]],
    ]);
    const { channelKey: _none, ...session } = row(
      "kick:alphakep",
      "Rocket League",
      60,
      "2026-11-19",
    );
    const rows = [
      timedRow("twitch:115994925", 445, [[600, 1045]], "2026-11-19"),
      timedRow(
        "youtube:UCG4lp2gYoPTnsOFySJyEsmg",
        342,
        [
          [781, 1045],
          [1100, 1178],
        ],
        "2026-11-19",
      ),
      session,
    ];
    removeGameAirtimeOverlap(rows, live);
    // Estimated: both channels live 600-1045, Twitch on the game all of it.
    expect(rows[0]!.airtimeMinutes + rows[1]!.airtimeMinutes).toBeCloseTo(445);
    expect(session.airtimeMinutes).toBe(60);
  });

  it("leaves a single channel's day as it is, minutes or not", () => {
    const rows = [
      timedRow("twitch:115994925", 445, [[600, 1045]], "2026-11-19"),
    ];
    removeGameAirtimeOverlap(rows, new Map());
    expect(rows[0]!.airtimeMinutes).toBe(445);
  });
});

describe("getPopularGames with Stream Hatchet's channel and game file", () => {
  const date = new Date("2026-11-20T00:00:00.000Z");
  const fileRow = (
    platform: string,
    gameName: string,
    airtimeMinutes: number,
    minutesWatched: bigint,
  ) => ({
    platform,
    platformUserId: "main",
    date,
    gameName,
    airtimeMinutes,
    minutesWatched,
  });

  it("takes a platform from the file and leaves its rollups out", async () => {
    const prisma = {
      platformAccount: { findMany: vi.fn().mockResolvedValue([]) },
      shChannelGameDaily: {
        findMany: vi.fn().mockResolvedValue([
          fileRow("twitch", "Rob Run", 120, 12_000n),
          fileRow("kick", "Rob Run", 120, 6_000n),
          // A YouTube stream with no game tagged.
          fileRow("yt", "", 300, 9_000n),
        ]),
      },
      shChannelDaily: {
        findMany: vi.fn().mockResolvedValue([
          {
            platform: "twitch",
            platformUserId: "main",
            date,
            intervals: [[600, 720]],
          },
          {
            platform: "kick",
            platformUserId: "main",
            date,
            intervals: [[600, 720]],
          },
        ]),
      },
      channelGameDailyRollup: {
        findMany: vi.fn().mockResolvedValue([
          {
            platform: "twitch",
            platformUserId: "main",
            date,
            gameName: "Rob Run",
            sessionCount: 1,
            airtimeMinutes: 500,
            minutesWatched: 50_000n,
          },
          {
            platform: "ytg",
            platformUserId: "main",
            date,
            gameName: "Old Game",
            sessionCount: 1,
            airtimeMinutes: 500,
            minutesWatched: 50_000n,
          },
        ]),
      },
      streamSessionFact: { findMany: vi.fn().mockResolvedValue([]) },
      metricSnapshot: { findMany: vi.fn().mockResolvedValue([]) },
      game: { findMany: vi.fn().mockResolvedValue([]) },
      platformGameMapping: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const games = await getPopularGames(prisma, {
      creatorProfileId: "creator-id",
      limit: 6,
      now: new Date("2026-11-27T12:00:00.000Z"),
    });

    // The simulcast counts once (120 minutes, not 240); watch time adds up.
    expect(games).toEqual([
      expect.objectContaining({
        gameName: "Rob Run",
        airtimeMinutes: 120,
        avgViewers: 150,
        platforms: ["kick", "twitch"],
        measurement: "measured",
      }),
    ]);
  });

  describe("AlphaKep's Rocket League with the file's minutes", () => {
    const timedRow = (
      platform: string,
      platformUserId: string,
      day: string,
      airtimeMinutes: number,
      minuteIntervals: unknown,
    ) => ({
      platform,
      platformUserId,
      date: new Date(`${day}T00:00:00.000Z`),
      gameName: "Rocket League",
      airtimeMinutes,
      minutesWatched: 100_000n,
      minuteIntervals,
    });
    const popularGames = (
      fileRows: unknown[],
      fileDays: unknown[] = [],
      sessions: unknown[] = [],
      snapshots: unknown[] = [],
    ) =>
      getPopularGames(
        {
          platformAccount: { findMany: vi.fn().mockResolvedValue([]) },
          shChannelGameDaily: { findMany: vi.fn().mockResolvedValue(fileRows) },
          shChannelDaily: { findMany: vi.fn().mockResolvedValue(fileDays) },
          channelGameDailyRollup: { findMany: vi.fn().mockResolvedValue([]) },
          streamSessionFact: { findMany: vi.fn().mockResolvedValue(sessions) },
          metricSnapshot: { findMany: vi.fn().mockResolvedValue(snapshots) },
          game: { findMany: vi.fn().mockResolvedValue([]) },
          platformGameMapping: { findMany: vi.fn().mockResolvedValue([]) },
        } as unknown as PrismaClient,
        {
          creatorProfileId: "creator-id",
          limit: 6,
          now: new Date("2026-11-27T12:00:00.000Z"),
        },
      );

    it("2026-11-19 and 2026-11-22: 523 + 442 minutes, the exact unions", async () => {
      const games = await popularGames([
        timedRow("twitch", "115994925", "2026-11-19", 445, [[600, 1045]]),
        timedRow("yt", "UCG4lp2gYoPTnsOFySJyEsmg", "2026-11-19", 342, [
          [781, 1045],
          [1100, 1178],
        ]),
        timedRow("twitch", "115994925", "2026-11-22", 329, [[700, 1029]]),
        timedRow("yt", "UCG4lp2gYoPTnsOFySJyEsmg", "2026-11-22", 338, [
          [804, 1029],
          [1100, 1213],
        ]),
      ]);
      expect(games).toEqual([
        expect.objectContaining({
          gameName: "Rocket League",
          airtimeMinutes: 523 + 442,
          platforms: ["twitch", "youtube"],
        }),
      ]);
    });

    it("minutes that do not add up to the row's airtime are not used: the estimate counts", async () => {
      const days = [
        {
          platform: "twitch",
          platformUserId: "115994925",
          date: new Date("2026-11-19T00:00:00.000Z"),
          intervals: [[600, 1045]],
        },
        {
          platform: "yt",
          platformUserId: "UCG4lp2gYoPTnsOFySJyEsmg",
          date: new Date("2026-11-19T00:00:00.000Z"),
          intervals: [[600, 1045]],
        },
      ];
      const [estimated] = await popularGames(
        [
          timedRow("twitch", "115994925", "2026-11-19", 445, null),
          timedRow("yt", "UCG4lp2gYoPTnsOFySJyEsmg", "2026-11-19", 342, null),
        ],
        days,
      );
      const [guarded] = await popularGames(
        [
          timedRow("twitch", "115994925", "2026-11-19", 445, [[600, 1045]]),
          // 100 minutes stored for a row of 342.
          timedRow("yt", "UCG4lp2gYoPTnsOFySJyEsmg", "2026-11-19", 342, [
            [1100, 1200],
          ]),
        ],
        days,
      );
      expect(estimated!.airtimeMinutes).toBe(445);
      expect(guarded!.airtimeMinutes).toBe(estimated!.airtimeMinutes);
    });

    /**
     * A third channel with the game that day from a source without minutes
     * (Kick, not in the file): it counts in full, so the day stays on the
     * estimate rather than an exact union with a guess added on top. The
     * two timed rows alone would give 523; the estimate gives 445.
     */
    describe("a third channel without minutes on the same day and game", () => {
      const timedPair = [
        timedRow("twitch", "115994925", "2026-11-19", 445, [[600, 1045]]),
        timedRow("yt", "UCG4lp2gYoPTnsOFySJyEsmg", "2026-11-19", 342, [
          [781, 1045],
          [1100, 1178],
        ]),
      ];
      const liveDays = ["twitch", "yt"].map((platform, i) => ({
        platform,
        platformUserId: i === 0 ? "115994925" : "UCG4lp2gYoPTnsOFySJyEsmg",
        date: new Date("2026-11-19T00:00:00.000Z"),
        intervals: [[600, 1045]],
      }));

      it("a Kick session: the file's two channels are estimated (445), the session adds its 60", async () => {
        const [game] = await popularGames(timedPair, liveDays, [
          {
            platform: "kick",
            platformUserId: "alphakep",
            streamBeginsAt: new Date("2026-11-19T10:00:00.000Z"),
            streamEndsAt: new Date("2026-11-19T11:00:00.000Z"),
            primaryGameName: "Rocket League",
            airtimeMinutes: 60,
            minutesWatched: 6_000n,
          },
        ]);
        expect(game).toEqual(
          expect.objectContaining({
            airtimeMinutes: 445 + 60,
            platforms: ["kick", "twitch", "youtube"],
          }),
        );
      });

      it("a Kick snapshot: the file's two channels are estimated (445), the reading adds its 1", async () => {
        const [game] = await popularGames(
          timedPair,
          liveDays,
          [],
          [
            {
              platform: "kick",
              snapshotAt: new Date("2026-11-19T10:00:00.000Z"),
              extendedMetrics: {
                IS_LIVE: true,
                CURRENT_GAME: "Rocket League",
                LIVE_VIEWER_COUNT: 50,
              },
            },
          ],
        );
        expect(game).toEqual(
          expect.objectContaining({
            airtimeMinutes: 445 + 1,
            measurement: "mixed",
          }),
        );
      });

      it("on another day the session leaves the exact union alone", async () => {
        const [game] = await popularGames(timedPair, liveDays, [
          {
            platform: "kick",
            platformUserId: "alphakep",
            streamBeginsAt: new Date("2026-11-20T10:00:00.000Z"),
            streamEndsAt: new Date("2026-11-20T11:00:00.000Z"),
            primaryGameName: "Rocket League",
            airtimeMinutes: 60,
            minutesWatched: 6_000n,
          },
        ]);
        expect(game!.airtimeMinutes).toBe(523 + 60);
      });
    });
  });
});

describe("getPopularGames window and the creator's contact", () => {
  beforeEach(() => warn.mockClear());

  // Today is 12-14: the window is 11-14 to 12-13.
  const NOW = new Date("2026-12-14T12:00:00.000Z");
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

  /** A day of the channel and game file. A merge files a copy's rows under the profile. */
  const gameDay = (
    platformUserId: string,
    date: string,
    gameName: string,
    airtimeMinutes: number,
    minutesWatched: bigint,
    platform = "twitch",
  ) => ({
    platform,
    platformUserId,
    creatorProfileId: MAIN_PROFILE,
    date: day(date),
    gameName,
    airtimeMinutes,
    minutesWatched,
  });
  const liveDay = (
    platformUserId: string,
    date: string,
    intervals: [number, number][],
    platform = "twitch",
  ) => ({
    platform,
    platformUserId,
    creatorProfileId: MAIN_PROFILE,
    date: day(date),
    intervals,
  });
  const rollup = (
    platformUserId: string,
    date: string,
    gameName: string,
    platform = "twitch",
  ) => ({
    platform,
    platformUserId,
    creatorProfileId: MAIN_PROFILE,
    date: day(date),
    gameName,
    sessionCount: 1,
    airtimeMinutes: 60,
    minutesWatched: 6_000n,
  });
  const session = (
    platformUserId: string,
    beginsAt: string,
    endsAt: string,
    primaryGameName: string,
    platform = "twitch",
  ) => ({
    platform,
    platformUserId,
    creatorProfileId: MAIN_PROFILE,
    streamBeginsAt: new Date(beginsAt),
    streamEndsAt: new Date(endsAt),
    primaryGameName,
    airtimeMinutes: Math.round(
      (Date.parse(endsAt) - Date.parse(beginsAt)) / 60_000,
    ),
    minutesWatched: 6_000n,
  });

  /** [game, airtime minutes, average viewers] per row. */
  async function games(data: FakeDbData) {
    const list = await getPopularGames(fakeDb(data).client, {
      creatorProfileId: MAIN_PROFILE,
      limit: 12,
      now: NOW,
    });
    return list.map((g) => [g.gameName, g.airtimeMinutes, g.avgViewers]);
  }

  describe("window: the last 30 complete UTC days", () => {
    const ownChannels = [
      channel("main-tw"),
      channel("main-kick", { platform: "kick" }),
      channel("UC-main", { platform: "youtube" }),
    ];

    it("a row dated today is excluded; D-30 is included; D-1 is included (file, rollups, sessions)", async () => {
      const names = (
        await games({
          channels: ownChannels,
          // Twitch from the file, Kick from the rollups, YouTube from the
          // sessions: each platform takes its strongest source.
          shChannelGameDaily: [
            gameDay("main-tw", "2026-11-13", "File D-31", 60, 6_000n),
            gameDay("main-tw", "2026-11-14", "File D-30", 60, 6_000n),
            gameDay("main-tw", "2026-12-13", "File D-1", 60, 6_000n),
            gameDay("main-tw", "2026-12-14", "File today", 60, 6_000n),
          ],
          channelGameDailyRollup: [
            rollup("main-kick", "2026-11-13", "Rollup D-31", "kick"),
            rollup("main-kick", "2026-11-14", "Rollup D-30", "kick"),
            rollup("main-kick", "2026-12-13", "Rollup D-1", "kick"),
            rollup("main-kick", "2026-12-14", "Rollup today", "kick"),
          ],
          streamSessionFact: [
            session(
              "UC-main",
              "2026-11-13T23:00:00Z",
              "2026-11-14T02:00:00Z",
              "Session began D-31",
              "yt",
            ),
            session(
              "UC-main",
              "2026-11-14T00:30:00Z",
              "2026-11-14T02:30:00Z",
              "Session D-30",
              "yt",
            ),
            session(
              "UC-main",
              "2026-12-13T20:00:00Z",
              "2026-12-13T22:00:00Z",
              "Session D-1",
              "yt",
            ),
            session(
              "UC-main",
              "2026-12-14T01:00:00Z",
              "2026-12-14T03:00:00Z",
              "Session began today",
              "yt",
            ),
          ],
        })
      ).map(([name]) => name);
      expect(names.sort()).toEqual([
        "File D-1",
        "File D-30",
        "Rollup D-1",
        "Rollup D-30",
        "Session D-1",
        "Session D-30",
      ]);
    });

    it("a session that began yesterday and ran into today counts whole, on the day it began", async () => {
      expect(
        await games({
          channels: ownChannels,
          streamSessionFact: [
            session(
              "UC-main",
              "2026-12-13T22:00:00Z",
              "2026-12-14T03:00:00Z",
              "Overnight",
              "yt",
            ),
          ],
        }),
      ).toEqual([["Overnight", 300, 20]]);
    });

    it("a live reading of today is excluded; D-30 and D-1 are included (snapshots)", async () => {
      const reading = (snapshotAt: string, game: string) => ({
        creatorProfileId: MAIN_PROFILE,
        platform: "twitch",
        snapshotAt: new Date(snapshotAt),
        extendedMetrics: {
          IS_LIVE: true,
          CURRENT_GAME: game,
          LIVE_VIEWER_COUNT: 100,
        },
      });
      const names = (
        await games({
          channels: ownChannels,
          metricSnapshot: [
            reading("2026-11-13T23:59:00Z", "Reading D-31"),
            reading("2026-11-14T00:00:00Z", "Reading D-30"),
            reading("2026-12-13T23:59:00Z", "Reading D-1"),
            reading("2026-12-14T00:00:00Z", "Reading today"),
          ],
        })
      ).map(([name]) => name);
      expect(names.sort()).toEqual(["Reading D-1", "Reading D-30"]);
    });
  });

  /**
   * IShowSpeed, QA 2026-12-13: Kassan247's 13,720 minutes of "Always On" on
   * 12-02..12-13, filed under the profile by the merge, next to the main
   * channel's games.
   */
  const alwaysOn = Array.from({ length: 12 }, (_, i) => {
    const date = `2026-12-${String(i + 2).padStart(2, "0")}`;
    const minutes = i < 11 ? 1_144 : 1_136;
    return {
      game: gameDay("kassan247", date, "Always On", minutes, BigInt(minutes)),
      live: liveDay("kassan247", date, [[0, minutes]]),
    };
  });
  const speedGames = {
    shChannelGameDaily: [
      gameDay("ishowspeed", "2026-12-05", "IRL", 300, 30_000_000n),
      gameDay("ishowspeed", "2026-12-09", "Just Chatting", 240, 12_000_000n),
      ...alwaysOn.map((row) => row.game),
    ],
    shChannelDaily: [
      liveDay("ishowspeed", "2026-12-05", [[600, 900]]),
      liveDay("ishowspeed", "2026-12-09", [[600, 840]]),
      ...alwaysOn.map((row) => row.live),
    ],
  };

  it("IShowSpeed repro: Kassan247 (live, not under the contact) is excluded, also though its rows are filed under the profile", async () => {
    expect(
      await games({
        ...ISHOWSPEED,
        ...speedGames,
        tableDay: freshTableDay(NOW),
      }),
    ).toEqual([
      ["IRL", 300, 100_000],
      ["Just Chatting", 240, 50_000],
    ]);
  });

  it("IShowSpeed repro: Kassan247's rollups and sessions are excluded too", async () => {
    expect(
      await games({
        ...ISHOWSPEED,
        tableDay: freshTableDay(NOW),
        channelGameDailyRollup: [
          rollup("ishowspeed", "2026-12-05", "IRL"),
          rollup("kassan247", "2026-12-05", "Always On"),
        ],
      }),
    ).toEqual([["IRL", 60, 100]]);
    expect(
      await games({
        ...ISHOWSPEED,
        tableDay: freshTableDay(NOW),
        streamSessionFact: [
          session(
            "ishowspeed",
            "2026-12-05T10:00:00Z",
            "2026-12-05T11:00:00Z",
            "IRL",
          ),
          session(
            "kassan247",
            "2026-12-05T00:00:00Z",
            "2026-12-05T19:00:00Z",
            "Always On",
          ),
        ],
      }),
    ).toEqual([["IRL", 60, 100]]);
  });

  it.each([
    ["the file is stale", { tableDay: staleTableDay(NOW) }],
    ["the file was never imported", { tableDay: null }],
    [
      "the profile has no creator row",
      { tableDay: freshTableDay(NOW), creatorRows: [] },
    ],
    [
      "the profile has two contacts on the day",
      {
        tableDay: freshTableDay(NOW),
        creatorRows: [creatorRow(7001n), creatorRow(7009n)],
      },
    ],
  ])(
    "not authoritative (%s): the list is what it was before the change",
    async (_case, contact) => {
      const list = await getPopularGames(
        fakeDb({ ...ISHOWSPEED, ...speedGames, ...contact }).client,
        { creatorProfileId: MAIN_PROFILE, limit: 12, now: NOW },
      );
      // Recorded by running the code before 2026-12-14 (commit 6968153) on
      // these rows, all of which are inside the old window and the new one.
      const row = {
        streamCount: 0,
        observationCount: 0,
        measurement: "measured",
        slug: null,
        coverImageUrl: null,
        platforms: ["twitch"],
      };
      expect(list).toEqual([
        { ...row, gameName: "IRL", airtimeMinutes: 300, avgViewers: 100_000 },
        {
          ...row,
          gameName: "Just Chatting",
          airtimeMinutes: 240,
          avgViewers: 50_000,
        },
        {
          ...row,
          gameName: "Always On",
          airtimeMinutes: 13_720,
          avgViewers: 1,
        },
      ]);
    },
  );

  it("Caedrel: caedrel and caedrel247 both count", async () => {
    expect(
      await games({
        ...CAEDREL,
        tableDay: freshTableDay(NOW),
        shChannelGameDaily: [
          gameDay(
            "caedrel",
            "2026-12-10",
            "League of Legends",
            300,
            9_000_000n,
          ),
          gameDay(
            "caedrel247",
            "2026-12-10",
            "League of Legends",
            1_440,
            1_440_000n,
          ),
        ],
        shChannelDaily: [
          liveDay("caedrel", "2026-12-10", [[600, 900]]),
          liveDay("caedrel247", "2026-12-10", [[0, 1_440]]),
        ],
      }),
      // The 24/7 channel's day with the live one inside it, counted once;
      // the watch time of both.
    ).toEqual([["League of Legends", 1_440, 7_250]]);
  });

  it("Caedrel: caedrel247's day in the channel and game file, filed under its merged copy, is counted (with the main channel present)", async () => {
    // A merge moves a copy's streams and rollups to the profile, not its
    // days in the daily files: they are found by the channel.
    const underCopy = <T extends object>(row: T) => ({
      ...row,
      creatorProfileId: "copy-caedrel247",
    });
    const data: FakeDbData = {
      ...CAEDREL,
      shChannelGameDaily: [
        gameDay("caedrel", "2026-12-10", "League of Legends", 300, 9_000_000n),
        underCopy(
          gameDay(
            "caedrel247",
            "2026-12-10",
            "League of Legends",
            1_440,
            1_440_000n,
          ),
        ),
      ],
      shChannelDaily: [
        liveDay("caedrel", "2026-12-10", [[600, 900]]),
        underCopy(liveDay("caedrel247", "2026-12-10", [[0, 1_440]])),
      ],
    };
    const { db, client } = fakeDb({ ...data, tableDay: freshTableDay(NOW) });
    const fileRead = vi.spyOn(db.shChannelGameDaily, "findMany");
    const list = await getPopularGames(client, {
      creatorProfileId: MAIN_PROFILE,
      limit: 12,
      now: NOW,
    });
    expect(
      list.map((g) => [g.gameName, g.airtimeMinutes, g.avgViewers]),
    ).toEqual([["League of Legends", 1_440, 7_250]]);
    expect(fileRead.mock.calls[0]![0]!.where).toMatchObject({
      OR: [
        { creatorProfileId: MAIN_PROFILE },
        { platform: "twitch", platformUserId: "caedrel" },
        { platform: "twitch", platformUserId: "caedrel247" },
      ],
    });

    // Without a fresh contact the lookups name the profile's own channel
    // only, as before the change: the copy's day is not read.
    expect(await games({ ...data, tableDay: staleTableDay(NOW) })).toEqual([
      ["League of Legends", 300, 30_000],
    ]);
  });

  it("names every channel that counts in every lookup, and never an excluded one", async () => {
    const { db, client } = fakeDb({
      ...ISHOWSPEED,
      channels: [
        ...ISHOWSPEED.channels,
        channel("UC-speed", { platform: "youtube", mergedOn: "copy-yt" }),
      ],
      channelRows: [
        ...ISHOWSPEED.channelRows,
        { contactId: 7001n, platform: "yt", platformUserId: "UC-speed" },
      ],
      tableDay: freshTableDay(NOW),
    });
    const reads = {
      games: vi.spyOn(db.shChannelGameDaily, "findMany"),
      days: vi.spyOn(db.shChannelDaily, "findMany"),
      rollups: vi.spyOn(db.channelGameDailyRollup, "findMany"),
      sessions: vi.spyOn(db.streamSessionFact, "findMany"),
    };
    await getPopularGames(client, {
      creatorProfileId: MAIN_PROFILE,
      limit: 12,
      now: NOW,
    });
    const profile = { creatorProfileId: MAIN_PROFILE };
    const file = [
      profile,
      { platform: "twitch", platformUserId: "ishowspeed" },
      { platform: "yt", platformUserId: "UC-speed" },
    ];
    const streams = [
      profile,
      { platform: "twitch", platformUserId: "ishowspeed" },
      { platform: "yt", platformUserId: "UC-speed" },
      { platform: "ytg", platformUserId: "UC-speed" },
    ];
    expect(reads.games.mock.calls[0]![0]!.where!.OR).toEqual(file);
    // The second read of the daily file: the first is the contact lookup's.
    expect(reads.days.mock.calls.at(-1)![0]!.where!.OR).toEqual(file);
    expect(reads.rollups.mock.calls[0]![0]!.where!.OR).toEqual(streams);
    expect(reads.sessions.mock.calls[0]![0]!.where!.OR).toEqual(streams);
  });

  it("dormant YouTube secondary (not live in the file's 90 days): its streams stay in Popular Games", async () => {
    const rollups = [
      rollup("UC-main", "2026-12-10", "Minecraft", "yt"),
      rollup("UC-second", "2026-12-09", "Old Show", "ytg"),
    ];
    expect(
      await games({
        ...DORMANT_YOUTUBE_SECONDARY,
        tableDay: freshTableDay(NOW),
        channelGameDailyRollup: rollups,
      }),
    ).toEqual([
      ["Minecraft", 60, 100],
      ["Old Show", 60, 100],
    ]);
    // The same channel live in the daily file and still not under the
    // contact (active_elsewhere): excluded.
    expect(
      await games({
        ...DORMANT_YOUTUBE_SECONDARY,
        active: [{ platform: "yt", platformUserId: "UC-second" }],
        tableDay: freshTableDay(NOW),
        channelGameDailyRollup: rollups,
      }),
    ).toEqual([["Minecraft", 60, 100]]);
  });

  it("Asmongold-shaped: the retired @asmongold is not live, so its streams stay though its followers do not", async () => {
    expect(
      await games({
        ...ASMONGOLD,
        tableDay: freshTableDay(NOW),
        channelGameDailyRollup: [
          rollup("zackrawrr", "2026-12-10", "World of Warcraft"),
          rollup("asmongold", "2026-12-09", "Elden Ring"),
        ],
      }),
    ).toEqual([
      ["Elden Ring", 60, 100],
      ["World of Warcraft", 60, 100],
    ]);
  });

  it("LofiGirl-shaped: the channel under another contact is excluded", async () => {
    expect(
      await games({
        ...LOFIGIRL,
        tableDay: freshTableDay(NOW),
        channelGameDailyRollup: [
          rollup("lofigirl", "2026-12-10", "Music"),
          rollup("lofi-extra", "2026-12-10", "Slots"),
        ],
      }),
    ).toEqual([["Music", 60, 100]]);
  });

  it("header not confirmed under the contact: streams still follow the single contact, Kassan247 is excluded", async () => {
    expect(
      await games({
        ...ISHOWSPEED,
        ...speedGames,
        channelRows: [],
        tableDay: freshTableDay(NOW),
      }),
    ).toEqual([
      ["IRL", 300, 100_000],
      ["Just Chatting", 240, 50_000],
    ]);
  });

  it("lookup failure: every row is kept, and the warning names the step and the error's class only", async () => {
    const { db, client } = fakeDb({
      ...ISHOWSPEED,
      ...speedGames,
      tableDay: freshTableDay(NOW),
    });
    vi.spyOn(db.shLiveMetric, "findMany").mockRejectedValue(
      new Error(`timeout reading ${MAIN_PROFILE} kassan247`),
    );
    const list = await getPopularGames(client, {
      creatorProfileId: MAIN_PROFILE,
      limit: 12,
      now: NOW,
    });
    expect(
      list.map((g) => [g.gameName, g.airtimeMinutes, g.avgViewers]),
    ).toEqual([
      ["IRL", 300, 100_000],
      ["Just Chatting", 240, 50_000],
      ["Always On", 13_720, 1],
    ]);
    expect(warn.mock.calls).toEqual([
      [
        { step: "contact_rows", error: "Error" },
        "Channel eligibility lookup failed, every channel is kept",
      ],
    ]);
  });

  it("SwaggFace-style: keeps rows filed under the profile whose channel id is no account of the creator", async () => {
    // A Kick stream matched to the creator by name (the session file's id
    // is not our account's): it is not a merged copy's channel.
    expect(
      await games({
        ...ISHOWSPEED,
        tableDay: freshTableDay(NOW),
        streamSessionFact: [
          session(
            "1404642sh",
            "2026-12-05T10:00:00Z",
            "2026-12-05T11:00:00Z",
            "Slots",
            "kick",
          ),
        ],
      }),
    ).toEqual([["Slots", 60, 100]]);
  });

  it("a creator without a merged channel: no contact lookup", async () => {
    const { db, client } = fakeDb({
      channels: [channel("solo")],
      tableDay: freshTableDay(NOW),
      creatorRows: [creatorRow(7005n)],
      shChannelGameDaily: [gameDay("solo", "2026-12-10", "Tibia", 60, 600n)],
    });
    const contactLookup = vi.spyOn(db.shLiveMetric, "findMany");
    const list = await getPopularGames(client, {
      creatorProfileId: MAIN_PROFILE,
      limit: 12,
      now: NOW,
    });
    expect(list.map((g) => g.gameName)).toEqual(["Tibia"]);
    expect(contactLookup).not.toHaveBeenCalled();
  });
});
