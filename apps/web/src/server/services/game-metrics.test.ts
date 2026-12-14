import { describe, expect, it } from "vitest";
import {
  deriveGameMetrics,
  intervalWeights,
  summarizeViewerSeries,
} from "./game-metrics";

describe("deriveGameMetrics", () => {
  it("returns zeroed metrics when no snapshots exist", () => {
    expect(deriveGameMetrics([], new Date("2026-03-28T03:00:00.000Z"))).toEqual(
      {
        currentViewers: 0,
        currentChannels: 0,
        peakViewers24h: 0,
        avgViewers7d: 0,
        avgLiveChannels: 0,
        hoursWatched7d: 0n,
      },
    );
  });

  it("derives current, peak, averages, and viewer hours from recent snapshots", () => {
    const now = new Date("2026-03-28T03:00:00.000Z");
    const snapshots = [
      {
        snapshotAt: new Date("2026-03-28T01:30:00.000Z"),
        totalViewers: 100,
        totalChannels: 10,
      },
      {
        snapshotAt: new Date("2026-03-28T02:00:00.000Z"),
        totalViewers: 200,
        totalChannels: 20,
      },
      {
        snapshotAt: new Date("2026-03-28T02:30:00.000Z"),
        totalViewers: 300,
        totalChannels: 30,
      },
    ];

    expect(deriveGameMetrics(snapshots, now)).toEqual({
      currentViewers: 300,
      currentChannels: 30,
      peakViewers24h: 300,
      avgViewers7d: 200,
      avgLiveChannels: 20,
      hoursWatched7d: 300n,
    });
  });

  it("ignores snapshots outside the rolling windows for peak and averages", () => {
    const now = new Date("2026-03-28T03:00:00.000Z");
    const snapshots = [
      {
        snapshotAt: new Date("2026-03-20T03:00:00.000Z"),
        totalViewers: 999,
        totalChannels: 99,
      },
      {
        snapshotAt: new Date("2026-03-27T23:00:00.000Z"),
        totalViewers: 100,
        totalChannels: 10,
      },
      {
        snapshotAt: new Date("2026-03-28T02:30:00.000Z"),
        totalViewers: 200,
        totalChannels: 20,
      },
    ];

    expect(deriveGameMetrics(snapshots, now)).toEqual({
      currentViewers: 200,
      currentChannels: 20,
      peakViewers24h: 200,
      avgViewers7d: 150,
      avgLiveChannels: 15,
      hoursWatched7d: 150n,
    });
  });

  it("does not let a cluster of duplicate-timestamp snapshots skew the averages", () => {
    const now = new Date("2026-03-28T03:00:00.000Z");
    const at = (iso: string, viewers: number) => ({
      snapshotAt: new Date(iso),
      totalViewers: viewers,
      totalChannels: viewers / 10,
    });
    // One retried slot wrote the same spike five times; an unweighted mean
    // would be (5×1000 + 100 + 100) / 7 ≈ 742.
    const snapshots = [
      at("2026-03-28T01:30:00.000Z", 100),
      ...Array.from({ length: 5 }, () => at("2026-03-28T02:00:00.000Z", 1000)),
      at("2026-03-28T02:30:00.000Z", 100),
    ];
    const metrics = deriveGameMetrics(snapshots, now);
    expect(metrics.avgViewers7d).toBe(400);
    expect(metrics.avgLiveChannels).toBe(40);
    expect(metrics.avgViewers7d).toBeLessThanOrEqual(metrics.peakViewers24h);
  });

  it("weights unevenly spaced snapshots by the time they cover", () => {
    const now = new Date("2026-03-28T03:00:00.000Z");
    const snapshots = [
      // covers 30 min (gap to next is 2h, clamped)
      {
        snapshotAt: new Date("2026-03-28T00:00:00.000Z"),
        totalViewers: 400,
        totalChannels: 40,
      },
      // covers 10 min
      {
        snapshotAt: new Date("2026-03-28T02:00:00.000Z"),
        totalViewers: 100,
        totalChannels: 10,
      },
      // last: covers 30 min
      {
        snapshotAt: new Date("2026-03-28T02:10:00.000Z"),
        totalViewers: 100,
        totalChannels: 10,
      },
    ];
    // (400·30 + 100·10 + 100·30) / 70 = 228.57
    expect(deriveGameMetrics(snapshots, now).avgViewers7d).toBe(228);
  });

  it("uses a single snapshot's own values", () => {
    const now = new Date("2026-03-28T03:00:00.000Z");
    const metrics = deriveGameMetrics(
      [
        {
          snapshotAt: new Date("2026-03-28T02:30:00.000Z"),
          totalViewers: 123,
          totalChannels: 7,
        },
      ],
      now,
    );
    expect(metrics.avgViewers7d).toBe(123);
    expect(metrics.avgLiveChannels).toBe(7);
  });
});

describe.each([
  {
    cadence: "hourly samples (after the 2026-12-04 switch)",
    now: new Date("2026-12-12T13:00:00.000Z"),
    stepMs: 60 * 60_000,
    spike: { avgViewers7d: 158, avgLiveChannels: 15, hoursWatched7d: 26_699n },
    latest: { avgViewers7d: 100, avgLiveChannels: 10, hoursWatched7d: 16_950n },
    offSlot: {
      avgViewers7d: 130,
      avgLiveChannels: 13,
      hoursWatched7d: 22_100n,
    },
  },
  {
    cadence: "30-minute samples (before the 2026-12-04 switch)",
    now: new Date("2026-12-03T13:00:00.000Z"),
    stepMs: 30 * 60_000,
    spike: { avgViewers7d: 129, avgLiveChannels: 12, hoursWatched7d: 21_750n },
    latest: { avgViewers7d: 100, avgLiveChannels: 10, hoursWatched7d: 16_875n },
    offSlot: {
      avgViewers7d: 113,
      avgLiveChannels: 11,
      hoursWatched7d: 19_100n,
    },
  },
])(
  "deriveGameMetrics window (now - period, now] with $cadence",
  ({ now, stepMs, spike, latest, offSlot }) => {
    const DAY_MS = 24 * 60 * 60_000;
    const WEEK_MS = 7 * DAY_MS;
    const sample = (atMs: number, viewers: number, channels: number) => ({
      snapshotAt: new Date(atMs),
      totalViewers: viewers,
      totalChannels: channels,
    });
    const constantWeek = () =>
      Array.from({ length: WEEK_MS / stepMs }, (_, index) =>
        sample(now.getTime() - index * stepMs, 100, 10),
      );
    const constantMetrics = {
      currentViewers: 100,
      currentChannels: 10,
      peakViewers24h: 100,
      avgViewers7d: 100,
      avgLiveChannels: 10,
      hoursWatched7d: 16_800n,
    };

    it("gives 16,800 watch hours for a constant 100-viewer week", () => {
      expect(deriveGameMetrics(constantWeek(), now)).toEqual(constantMetrics);
    });

    it("excludes a sample exactly at now - 7d from the 7d average and hours", () => {
      const exactly7dAgo = now.getTime() - WEEK_MS;
      expect(
        deriveGameMetrics(
          [sample(exactly7dAgo, 100, 10), ...constantWeek()],
          now,
        ),
      ).toEqual(constantMetrics);
      expect(
        deriveGameMetrics(
          [sample(exactly7dAgo, 50_000, 5_000), ...constantWeek()],
          now,
        ),
      ).toEqual(constantMetrics);
    });

    it("excludes a spike exactly at now - 24h from the 24h peak but keeps it in the 7d window", () => {
      const exactly24hAgo = now.getTime() - DAY_MS;
      const snapshots = constantWeek().map((snapshot) =>
        snapshot.snapshotAt.getTime() === exactly24hAgo
          ? sample(exactly24hAgo, 9_999, 999)
          : snapshot,
      );
      expect(
        snapshots.filter((snapshot) => snapshot.totalViewers === 9_999),
      ).toHaveLength(1);
      expect(deriveGameMetrics(snapshots, now)).toEqual({
        ...constantMetrics,
        ...spike,
        peakViewers24h: 100,
      });
    });

    it("includes the latest sample exactly at now", () => {
      const snapshots = constantWeek().map((snapshot) =>
        snapshot.snapshotAt.getTime() === now.getTime()
          ? sample(now.getTime(), 250, 25)
          : snapshot,
      );
      expect(deriveGameMetrics(snapshots, now)).toEqual({
        ...latest,
        currentViewers: 250,
        currentChannels: 25,
        peakViewers24h: 250,
      });
    });

    it("excludes samples after now from every output", () => {
      const future = [
        sample(now.getTime() + 1, 77_777, 7_777),
        sample(now.getTime() + stepMs, 88_888, 8_888),
      ];
      expect(deriveGameMetrics([...constantWeek(), ...future], now)).toEqual(
        constantMetrics,
      );
      expect(deriveGameMetrics(future, now)).toEqual(
        deriveGameMetrics([], now),
      );
    });

    it("includes and normally weights an off-slot reading just inside the window", () => {
      const offSlotAt = new Date(now.getTime() - WEEK_MS + 7 * 60_000);
      expect(offSlotAt.toISOString().slice(11, 16)).toBe("13:07");
      expect(
        deriveGameMetrics(
          [sample(offSlotAt.getTime(), 6_000, 600), ...constantWeek()],
          now,
        ),
      ).toEqual({ ...constantMetrics, ...offSlot });
    });
  },
);

describe("intervalWeights", () => {
  it("lets an hourly reading from 2026-12-05 stand for its hour", () => {
    const at = (iso: string) => ({ snapshotAt: new Date(iso) });
    expect(
      intervalWeights([
        at("2026-12-05T10:00:00.000Z"),
        at("2026-12-05T11:00:00.000Z"),
        at("2026-12-05T14:00:00.000Z"),
      ]),
    ).toEqual([60 * 60_000, 60 * 60_000, 60 * 60_000]);
  });

  it("clamps gaps to 30 minutes and gives the last snapshot 30 minutes", () => {
    const at = (iso: string) => ({
      snapshotAt: new Date(iso),
      totalViewers: 0,
      totalChannels: 0,
    });
    expect(
      intervalWeights([
        at("2026-03-28T00:00:00.000Z"),
        at("2026-03-28T00:00:00.000Z"),
        at("2026-03-28T00:10:00.000Z"),
        at("2026-03-28T05:00:00.000Z"),
      ]),
    ).toEqual([0, 10 * 60_000, 30 * 60_000, 30 * 60_000]);
  });
});

describe("summarizeViewerSeries", () => {
  // A week of half-hourly snapshots with a gap and an off-slot reading, ending
  // at the newest snapshot — what the game page loads. (No two share a time:
  // (gameId, snapshotAt) is unique.)
  const until = new Date("2026-10-08T14:00:00.000Z");
  const week = Array.from({ length: 7 * 48 }, (_, index) => ({
    snapshotAt: new Date(until.getTime() - index * 30 * 60_000),
    totalViewers: 50_000 + ((index * 7_919) % 90_000),
    totalChannels: 1_000 + (index % 50),
  }))
    .filter((_, index) => index < 40 || index > 46)
    .concat({
      snapshotAt: new Date(until.getTime() - 45 * 60_000),
      totalViewers: 400_000,
      totalChannels: 1,
    });

  it("prints the header's 7d average for the header's window", () => {
    expect(summarizeViewerSeries(week).average).toBe(
      deriveGameMetrics(week, until).avgViewers7d,
    );
  });

  it("prints the header's 24h peak for the last 24h", () => {
    const day = week.filter(
      (point) => point.snapshotAt.getTime() > until.getTime() - 86_400_000,
    );
    expect(summarizeViewerSeries(day).peak).toBe(
      deriveGameMetrics(week, until).peakViewers24h,
    );
  });

  it("is order-independent and zero for an empty window", () => {
    expect(summarizeViewerSeries([...week].reverse())).toEqual(
      summarizeViewerSeries(week),
    );
    expect(summarizeViewerSeries([])).toEqual({ average: 0, peak: 0 });
  });
});
