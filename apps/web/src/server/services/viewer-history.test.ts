import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@twitchmetrics/database";

// Quiet: the first block's fake accounts carry no profile id and its client
// has no contact tables, so there the contact lookup fails, warns and every
// channel is kept, as before the change.
vi.mock("@/lib/logger", () => ({
  createLogger: () => ({
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import {
  ASMONGOLD,
  CAEDREL,
  ISHOWSPEED,
  LOFIGIRL,
  MAIN_PROFILE,
  creatorRow,
  fakeDb,
  freshTableDay,
  staleTableDay,
  type FakeDbData,
} from "./creator-channel-eligibility.fixtures";
import { getViewerHistory } from "./viewer-history";

type Rollup = {
  platform: string;
  date: Date;
  averageViewers: number | null;
  peakViewers: number | null;
  primaryGameName: string | null;
};
type Snapshot = { snapshotAt: Date; extendedMetrics: unknown };

function fakePrisma(data: {
  accounts?: { platform: string; platformUserId: string }[];
  rollups?: Rollup[];
  fileRows?: Rollup[];
  snapshots?: Snapshot[];
}) {
  const snapshots = data.snapshots ?? [];
  const prisma = {
    platformAccount: {
      findMany: vi.fn(async () =>
        (data.accounts ?? []).map((account) => ({
          ...account,
          platformUsername: account.platformUserId,
        })),
      ),
    },
    channelDailyRollup: { findMany: vi.fn(async () => data.rollups ?? []) },
    shChannelDaily: { findMany: vi.fn(async () => data.fileRows ?? []) },
    metricSnapshot: {
      findFirst: vi.fn(async () => snapshots[snapshots.length - 1] ?? null),
      findMany: vi.fn(async () => snapshots),
    },
  };
  return { prisma, client: prisma as unknown as PrismaClient };
}

const input = {
  creatorProfileId: "creator-1",
  platform: "twitch" as const,
  period: "30d" as const,
};
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

describe("getViewerHistory", () => {
  it("plots Stream Hatchet's daily figures over our live readings", async () => {
    const { prisma, client } = fakePrisma({
      accounts: [{ platform: "twitch", platformUserId: "tw-1" }],
      rollups: [
        {
          platform: "twitch",
          date: day("2026-10-14"),
          averageViewers: 64867.4,
          peakViewers: 127045,
          primaryGameName: "Just Chatting",
        },
      ],
      snapshots: [
        {
          snapshotAt: new Date("2026-10-14T20:00:00Z"),
          extendedMetrics: { LIVE_VIEWER_COUNT: 108786 },
        },
      ],
    });

    const history = await getViewerHistory(client, input);

    expect(history.source).toBe("streamhatchet_rollups");
    expect(history.points).toEqual([
      {
        date: "2026-10-14T00:00:00.000Z",
        viewers: 64867,
        peak: 127045,
        game: "Just Chatting",
      },
    ]);
    // The snapshot series is only loaded when there is no SH data.
    expect(prisma.metricSnapshot.findMany).not.toHaveBeenCalled();
    expect(history.latestAt).toBe("2026-10-14T20:00:00.000Z");
  });

  it("keeps the larger of a day's yt and ytg rows", async () => {
    const { client } = fakePrisma({
      accounts: [{ platform: "youtube", platformUserId: "yt-1" }],
      rollups: [
        {
          platform: "yt",
          date: day("2026-10-20"),
          averageViewers: 300,
          peakViewers: 900,
          primaryGameName: "Minecraft",
        },
        {
          platform: "ytg",
          date: day("2026-10-20"),
          averageViewers: 120,
          peakViewers: 1500,
          primaryGameName: null,
        },
      ],
    });

    const history = await getViewerHistory(client, {
      ...input,
      platform: "youtube",
    });

    expect(history.points).toEqual([
      {
        date: "2026-10-20T00:00:00.000Z",
        viewers: 300,
        peak: 1500,
        game: "Minecraft",
      },
    ]);
  });

  it("falls back to our live readings when Stream Hatchet has nothing", async () => {
    const { client } = fakePrisma({
      accounts: [{ platform: "twitch", platformUserId: "tw-1" }],
      snapshots: [
        {
          snapshotAt: new Date("2026-10-20T12:00:00Z"),
          extendedMetrics: { LIVE_VIEWER_COUNT: 950, CURRENT_GAME: "Tibia" },
        },
        {
          snapshotAt: new Date("2026-10-21T12:00:00Z"),
          extendedMetrics: { IS_LIVE: false },
        },
      ],
    });

    const history = await getViewerHistory(client, input);

    expect(history.source).toBe("snapshots");
    expect(history.points).toEqual([
      { date: "2026-10-20T12:00:00.000Z", viewers: 950, game: "Tibia" },
    ]);
  });

  it("returns the creator's other streaming platforms next to the requested one", async () => {
    const { client } = fakePrisma({
      accounts: [
        { platform: "twitch", platformUserId: "tw-1" },
        { platform: "youtube", platformUserId: "yt-1" },
      ],
      rollups: [
        {
          platform: "twitch",
          date: day("2026-10-20"),
          averageViewers: 36_000,
          peakViewers: 51_000,
          primaryGameName: "Just Chatting",
        },
        {
          platform: "yt",
          date: day("2026-10-20"),
          averageViewers: 72_000,
          peakViewers: 90_000,
          primaryGameName: null,
        },
      ],
    });

    const history = await getViewerHistory(client, input);

    expect(history.points.map((point) => point.viewers)).toEqual([36_000]);
    expect(history.otherPlatforms).toEqual([
      {
        platform: "youtube",
        points: [
          {
            date: day("2026-10-20").toISOString(),
            viewers: 72_000,
            peak: 90_000,
          },
        ],
      },
    ]);
  });

  it("still shows the streaming platforms when the main one isn't covered", async () => {
    const { client } = fakePrisma({
      accounts: [{ platform: "kick", platformUserId: "k-1" }],
      rollups: [
        {
          platform: "kick",
          date: day("2026-10-20"),
          averageViewers: 900,
          peakViewers: null,
          primaryGameName: null,
        },
      ],
    });

    const history = await getViewerHistory(client, {
      ...input,
      platform: "instagram",
    });

    expect(history.points).toEqual([]);
    expect(history.otherPlatforms.map((entry) => entry.platform)).toEqual([
      "kick",
    ]);
  });

  it("shows the live badge from a fresh reading alongside SH data", async () => {
    const { client } = fakePrisma({
      accounts: [{ platform: "twitch", platformUserId: "tw-1" }],
      rollups: [
        {
          platform: "twitch",
          date: day("2026-10-14"),
          averageViewers: 5000,
          peakViewers: 8000,
          primaryGameName: null,
        },
      ],
      snapshots: [
        {
          snapshotAt: new Date(Date.now() - 5 * 60 * 1000),
          extendedMetrics: { IS_LIVE: true, LIVE_VIEWER_COUNT: 7100 },
        },
      ],
    });

    const history = await getViewerHistory(client, input);

    expect(history.liveInfo).toEqual({ viewers: 7100 });
  });

  it("takes a day from Stream Hatchet's daily file over the session rollups", async () => {
    const row = (
      date: string,
      averageViewers: number,
      peakViewers: number,
    ) => ({
      platform: "twitch",
      date: day(date),
      averageViewers,
      peakViewers,
      primaryGameName: "Just Chatting",
    });
    const { client } = fakePrisma({
      accounts: [{ platform: "twitch", platformUserId: "tw-1" }],
      rollups: [row("2026-10-13", 900, 1500), row("2026-10-14", 1000, 2000)],
      fileRows: [row("2026-10-14", 1100, 2400), row("2026-10-12", 700, 800)],
    });

    const history = await getViewerHistory(client, input);

    expect(
      history.points.map((p) => [p.date.slice(0, 10), p.viewers, p.peak]),
    ).toEqual([
      ["2026-10-12", 700, 800],
      ["2026-10-13", 900, 1500],
      ["2026-10-14", 1100, 2400],
    ]);
  });
});

describe("getViewerHistory and the creator's contact", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const now = new Date();
  const daysAgo = (n: number) =>
    new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS - n * DAY_MS);
  const viewerDay = (
    platformUserId: string,
    date: Date,
    averageViewers: number,
    peakViewers: number,
    primaryGameName: string,
  ) => ({
    platform: "twitch",
    platformUserId,
    date,
    averageViewers,
    peakViewers,
    primaryGameName,
  });

  /**
   * IShowSpeed, QA 2026-12-13: Kassan247's "Always On" at 1 viewer on the
   * chart, on days the main channel was off.
   */
  const speedViewers = {
    channelDailyRollup: [
      viewerDay("ishowspeed", daysAgo(3), 40_000, 90_000, "IRL"),
      viewerDay("kassan247", daysAgo(2), 1, 1, "Always On"),
    ],
    shChannelDaily: [
      viewerDay("ishowspeed", daysAgo(5), 35_000, 70_000, "IRL"),
      viewerDay("kassan247", daysAgo(4), 1, 2, "Always On"),
    ],
  };

  async function history(data: FakeDbData) {
    const { db, client } = fakeDb(data);
    const rollupRead = vi.spyOn(db.channelDailyRollup, "findMany");
    const fileRead = vi.spyOn(db.shChannelDaily, "findMany");
    const result = await getViewerHistory(client, {
      ...input,
      creatorProfileId: MAIN_PROFILE,
    });
    return {
      points: result.points.map((p) => [p.date, p.viewers, p.peak, p.game]),
      rollupChannels: rollupRead.mock.calls[0]?.[0]?.where?.OR,
      // The last read of the daily file: the contact lookup's comes first.
      fileChannels: fileRead.mock.calls.at(-1)?.[0]?.where?.OR,
    };
  }

  it("IShowSpeed repro: Kassan247 (live, not under the contact) is not in the channels read, ishowspeed stays", async () => {
    expect(
      await history({
        ...ISHOWSPEED,
        ...speedViewers,
        tableDay: freshTableDay(now),
      }),
    ).toEqual({
      points: [
        [daysAgo(5).toISOString(), 35_000, 70_000, "IRL"],
        [daysAgo(3).toISOString(), 40_000, 90_000, "IRL"],
      ],
      rollupChannels: [
        { platform: "twitch", OR: [{ platformUserId: "ishowspeed" }] },
      ],
      fileChannels: [{ platform: "twitch", platformUserId: "ishowspeed" }],
    });
  });

  it.each([
    ["the file is stale", { tableDay: staleTableDay(now) }],
    ["the file was never imported", { tableDay: null }],
    [
      "the profile has no creator row",
      { tableDay: freshTableDay(now), creatorRows: [] },
    ],
    [
      "the profile has two contacts on the day",
      {
        tableDay: freshTableDay(now),
        creatorRows: [creatorRow(7001n), creatorRow(7009n)],
      },
    ],
  ])(
    "not authoritative (%s): every channel is read, as before the change",
    async (_case, contact) => {
      expect(
        await history({ ...ISHOWSPEED, ...speedViewers, ...contact }),
      ).toEqual({
        points: [
          [daysAgo(5).toISOString(), 35_000, 70_000, "IRL"],
          [daysAgo(4).toISOString(), 1, 2, "Always On"],
          [daysAgo(3).toISOString(), 40_000, 90_000, "IRL"],
          [daysAgo(2).toISOString(), 1, 1, "Always On"],
        ],
        rollupChannels: [
          { platform: "twitch", OR: [{ platformUserId: "ishowspeed" }] },
          { platform: "twitch", OR: [{ platformUserId: "kassan247" }] },
        ],
        fileChannels: [
          { platform: "twitch", platformUserId: "ishowspeed" },
          { platform: "twitch", platformUserId: "kassan247" },
        ],
      });
    },
  );

  it("header not confirmed under the contact: Kassan247 is still left out of the viewers", async () => {
    const result = await history({
      ...ISHOWSPEED,
      ...speedViewers,
      channelRows: [],
      tableDay: freshTableDay(now),
    });
    expect(result.points.map((p) => p[3])).toEqual(["IRL", "IRL"]);
    expect(result.fileChannels).toEqual([
      { platform: "twitch", platformUserId: "ishowspeed" },
    ]);
  });

  it("LofiGirl-shaped: the channel under another contact is not read", async () => {
    const result = await history({
      ...LOFIGIRL,
      tableDay: freshTableDay(now),
      channelDailyRollup: [
        viewerDay("lofigirl", daysAgo(3), 300, 500, "Music"),
        viewerDay("lofi-extra", daysAgo(2), 9_000, 12_000, "Slots"),
      ],
    });
    expect(result.points.map((p) => p[3])).toEqual(["Music"]);
    expect(result.fileChannels).toEqual([
      { platform: "twitch", platformUserId: "lofigirl" },
    ]);
  });

  it("Asmongold-shaped: the retired @asmongold is not live in the daily file and stays in the channels read", async () => {
    const result = await history({
      ...ASMONGOLD,
      tableDay: freshTableDay(now),
      channelDailyRollup: [
        viewerDay("zackrawrr", daysAgo(3), 40_000, 60_000, "Just Chatting"),
      ],
    });
    expect(result.points.map((p) => p[1])).toEqual([40_000]);
    expect(result.fileChannels).toEqual([
      { platform: "twitch", platformUserId: "zackrawrr" },
      { platform: "twitch", platformUserId: "asmongold247" },
      { platform: "twitch", platformUserId: "asmongold" },
    ]);
  });

  it("Caedrel: caedrel and caedrel247 are both read", async () => {
    const result = await history({
      ...CAEDREL,
      tableDay: freshTableDay(now),
      channelDailyRollup: [
        viewerDay("caedrel", daysAgo(3), 30_000, 60_000, "League of Legends"),
        viewerDay("caedrel247", daysAgo(2), 900, 1_500, "League of Legends"),
      ],
    });
    expect(result.points.map((p) => p[1])).toEqual([30_000, 900]);
    expect(result.fileChannels).toEqual([
      { platform: "twitch", platformUserId: "caedrel" },
      { platform: "twitch", platformUserId: "caedrel247" },
    ]);
  });
});
