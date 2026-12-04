import { describe, expect, it } from "vitest";
import {
  computeGrowthFromSnapshots,
  growthPointsFromReadings,
  type GrowthReading,
  determineAcceleration,
  determineTrend,
  findClosestSnapshot,
  pctChange,
  type SnapshotPoint,
} from "./creator-growth";

const NOW = new Date("2026-07-28T12:00:00.000Z");

function snap(daysAgo: number, followers: number): SnapshotPoint {
  return {
    snapshotAt: new Date(NOW.getTime() - daysAgo * 24 * 60 * 60 * 1000),
    followerCount: BigInt(followers),
  };
}

describe("findClosestSnapshot", () => {
  const snapshots = [snap(0, 1000), snap(6, 900), snap(31, 500)];

  it("returns the closest snapshot inside the tolerance window", () => {
    const target = new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000);
    expect(findClosestSnapshot(snapshots, target, 2)).toBe(snapshots[1]);
  });

  it("returns null when nothing falls inside the window", () => {
    const target = new Date(NOW.getTime() - 14 * 24 * 60 * 60 * 1000);
    expect(findClosestSnapshot(snapshots, target, 2)).toBeNull();
  });
});

describe("pctChange", () => {
  it("is null for a missing or zero base — unknown, not 0%", () => {
    expect(pctChange(1000n, null)).toBeNull();
    expect(pctChange(1000n, 0n)).toBeNull();
    expect(pctChange(null, 500n)).toBeNull();
  });

  it("computes signed percentage change", () => {
    expect(pctChange(1100n, 1000n)).toBeCloseTo(10);
    expect(pctChange(900n, 1000n)).toBeCloseTo(-10);
  });
});

describe("determineTrend / determineAcceleration", () => {
  it("treats unknown pct as FLAT/STABLE", () => {
    expect(determineTrend(null)).toBe("FLAT");
    expect(determineAcceleration(null, 5)).toBe("STABLE");
    expect(determineAcceleration(5, null)).toBe("STABLE");
  });

  it("thresholds at ±0.5", () => {
    expect(determineTrend(0.6)).toBe("UP");
    expect(determineTrend(-0.6)).toBe("DOWN");
    expect(determineTrend(0.4)).toBe("FLAT");
  });
});

describe("computeGrowthFromSnapshots", () => {
  it("returns null with no snapshots", () => {
    expect(computeGrowthFromSnapshots([], NOW)).toBeNull();
  });

  it("marks everything unknown with a single snapshot", () => {
    const rollup = computeGrowthFromSnapshots([snap(0, 1000)], NOW)!;
    expect(rollup.followerCount).toBe(1000n);
    expect(rollup.delta7d).toBeNull();
    expect(rollup.pct7d).toBeNull();
    expect(rollup.trendDirection).toBe("FLAT");
  });

  it("computes real deltas when comparison snapshots exist", () => {
    const rollup = computeGrowthFromSnapshots(
      [
        snap(0, 1100),
        snap(1, 1080),
        snap(7, 1000),
        snap(14, 950),
        snap(30, 800),
      ],
      NOW,
    )!;
    expect(rollup.delta1d).toBe(20n);
    expect(rollup.delta7d).toBe(100n);
    expect(rollup.delta30d).toBe(300n);
    expect(rollup.pct7d).toBeCloseTo(10);
    expect(rollup.trendDirection).toBe("UP");
  });

  it("nulls only the windows whose comparison snapshot is missing", () => {
    // Gap: nothing near 7d (±2d) — but 1d and 30d exist.
    const rollup = computeGrowthFromSnapshots(
      [snap(0, 1100), snap(1, 1080), snap(30, 800)],
      NOW,
    )!;
    expect(rollup.delta1d).toBe(20n);
    expect(rollup.delta7d).toBeNull();
    expect(rollup.pct7d).toBeNull();
    expect(rollup.delta30d).toBe(300n);
    // Unknown 7d pct must not fabricate a trend.
    expect(rollup.trendDirection).toBe("FLAT");
    expect(rollup.acceleration).toBe("STABLE");
  });

  it("distinguishes measured-flat (0) from unknown (null)", () => {
    const rollup = computeGrowthFromSnapshots(
      [snap(0, 1000), snap(7, 1000)],
      NOW,
    )!;
    expect(rollup.delta7d).toBe(0n);
    expect(rollup.pct7d).toBe(0);
  });
});

describe("computeGrowthFromSnapshots, account read once a week", () => {
  it("keeps the 7-day figure on every day until the next reading", () => {
    // Readings 7 days apart; today is 1, 4 and 6 days after the newest one.
    for (const age of [1, 4, 6]) {
      const rollup = computeGrowthFromSnapshots(
        [snap(age, 1100), snap(age + 7, 1000)],
        NOW,
      )!;
      expect(rollup.delta7d).toBe(100n);
      expect(rollup.pct7d).toBeCloseTo(10);
    }
  });

  it("never compares the newest reading with itself", () => {
    // Six days after a lone pair 20 days apart: no reading near 7 days
    // before the newest one, so the figure is unknown, not a flat 0.
    const rollup = computeGrowthFromSnapshots(
      [snap(6, 1100), snap(26, 1000)],
      NOW,
    )!;
    expect(rollup.delta7d).toBeNull();
  });

  it("gives no figure when the newest reading is too old", () => {
    const rollup = computeGrowthFromSnapshots(
      [snap(10, 1100), snap(17, 1000)],
      NOW,
    )!;
    expect(rollup.followerCount).toBe(1100n);
    expect(rollup.delta7d).toBeNull();
    expect(rollup.trendDirection).toBe("FLAT");
  });
});

describe("growthPointsFromReadings", () => {
  const at = (iso: string) => Date.parse(iso);
  const now = new Date("2026-12-04T12:00:00Z");
  const growth = (platform: string, readings: GrowthReading[]) =>
    computeGrowthFromSnapshots(
      growthPointsFromReadings(platform, readings),
      now,
    );

  it("gives a YouTube count that held for weeks a 7-day change of 0", () => {
    // One stored change a month ago; the daily check confirmed it today.
    const result = growth("youtube", [
      { at: at("2026-11-02T11:30:00Z"), count: 41_000_000, kind: "snapshot" },
      { at: at("2026-12-04T11:30:00Z"), count: 41_000_000, kind: "now" },
    ]);
    expect(result?.delta7d).toBe(0n);
    expect(result?.delta30d).toBe(0n);
  });

  it("measures a YouTube change against the count held 7 days before", () => {
    const result = growth("youtube", [
      { at: at("2026-11-20T11:30:00Z"), count: 950_000, kind: "snapshot" },
      { at: at("2026-12-01T11:30:00Z"), count: 954_000, kind: "snapshot" },
      { at: at("2026-12-04T11:30:00Z"), count: 954_000, kind: "now" },
    ]);
    expect(result?.delta7d).toBe(4_000n);
  });

  it("reads Twitch from the daily file on stream days", () => {
    const file = (iso: string, count: number): GrowthReading => ({
      at: at(`${iso}T23:59:59.999Z`),
      count,
      kind: "file",
    });
    const result = growth("twitch", [
      file("2026-11-24", 6_100),
      file("2026-11-27", 6_200),
      file("2026-12-03", 6_311),
    ]);
    // 7 days before Dec 3 is Nov 26: the Nov 24 reading, 2 days earlier.
    expect(result?.delta7d).toBe(211n);
  });

  it("leaves Twitch unknown when the channel was not read for over 8 days", () => {
    const result = growth("twitch", [
      { at: at("2026-11-10T23:59:59Z"), count: 5_000, kind: "file" },
      { at: at("2026-12-03T23:59:59Z"), count: 5_400, kind: "file" },
    ]);
    expect(result?.delta7d).toBeNull();
  });

  it("drops a lagging source when there are good readings", () => {
    // lulu_panzona: the export's 913 next to the daily file's 6,311.
    const result = growth("twitch", [
      { at: at("2026-11-26T23:59:59Z"), count: 6_250, kind: "file" },
      { at: at("2026-11-30T00:00:00Z"), count: 913, kind: "weak" },
      { at: at("2026-12-03T23:59:59Z"), count: 6_311, kind: "file" },
    ]);
    expect(result?.delta7d).toBe(61n);
  });

  it("keeps only real changes on Instagram, TikTok and X", () => {
    // A figure Stream Hatchet repeated for a month is not a "+0".
    const result = growth("instagram", [
      { at: at("2026-11-02T00:00:00Z"), count: 3_446_014, kind: "snapshot" },
      { at: at("2026-12-01T12:00:00Z"), count: 3_446_014, kind: "now" },
    ]);
    expect(result?.delta7d).toBeNull();
  });

  it("returns nothing without readings", () => {
    expect(growthPointsFromReadings("youtube", [])).toEqual([]);
  });

  it("covers a week before the first reading as unknown", () => {
    const result = growth("kick", [
      { at: at("2026-12-01T00:00:00Z"), count: 100, kind: "snapshot" },
      { at: at("2026-12-04T00:00:00Z"), count: 120, kind: "now" },
    ]);
    expect(result?.delta7d).toBeNull();
    // The 100 held until the next reading, so the day before was 100.
    expect(result?.delta1d).toBe(20n);
  });
});
