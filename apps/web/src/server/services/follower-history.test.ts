import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@twitchmetrics/database";
import {
  buildDailyFollowerSeries,
  getNewFollowers,
  newFollowersDays,
  sumNewFollowers,
  type FollowerReading,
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
