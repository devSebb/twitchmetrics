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
  buildDailyFollowerSeries,
  getFollowerGrowth,
  getNewFollowers,
  newFollowersDays,
  sumNewFollowers,
  type FollowerReading,
  type GrowthPeriod,
} from "./follower-history";

const DAY = 24 * 60 * 60 * 1000;
const d = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const at = (iso: string) => Date.parse(iso);

function series(
  readings: FollowerReading[],
  startIso: string,
  endIso: string,
  now: {
    channel: string;
    count: number | null;
    syncedAt: number | null;
  }[] = [],
) {
  return buildDailyFollowerSeries({
    readings,
    now,
    startDay: d(startIso),
    endDay: d(endIso),
  }).map((p) => [new Date(p.day).toISOString().slice(0, 10), p.count]);
}

describe("buildDailyFollowerSeries", () => {
  it("draws one point per day, carrying a count until the next reading", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: at("2026-11-28T12:00:00Z"),
            count: 100,
            kind: "snapshot",
          },
          {
            channel: "a",
            at: at("2026-12-01T12:00:00Z"),
            count: 130,
            kind: "snapshot",
          },
        ],
        "2026-11-29",
        "2026-12-02",
      ),
    ).toEqual([
      ["2026-11-29", 100],
      ["2026-11-30", 100],
      ["2026-12-01", 130],
      ["2026-12-02", 130],
    ]);
  });

  it("holds the first reading back to the window's start, so no false jump", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: at("2026-12-01T12:00:00Z"),
            count: 50,
            kind: "snapshot",
          },
        ],
        "2026-11-30",
        "2026-12-01",
      ),
    ).toEqual([
      ["2026-11-30", 50],
      ["2026-12-01", 50],
    ]);
  });

  it("adds up every channel of the creator, merged duplicates included", () => {
    // Codie Sanchez: main YouTube channel and the one on a merged duplicate.
    expect(
      series(
        [
          {
            channel: "main",
            at: at("2026-11-20T00:00:00Z"),
            count: 2_280_000,
            kind: "snapshot",
          },
          {
            channel: "bigdeal",
            at: at("2026-11-25T00:00:00Z"),
            count: 781_000,
            kind: "snapshot",
          },
        ],
        "2026-12-01",
        "2026-12-02",
      ),
    ).toEqual([
      ["2026-12-01", 3_061_000],
      ["2026-12-02", 3_061_000],
    ]);
  });

  it("prefers the daily file's reading over other points that day", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: at("2026-12-01T05:00:00Z"),
            count: 900,
            kind: "snapshot",
          },
          {
            channel: "a",
            at: d("2026-12-01") + DAY - 1,
            count: 1_000,
            kind: "file",
          },
          {
            channel: "a",
            at: at("2026-12-01T20:00:00Z"),
            count: 950,
            kind: "snapshot",
          },
        ],
        "2026-12-01",
        "2026-12-01",
      ),
    ).toEqual([["2026-12-01", 1_000]]);
  });

  it("ignores the social export's old counts when the channel has other readings", () => {
    // lulu_panzona, 2026-12-02: export 913, daily file 6,311.
    expect(
      series(
        [
          {
            channel: "a",
            at: d("2026-11-28") + DAY - 1,
            count: 6_250,
            kind: "file",
          },
          { channel: "a", at: d("2026-11-30"), count: 913, kind: "weak" },
          {
            channel: "a",
            at: d("2026-12-02") + DAY - 1,
            count: 6_311,
            kind: "file",
          },
        ],
        "2026-11-29",
        "2026-12-02",
      ),
    ).toEqual([
      ["2026-11-29", 6_250],
      ["2026-11-30", 6_250],
      ["2026-12-01", 6_250],
      ["2026-12-02", 6_311],
    ]);
  });

  it("keeps the export's counts for a channel that has nothing else", () => {
    expect(
      series(
        [{ channel: "a", at: d("2026-11-30"), count: 913, kind: "weak" }],
        "2026-12-01",
        "2026-12-01",
      ),
    ).toEqual([["2026-12-01", 913]]);
  });

  it("ends on today's count when it is at least as new as the readings", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: at("2026-11-30T12:00:00Z"),
            count: 100,
            kind: "snapshot",
          },
        ],
        "2026-11-30",
        "2026-12-02",
        [{ channel: "a", count: 120, syncedAt: at("2026-12-02T11:30:00Z") }],
      ),
    ).toEqual([
      ["2026-11-30", 100],
      ["2026-12-01", 100],
      ["2026-12-02", 120],
    ]);
  });

  it("does not let an older stored count pull the line back", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: d("2026-12-01") + DAY - 1,
            count: 6_311,
            kind: "file",
          },
        ],
        "2026-12-01",
        "2026-12-02",
        [{ channel: "a", count: 913, syncedAt: d("2026-11-30") }],
      ),
    ).toEqual([
      ["2026-12-01", 6_311],
      ["2026-12-02", 6_311],
    ]);
  });

  it("returns nothing when there is no reading at all", () => {
    expect(series([], "2026-12-01", "2026-12-02")).toEqual([]);
  });
});

describe("sumNewFollowers", () => {
  it("adds end - start per channel-day and skips days missing either", () => {
    expect(
      sumNewFollowers([
        { followers: 2_188_322n, startFollowers: 2_187_188n },
        { followers: 2_187_187n, startFollowers: null },
        { followers: null, startFollowers: 16_908_592n },
        { followers: 93_600n, startFollowers: 93_625n },
      ]),
    ).toBe(1_134 - 25);
  });

  it("is 0 for no days", () => {
    expect(sumNewFollowers([])).toBe(0);
  });
});

describe("newFollowersDays", () => {
  it("names every day of the window, end exclusive", () => {
    const { days, since } = newFollowersDays(d("2026-11-06"), d("2026-12-06"));
    expect(days).toHaveLength(30);
    expect(days[0]!.toISOString().slice(0, 10)).toBe("2026-11-06");
    expect(days.at(-1)!.toISOString().slice(0, 10)).toBe("2026-12-05");
    expect(since).toBeNull();
  });

  it("starts at the file's first day when the period starts earlier", () => {
    const { days, since } = newFollowersDays(d("2025-12-06"), d("2026-12-06"));
    expect(days[0]!.toISOString().slice(0, 10)).toBe("2026-08-21");
    expect(days).toHaveLength(107);
    expect(since).toEqual(new Date(d("2026-08-21")));
  });
});

describe("getNewFollowers", () => {
  type FileRow = {
    platformUserId: string;
    date: string;
    followers: bigint | null;
    startFollowers: bigint | null;
  };
  type Where = {
    platform: string;
    platformUserId: { in: string[] };
    date: { in: Date[] };
    followers?: { not: null };
    startFollowers?: { not: null };
  };

  function fakePrisma(
    accounts: {
      platform: string;
      platformUserId: string;
      /** Defaults to the creator; a merged copy's id otherwise. */
      creatorProfileId?: string;
    }[],
    fileRows: FileRow[],
  ) {
    const prisma = {
      platformAccount: {
        findMany: vi.fn(
          async (args: { where: { platform: { in: string[] } } }) =>
            accounts
              .filter((a) => args.where.platform.in.includes(a.platform))
              .map((a) => ({
                ...a,
                creatorProfileId: a.creatorProfileId ?? "creator-1",
                followerCount: null,
                lastSyncedAt: null,
              })),
        ),
      },
      shChannelDaily: {
        findMany: vi.fn(async (args: { where: Where }) => {
          const { where } = args;
          const days = new Set(where.date.in.map((x) => x.getTime()));
          return fileRows
            .filter(
              (r) =>
                where.platform === "twitch" &&
                where.platformUserId.in.includes(r.platformUserId) &&
                days.has(d(r.date)) &&
                (!where.followers || r.followers != null) &&
                (!where.startFollowers || r.startFollowers != null),
            )
            .map((r) => ({
              followers: r.followers,
              startFollowers: r.startFollowers,
            }));
        }),
      },
    };
    return { prisma, client: prisma as unknown as PrismaClient };
  }

  const window = (first: string, afterLast: string) => ({
    creatorProfileId: "creator-1",
    start: new Date(d(first)),
    end: new Date(d(afterLast)),
  });

  it("sums the window's Twitch days like BI (emiru 2026-11-29..12-02)", async () => {
    // BI: 11-29 0 (no start), 11-30 1,134, 12-01 195, 12-02 0 (no start).
    const { client } = fakePrisma(
      [{ platform: "twitch", platformUserId: "91067577" }],
      [
        {
          platformUserId: "91067577",
          date: "2026-11-28",
          followers: 2_187_100n,
          startFollowers: 2_186_000n,
        },
        {
          platformUserId: "91067577",
          date: "2026-11-29",
          followers: 2_187_187n,
          startFollowers: null,
        },
        {
          platformUserId: "91067577",
          date: "2026-11-30",
          followers: 2_188_322n,
          startFollowers: 2_187_188n,
        },
        {
          platformUserId: "91067577",
          date: "2026-12-01",
          followers: 2_188_522n,
          startFollowers: 2_188_327n,
        },
        {
          platformUserId: "91067577",
          date: "2026-12-02",
          followers: 2_188_954n,
          startFollowers: null,
        },
        {
          platformUserId: "91067577",
          date: "2026-12-03",
          followers: 2_189_500n,
          startFollowers: 2_189_000n,
        },
      ],
    );
    expect(
      await getNewFollowers(client, window("2026-11-29", "2026-12-03")),
    ).toEqual({ gain: 1_134 + 195, since: null, platform: "twitch" });
  });

  it("counts 0 for a day whose end count is missing (rubius 2026-11-30)", async () => {
    const { client } = fakePrisma(
      [{ platform: "twitch", platformUserId: "39276140" }],
      [
        {
          platformUserId: "39276140",
          date: "2026-11-29",
          followers: 16_908_000n,
          startFollowers: 16_904_946n,
        },
        {
          platformUserId: "39276140",
          date: "2026-11-30",
          followers: null,
          startFollowers: 16_908_592n,
        },
      ],
    );
    expect(
      (await getNewFollowers(client, window("2026-11-29", "2026-12-01"))).gain,
    ).toBe(3_054);
  });

  it("counts the creator's own Twitch channel, not a merged copy's", async () => {
    // BI's hasanabi figure is the main channel's (57,166), without the
    // waiting-room channel kept on a merged copy.
    const { client } = fakePrisma(
      [
        { platform: "twitch", platformUserId: "92038375" }, // caedrel
        {
          platform: "twitch",
          platformUserId: "1494360677", // caedrel247
          creatorProfileId: "merged-copy",
        },
        { platform: "youtube", platformUserId: "UC-yt" },
      ],
      [
        {
          platformUserId: "92038375",
          date: "2026-12-01",
          followers: 1_811_500n,
          startFollowers: 1_811_000n,
        },
        {
          platformUserId: "1494360677",
          date: "2026-12-01",
          followers: 93_600n,
          startFollowers: 93_625n,
        },
        {
          platformUserId: "1494360677",
          date: "2026-12-02",
          followers: 93_559n,
          startFollowers: 93_600n,
        },
        {
          platformUserId: "UC-yt",
          date: "2026-12-01",
          followers: 5_000_000n,
          startFollowers: 4_000_000n,
        },
      ],
    );
    expect(
      (await getNewFollowers(client, window("2026-12-01", "2026-12-03"))).gain,
    ).toBe(500);
  });

  it("is 0 for a Twitch creator who did not stream in the period", async () => {
    const { client } = fakePrisma(
      [{ platform: "twitch", platformUserId: "tw-1" }],
      [],
    );
    expect(
      await getNewFollowers(client, window("2026-11-06", "2026-12-06")),
    ).toEqual({ gain: 0, since: null, platform: "twitch" });
  });

  it("has no figure without Twitch, YouTube included (none in BI)", async () => {
    const { prisma, client } = fakePrisma(
      [{ platform: "youtube", platformUserId: "UC-yt" }],
      [],
    );
    expect(
      await getNewFollowers(client, window("2026-11-06", "2026-12-06")),
    ).toEqual({ gain: null, since: null, platform: null });
    expect(prisma.shChannelDaily.findMany).not.toHaveBeenCalled();
  });

  it("counts from the file's first day when the period starts earlier (1Y)", async () => {
    const { prisma, client } = fakePrisma(
      [{ platform: "twitch", platformUserId: "tw-1" }],
      [
        {
          platformUserId: "tw-1",
          date: "2026-08-21",
          followers: 110n,
          startFollowers: 100n,
        },
        {
          platformUserId: "tw-1",
          date: "2026-12-05",
          followers: 130n,
          startFollowers: 120n,
        },
      ],
    );
    expect(
      await getNewFollowers(client, window("2025-12-06", "2026-12-06")),
    ).toEqual({
      gain: 20,
      since: new Date(d("2026-08-21")),
      platform: "twitch",
    });
    const where = prisma.shChannelDaily.findMany.mock.calls[0]![0].where;
    expect(where.date.in).toHaveLength(107);
  });
});

describe("getNewFollowers and the creator's other channels", () => {
  it("New Followers unchanged: main Twitch only, neither a second channel of the contact nor a merged one outside it adds to it", async () => {
    // Asmongold's shape: zackrawrr is the header, asmongold247 the contact's
    // second channel, @asmongold a retired merged one.
    const NOW = new Date("2026-12-14T12:00:00Z");
    const fileDay = (platformUserId: string, gain: bigint) => ({
      platform: "twitch",
      platformUserId,
      date: new Date(d("2026-12-10")),
      startFollowers: 1_000_000n,
      followers: 1_000_000n + gain,
    });
    const { db, client } = fakeDb({
      ...ASMONGOLD,
      tableDay: freshTableDay(NOW),
      shChannelDaily: [
        fileDay("zackrawrr", 700n),
        fileDay("asmongold247", 40n),
        fileDay("asmongold", 9_000n),
      ],
    });
    const contactLookup = vi.spyOn(db.shLiveMetric, "findMany");

    expect(
      await getNewFollowers(client, {
        creatorProfileId: MAIN_PROFILE,
        start: new Date(d("2026-11-14")),
        end: new Date(d("2026-12-14")),
      }),
    ).toEqual({ gain: 700, since: null, platform: "twitch" });
    // The tile does not look at the contact at all.
    expect(contactLookup).not.toHaveBeenCalled();
  });
});

describe("getFollowerGrowth with the creator's contact", () => {
  beforeEach(() => warn.mockClear());

  const NOW = new Date("2026-12-14T12:00:00Z");
  const pad = (n: number) => String(n).padStart(2, "0");

  const snapshot = (
    creatorProfileId: string,
    iso: string,
    followerCount: bigint,
    platform = "twitch",
  ) => ({
    creatorProfileId,
    platform,
    snapshotAt: new Date(iso),
    followerCount,
    extendedMetrics: null,
  });
  const fileDay = (
    platformUserId: string,
    day: string,
    followers: bigint,
    platform = "twitch",
  ) => ({ platform, platformUserId, date: new Date(d(day)), followers });

  /** The series as its steps: [day, count] wherever the count changes. */
  async function growth(
    data: FakeDbData,
    period: GrowthPeriod = "30d",
    platform: "twitch" | "youtube" = "twitch",
  ) {
    const points = await getFollowerGrowth(
      fakeDb(data).client,
      { creatorProfileId: MAIN_PROFILE, platform, period },
      NOW.getTime(),
    );
    const steps: [string, number][] = [];
    for (const point of points) {
      const count = Number(point.followerCount);
      if (steps.at(-1)?.[1] !== count) {
        steps.push([point.snapshotAt.toISOString().slice(0, 10), count]);
      }
    }
    return { days: points.length, steps };
  }
  const fresh = { tableDay: freshTableDay(NOW) };

  /**
   * IShowSpeed, QA 2026-12-14. The profile's stored points read 48 to 51 on
   * 08-04..16 (Kassan247's counts) and 5,990,669 on 08-17; the daily file
   * reads the channel from 08-21 (6,050,236). Kassan247's copy holds
   * 5,574,820 to 5,923,823 on 08-08..12, and its own file days say 53 (08-31
   * and 12-02..13).
   */
  const speedStored = [48, 48, 48, 49, 49, 49, 49, 50, 50, 50, 51, 51, 51].map(
    (count, i) =>
      snapshot(MAIN_PROFILE, `2026-08-${pad(i + 4)}T12:00:00Z`, BigInt(count)),
  );
  const kassanStored = [
    5_574_820n,
    5_661_000n,
    5_748_000n,
    5_836_000n,
    5_923_823n,
  ].map((count, i) =>
    snapshot("copy-kassan247", `2026-08-${pad(i + 8)}T12:00:00Z`, count),
  );
  const speedFile = [
    fileDay("ishowspeed", "2026-08-21", 6_050_236n),
    fileDay("ishowspeed", "2026-08-30", 6_111_344n),
    fileDay("ishowspeed", "2026-08-31", 6_113_465n),
    fileDay("ishowspeed", "2026-10-20", 6_480_000n),
    fileDay("ishowspeed", "2026-11-20", 6_600_000n),
    fileDay("ishowspeed", "2026-12-10", 6_720_000n),
  ];
  const kassanFile = [
    fileDay("kassan247", "2026-08-31", 53n),
    ...Array.from({ length: 12 }, (_, i) =>
      fileDay("kassan247", `2026-12-${pad(i + 2)}`, 53n),
    ),
  ];
  const speed = (contact: Partial<FakeDbData> = fresh): FakeDbData => ({
    ...ISHOWSPEED,
    channels: [
      {
        ...ISHOWSPEED.channels[0]!,
        lastSyncedAt: new Date("2026-12-14T10:00:00Z"),
      },
      ISHOWSPEED.channels[1]!,
    ],
    metricSnapshot: [
      ...speedStored,
      snapshot(MAIN_PROFILE, "2026-08-17T12:00:00Z", 5_990_669n),
      ...kassanStored,
    ],
    shChannelDaily: [...speedFile, ...kassanFile],
    ...contact,
  });
  /** The main channel alone, from the file's first reading of it. */
  const SPEED_MAIN = [
    ["2026-08-21", 6_050_236],
    ["2026-08-30", 6_111_344],
    ["2026-08-31", 6_113_465],
    ["2026-10-20", 6_480_000],
    ["2026-11-20", 6_600_000],
    ["2026-12-10", 6_720_000],
    // Today's count closes the line, as before.
    ["2026-12-14", 6_728_469],
  ];
  /**
   * What the 1Y chart drew before 2026-12-14, recorded by running that code
   * (commit 6968153) on these rows: Kassan247's first reading held back to
   * the window's start, 12,035,167 on 08-30 and 6,113,518 the day after,
   * as on the live page.
   */
  const SPEED_BEFORE_1Y = {
    days: 365,
    steps: [
      ["2025-12-15", 5_574_868],
      ["2026-08-07", 5_574_869],
      ["2026-08-09", 5_661_049],
      ["2026-08-10", 5_748_049],
      ["2026-08-11", 5_836_050],
      ["2026-08-12", 5_923_873],
      ["2026-08-14", 5_923_874],
      ["2026-08-17", 11_914_492],
      ["2026-08-21", 11_974_059],
      ["2026-08-30", 12_035_167],
      ["2026-08-31", 6_113_518],
      ["2026-10-20", 6_480_053],
      ["2026-11-20", 6_600_053],
      ["2026-12-10", 6_720_053],
      ["2026-12-14", 6_728_522],
    ],
  };

  it("IShowSpeed M1 (header's other channels NULL): no Kassan247 reading, no 12M on 08-30 or 08-31, no 48 to 6M spike, and 1Y starts on the clean 08-17 point with nothing held back to the window's start", async () => {
    const points = await getFollowerGrowth(
      fakeDb(speed()).client,
      { creatorProfileId: MAIN_PROFILE, platform: "twitch", period: "1y" },
      NOW.getTime(),
    );
    const byDay = new Map(
      points.map((p) => [
        p.snapshotAt.toISOString().slice(0, 10),
        Number(p.followerCount),
      ]),
    );
    expect(points[0]!.snapshotAt.toISOString().slice(0, 10)).toBe("2026-08-17");
    expect(byDay.get("2026-08-17")).toBe(5_990_669);
    expect(byDay.get("2026-08-30")).toBe(6_111_344);
    expect(byDay.get("2026-08-31")).toBe(6_113_465);
    const counts = [...byDay.values()];
    expect(Math.min(...counts)).toBe(5_990_669);
    expect(Math.max(...counts)).toBe(6_728_469);

    // 08-17 to 12-14, one point a day.
    expect(await growth(speed(), "1y")).toEqual({
      days: 120,
      steps: [["2026-08-17", 5_990_669], ...SPEED_MAIN],
    });
    expect(await growth(speed(), "all")).toEqual({
      days: 120,
      steps: [["2026-08-17", 5_990_669], ...SPEED_MAIN],
    });
  });

  it("IShowSpeed M1, 30 days: Kassan247's 53 is gone and the window keeps its start, the last reading before it being the main channel's", async () => {
    expect(await growth(speed(), "30d")).toEqual({
      days: 30,
      steps: [
        ["2026-11-15", 6_480_000],
        ["2026-11-20", 6_600_000],
        ["2026-12-10", 6_720_000],
        ["2026-12-14", 6_728_469],
      ],
    });
  });

  it.each([
    ["the file is stale", { tableDay: staleTableDay(NOW) }],
    ["the file was never imported", { tableDay: null }],
    ["the profile has no creator row", { ...fresh, creatorRows: [] }],
    [
      "the profile has two contacts on the day",
      { ...fresh, creatorRows: [creatorRow(7001n), creatorRow(7009n)] },
    ],
  ])(
    "not authoritative (%s): the series is what it was before the change",
    async (_case, contact) => {
      expect(await growth(speed(contact), "1y")).toEqual(SPEED_BEFORE_1Y);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("header not confirmed under the contact: nothing is left out of the followers", async () => {
    // The contact has no row for ishowspeed itself: it may describe other
    // channels than the page, so the chart keeps its source.
    expect(await growth(speed({ ...fresh, channelRows: [] }), "1y")).toEqual(
      SPEED_BEFORE_1Y,
    );
  });

  it("lookup failure: every channel and reading is kept, and the warning names the step and the error's class only", async () => {
    const { db, client } = fakeDb(speed());
    vi.spyOn(db.shLiveMetric, "findMany").mockRejectedValue(
      new Error(`timeout reading ${MAIN_PROFILE} kassan247`),
    );
    const points = await getFollowerGrowth(
      client,
      { creatorProfileId: MAIN_PROFILE, platform: "twitch", period: "1y" },
      NOW.getTime(),
    );
    expect(points).toHaveLength(365);
    expect(Number(points[0]!.followerCount)).toBe(5_574_868);
    expect(Number(points.at(-1)!.followerCount)).toBe(6_728_522);
    expect(warn.mock.calls).toEqual([
      [
        { step: "contact_rows", error: "Error" },
        "Channel eligibility lookup failed, every channel is kept",
      ],
    ]);
  });

  it("LofiGirl-shaped (channel under another contact, other channels NULL): its followers are left out", async () => {
    expect(
      await growth({
        ...LOFIGIRL,
        ...fresh,
        shChannelDaily: [
          fileDay("lofigirl", "2026-11-10", 1_640_000n),
          fileDay("lofigirl", "2026-12-10", 1_650_000n),
          fileDay("lofi-extra", "2026-12-10", 20_000n),
        ],
      }),
    ).toEqual({
      days: 30,
      steps: [
        ["2026-11-15", 1_640_000],
        ["2026-12-10", 1_650_000],
      ],
    });
  });

  const asmongoldReadings = {
    metricSnapshot: [
      snapshot("copy-asmongold", "2026-12-05T12:00:00Z", 3_523_287n),
    ],
    shChannelDaily: [
      fileDay("zackrawrr", "2026-11-10", 2_550_000n),
      fileDay("zackrawrr", "2026-12-10", 2_554_990n),
      fileDay("asmongold247", "2026-12-10", 251_570n),
    ],
  };

  it("Asmongold-shaped (other channels 250,136, asmongold247 251,570: no room): @asmongold is left out and the series is zackrawrr plus asmongold247", async () => {
    expect(
      await growth({ ...ASMONGOLD, ...asmongoldReadings, ...fresh }),
    ).toEqual({
      days: 30,
      steps: [
        ["2026-11-15", 2_550_000 + 251_570],
        ["2026-12-10", 2_554_990 + 251_570],
      ],
    });
    // Before the change (and still, without a fresh contact): 3.5M on top.
    expect(
      await growth({
        ...ASMONGOLD,
        ...asmongoldReadings,
        tableDay: staleTableDay(NOW),
      }),
    ).toEqual({
      days: 30,
      steps: [
        ["2026-11-15", 2_550_000 + 251_570 + 3_523_287],
        ["2026-12-10", 2_554_990 + 251_570 + 3_523_287],
      ],
    });
  });

  it("Asmongold-shaped with room left (other channels above asmongold247's followers): @asmongold stays", async () => {
    expect(
      await growth({
        ...ASMONGOLD,
        channels: [
          { ...ASMONGOLD.channels[0]!, otherChannelsFollowerCount: 251_571n },
          ...ASMONGOLD.channels.slice(1),
        ],
        ...asmongoldReadings,
        ...fresh,
      }),
    ).toEqual({
      days: 30,
      steps: [
        ["2026-11-15", 2_550_000 + 251_570 + 3_523_287],
        ["2026-12-10", 2_554_990 + 251_570 + 3_523_287],
      ],
    });
  });

  const youtubeReadings = {
    metricSnapshot: [
      snapshot("copy-second", "2026-12-01T12:00:00Z", 600n, "youtube"),
    ],
    shChannelDaily: [
      fileDay("UC-main", "2026-12-10", 2_280_000n, "yt"),
      fileDay("UC-clips", "2026-12-10", 400n, "yt"),
    ],
  };

  it("dormant YouTube secondary (other channels 1,000, matched 400, room 600): kept, and nothing set aside so the line is held back as before", async () => {
    expect(
      await growth(
        { ...DORMANT_YOUTUBE_SECONDARY, ...youtubeReadings, ...fresh },
        "30d",
        "youtube",
      ),
    ).toEqual({ days: 30, steps: [["2026-11-15", 2_280_000 + 400 + 600]] });
  });

  it("dormant YouTube secondary with other channels NULL and no file activity: kept (uncertain)", async () => {
    expect(
      await growth(
        {
          ...DORMANT_YOUTUBE_SECONDARY,
          channels: [
            {
              ...DORMANT_YOUTUBE_SECONDARY.channels[0]!,
              otherChannelsFollowerCount: null,
            },
            ...DORMANT_YOUTUBE_SECONDARY.channels.slice(1),
          ],
          ...youtubeReadings,
          ...fresh,
        },
        "30d",
        "youtube",
      ),
    ).toEqual({ days: 30, steps: [["2026-11-15", 2_280_000 + 400 + 600]] });
  });

  it("Caedrel: caedrel and caedrel247 are both in the series, and the main profile's stored points from before the file are kept (no cut)", async () => {
    const data: FakeDbData = {
      ...CAEDREL,
      metricSnapshot: [
        snapshot(MAIN_PROFILE, "2026-03-01T12:00:00Z", 1_500_000n),
        snapshot(MAIN_PROFILE, "2026-06-01T12:00:00Z", 1_700_000n),
        snapshot("copy-caedrel247", "2026-03-01T12:00:00Z", 80_000n),
        snapshot("copy-caedrel247", "2026-06-01T12:00:00Z", 90_000n),
      ],
      shChannelDaily: [
        fileDay("caedrel", "2026-08-21", 1_790_000n),
        fileDay("caedrel", "2026-12-10", 1_811_500n),
        fileDay("caedrel247", "2026-12-10", 93_345n),
      ],
    };
    const withContact = await growth({ ...data, ...fresh }, "1y");
    expect(withContact).toEqual({
      days: 365,
      steps: [
        ["2025-12-15", 1_500_000 + 80_000],
        ["2026-06-01", 1_700_000 + 90_000],
        ["2026-08-21", 1_790_000 + 90_000],
        ["2026-12-10", 1_811_500 + 93_345],
      ],
    });
    // The same line as without the contact, the stored points of both
    // channels on one day (03-01, 06-01) included: caedrel247 is kept.
    expect(
      await growth({ ...data, tableDay: staleTableDay(NOW) }, "1y"),
    ).toEqual(withContact);
  });

  it("no cut when the left-out channel has no reading on a day of the header's stored points: they stay, 48 to 6M included", async () => {
    // Kassan247's stored readings (08-08..12) and the header's (08-04..07,
    // 08-17) never meet on a day, so nothing says the two were mixed.
    expect(
      await growth(
        {
          ...speed(),
          metricSnapshot: [
            ...speedStored.slice(0, 4),
            snapshot(MAIN_PROFILE, "2026-08-17T12:00:00Z", 5_990_669n),
            ...kassanStored,
          ],
        },
        "1y",
      ),
    ).toEqual({
      // Kassan247's readings were set aside: the line starts at the first
      // one kept (08-04), not at the window's start.
      days: 133,
      steps: [
        ["2026-08-04", 48],
        ["2026-08-07", 49],
        ["2026-08-17", 5_990_669],
        ...SPEED_MAIN,
      ],
    });
  });

  it("no cut when the file has never read the header channel: its stored points stay", async () => {
    expect(
      await growth(
        {
          ...speed(),
          shChannelDaily: kassanFile,
          metricSnapshot: [
            ...speedStored.slice(9),
            snapshot(MAIN_PROFILE, "2026-08-17T12:00:00Z", 5_990_669n),
            ...kassanStored,
          ],
        },
        "1y",
      ),
    ).toEqual({
      days: 124,
      steps: [
        ["2026-08-13", 50],
        ["2026-08-14", 51],
        ["2026-08-17", 5_990_669],
        ["2026-12-14", 6_728_469],
      ],
    });
  });

  it("one shared day is not enough: every stored point of the header stays", async () => {
    expect(
      await growth(
        {
          ...speed(),
          metricSnapshot: [
            ...speedStored.slice(0, 5),
            snapshot(MAIN_PROFILE, "2026-08-17T12:00:00Z", 5_990_669n),
            kassanStored[0]!,
          ],
        },
        "1y",
      ),
    ).toEqual({
      days: 133,
      steps: [
        ["2026-08-04", 48],
        ["2026-08-07", 49],
        ["2026-08-17", 5_990_669],
        ...SPEED_MAIN,
      ],
    });
  });

  it("two swapped days cut the swapped counts, unshared days included, and keep the clean 08-17", async () => {
    expect(
      await growth(
        {
          ...speed(),
          metricSnapshot: [
            ...speedStored.slice(0, 7),
            snapshot(MAIN_PROFILE, "2026-08-17T12:00:00Z", 5_990_669n),
            kassanStored[0]!,
            kassanStored[2]!,
          ],
        },
        "1y",
      ),
    ).toEqual({
      days: 120,
      steps: [["2026-08-17", 5_990_669], ...SPEED_MAIN],
    });
  });

  it("a left-out channel's file days are not stored points: they are no evidence, and the header's stay", async () => {
    expect(
      await growth(
        {
          ...speed(),
          metricSnapshot: [
            snapshot(MAIN_PROFILE, "2026-10-01T12:00:00Z", 48n),
            snapshot(MAIN_PROFILE, "2026-10-05T12:00:00Z", 6_400_000n),
          ],
          shChannelDaily: [
            ...speedFile.slice(3),
            fileDay("kassan247", "2026-10-01", 53n),
            fileDay("kassan247", "2026-10-05", 53n),
          ],
        },
        "90d",
      ),
    ).toEqual({
      days: 75,
      steps: [
        ["2026-10-01", 48],
        ["2026-10-05", 6_400_000],
        ["2026-10-20", 6_480_000],
        ["2026-11-20", 6_600_000],
        ["2026-12-10", 6_720_000],
        ["2026-12-14", 6_728_469],
      ],
    });
  });

  it("keeps the header's stored points of a short period when the file first read the channel before it", async () => {
    // 30 days are read from 10-10 on. Kassan247 and the header share a day
    // (11-20), but the file has read the header since 08-21: the stored
    // points of the period are after it and stay.
    expect(
      await growth({
        ...speed(),
        metricSnapshot: [
          snapshot(MAIN_PROFILE, "2026-11-20T12:00:00Z", 6_590_000n),
          snapshot(MAIN_PROFILE, "2026-11-25T12:00:00Z", 6_640_000n),
        ],
        shChannelDaily: [
          ...speedFile,
          ...kassanFile,
          fileDay("kassan247", "2026-11-20", 53n),
        ],
      }),
    ).toEqual({
      days: 30,
      steps: [
        ["2026-11-15", 6_480_000],
        ["2026-11-20", 6_600_000],
        ["2026-11-25", 6_640_000],
        ["2026-12-10", 6_720_000],
        ["2026-12-14", 6_728_469],
      ],
    });
  });

  it("where readings were set aside and the kept ones begin inside the period, the line starts at the first kept one", async () => {
    // Asmongold-shaped with the kept channels first read on 12-10: nothing
    // is held back over the days @asmongold's readings were set aside.
    expect(
      await growth({
        ...ASMONGOLD,
        ...fresh,
        metricSnapshot: asmongoldReadings.metricSnapshot,
        shChannelDaily: asmongoldReadings.shChannelDaily.slice(1),
      }),
    ).toEqual({ days: 5, steps: [["2026-12-10", 2_554_990 + 251_570]] });
  });

  it.each(["1y", "all"] as const)(
    "IShowSpeed as in production, %s: the line starts at 5,996,092 on 08-17, with no earlier flatline and no 12M",
    async (period) => {
      const data = speed({
        ...fresh,
        metricSnapshot: [
          ...speedStored,
          snapshot(MAIN_PROFILE, "2026-08-17T12:00:00Z", 5_996_092n),
          ...(
            [
              ["08", 5_574_820n],
              ["10", 5_744_134n],
              ["11", 5_867_207n],
              ["12", 5_923_823n],
            ] as const
          ).map(([day, count]) =>
            snapshot("copy-kassan247", `2026-08-${day}T12:00:00Z`, count),
          ),
        ],
      });
      expect(await growth(data, period)).toEqual({
        days: 120,
        steps: [["2026-08-17", 5_996_092], ...SPEED_MAIN],
      });
    },
  );

  it.each([
    [
      "independent histories, each like its own file",
      [5_900_000n, 5_950_000n],
      [50n, 52n],
    ],
    [
      "genuine growth beside a small channel",
      [1_000_000n, 3_000_000n],
      [50n, 52n],
    ],
  ])(
    "overlapping days that are no swap (%s): the header's points stay",
    async (_case, main, other) => {
      const stored = (profile: string, counts: bigint[]) =>
        counts.map((count, i) =>
          snapshot(profile, `2026-08-${pad(i + 8)}T12:00:00Z`, count),
        );
      expect(
        await growth(
          speed({
            ...fresh,
            metricSnapshot: [
              ...stored(MAIN_PROFILE, main),
              ...stored("copy-kassan247", other),
            ],
          }),
          "1y",
        ),
      ).toEqual({
        days: 129,
        steps: [
          ["2026-08-08", Number(main[0])],
          ["2026-08-09", Number(main[1])],
          ...SPEED_MAIN,
        ],
      });
    },
  );

  /**
   * The swap evidence is all the stored points, not the period's: 30 days are
   * read from 10-10 on, so a September day is older than that lookback. The
   * daily file first reads both channels in December.
   */
  const lateFile = (points: [profile: string, day: string, count: bigint][]) =>
    speed({
      ...fresh,
      metricSnapshot: points.map(([profile, day, count]) =>
        snapshot(profile, `${day}T12:00:00Z`, count),
      ),
      shChannelDaily: [
        fileDay("ishowspeed", "2026-12-01", 6_700_000n),
        fileDay("ishowspeed", "2026-12-10", 6_720_000n),
        fileDay("kassan247", "2026-12-05", 53n),
      ],
    });
  const LATE_FILE_STEPS: [string, number][] = [
    ["2026-12-01", 6_700_000],
    ["2026-12-10", 6_720_000],
    ["2026-12-14", 6_728_469],
  ];

  it.each(["30d", "90d", "1y", "all"] as const)(
    "%s: a September day that is no swap keeps November's points, two swapped days notwithstanding",
    async (period) => {
      const data = lateFile([
        // Each like its own file: contradicts the two November days.
        [MAIN_PROFILE, "2026-09-10", 5_900_000n],
        ["copy-kassan247", "2026-09-10", 50n],
        [MAIN_PROFILE, "2026-11-10", 47n],
        [MAIN_PROFILE, "2026-11-20", 48n],
        ["copy-kassan247", "2026-11-20", 5_900_000n],
        [MAIN_PROFILE, "2026-11-21", 49n],
        ["copy-kassan247", "2026-11-21", 5_910_000n],
      ]);
      const points = await getFollowerGrowth(
        fakeDb(data).client,
        { creatorProfileId: MAIN_PROFILE, platform: "twitch", period },
        NOW.getTime(),
      );
      // The same days of every period, from the 30-day window's start.
      const byDay = new Map(
        points.map((p) => [
          p.snapshotAt.toISOString().slice(0, 10),
          Number(p.followerCount),
        ]),
      );
      expect(
        [
          "2026-11-15",
          "2026-11-20",
          "2026-11-21",
          "2026-12-01",
          "2026-12-14",
        ].map((day) => byDay.get(day)),
      ).toEqual([47, 48, 49, 6_700_000, 6_728_469]);
    },
  );

  it.each(["30d", "90d", "1y", "all"] as const)(
    "%s: a swapped day before the 30-day lookback and one inside it make two, so the swapped counts go",
    async (period) => {
      const data = lateFile([
        [MAIN_PROFILE, "2026-09-10", 46n],
        ["copy-kassan247", "2026-09-10", 5_800_000n],
        [MAIN_PROFILE, "2026-11-10", 47n],
        [MAIN_PROFILE, "2026-11-20", 48n],
        ["copy-kassan247", "2026-11-20", 5_900_000n],
      ]);
      expect(await growth(data, period)).toEqual({
        days: 14,
        steps: LATE_FILE_STEPS,
      });
    },
  );

  it("regular unmerged profile: no contact lookup, no cut, no change of start", async () => {
    const { db, client } = fakeDb({
      channels: [channel("solo")],
      ...fresh,
      creatorRows: [creatorRow(7005n)],
      metricSnapshot: [snapshot(MAIN_PROFILE, "2026-11-20T12:00:00Z", 48n)],
      shChannelDaily: [fileDay("solo", "2026-12-01", 500n)],
    });
    const fileDayLookup = vi.spyOn(db.streamHatchetSourceObject, "findFirst");
    const contactLookup = vi.spyOn(db.shLiveMetric, "findMany");
    const fileRead = vi.spyOn(db.shChannelDaily, "findMany");
    const points = await getFollowerGrowth(
      client,
      { creatorProfileId: MAIN_PROFILE, platform: "twitch", period: "30d" },
      NOW.getTime(),
    );
    // 30 days from the window's start, the stored 48 held back to it.
    expect(points).toHaveLength(30);
    expect(points[0]!.snapshotAt.toISOString().slice(0, 10)).toBe("2026-11-15");
    expect(Number(points[0]!.followerCount)).toBe(48);
    expect(Number(points.at(-1)!.followerCount)).toBe(500);
    expect(fileDayLookup).not.toHaveBeenCalled();
    expect(contactLookup).not.toHaveBeenCalled();
    // One read of the daily file, for the period's days only (30 + 35
    // before + today).
    expect(fileRead).toHaveBeenCalledTimes(1);
    const where = fileRead.mock.calls[0]![0]!.where as {
      date: { in: Date[] };
    };
    expect(where.date.in).toHaveLength(66);
    expect(warn).not.toHaveBeenCalled();
  });
});
