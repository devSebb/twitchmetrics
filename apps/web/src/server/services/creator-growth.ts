import { Platform, prisma } from "@twitchmetrics/database";

export type SnapshotPoint = {
  snapshotAt: Date;
  followerCount: bigint | null;
};

/**
 * Null delta/pct = "no comparison snapshot within tolerance" — unknown, not
 * flat. This is the single growth-computation implementation; the standalone
 * worker (workers/growth-rollup.ts) imports it too, so the two can't drift.
 */
export type GrowthRollupData = {
  followerCount: bigint;
  delta1d: bigint | null;
  delta7d: bigint | null;
  delta30d: bigint | null;
  pct1d: number | null;
  pct7d: number | null;
  pct30d: number | null;
  trendDirection: string;
  acceleration: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A rollup row is "known" when its 7d comparison actually existed. Unknown
 * rows (null delta/pct) must serialize as missing data, never as a flat 0
 * trend — public surfaces filter through this guard.
 */
export function isKnownGrowthRollup<
  T extends { delta7d: bigint | null; pct7d: number | null },
>(rollup: T): rollup is T & { delta7d: bigint; pct7d: number } {
  return rollup.delta7d !== null && rollup.pct7d !== null;
}

export function findClosestSnapshot(
  snapshots: SnapshotPoint[],
  targetDate: Date,
  toleranceDays: number,
): SnapshotPoint | null {
  const toleranceMs = toleranceDays * DAY_MS;
  const targetMs = targetDate.getTime();

  let closest: SnapshotPoint | null = null;
  let closestDiff = Number.POSITIVE_INFINITY;

  for (const snapshot of snapshots) {
    const diff = Math.abs(snapshot.snapshotAt.getTime() - targetMs);
    if (diff <= toleranceMs && diff < closestDiff) {
      closest = snapshot;
      closestDiff = diff;
    }
  }

  return closest;
}

/** Percentage change; null when the base is missing or zero (unknown). */
export function pctChange(
  current: bigint | null,
  base: bigint | null,
): number | null {
  if (current === null || base === null || base === 0n) return null;
  return (Number(current - base) / Number(base)) * 100;
}

function roundPct(pct: number | null): number | null {
  return pct === null ? null : Math.round(pct * 100) / 100;
}

/** Trend from the 7d pct; unknown pct reads as FLAT for ranking stability. */
export function determineTrend(pct7d: number | null): string {
  if (pct7d === null) return "FLAT";
  if (pct7d > 0.5) return "UP";
  if (pct7d < -0.5) return "DOWN";
  return "FLAT";
}

export function determineAcceleration(
  pct7d: number | null,
  prevPct7d: number | null,
): string {
  if (pct7d === null || prevPct7d === null) return "STABLE";
  const diff = pct7d - prevPct7d;
  if (diff > 0.5) return "ACCELERATING";
  if (diff < -0.5) return "DECELERATING";
  return "STABLE";
}

/**
 * A newest reading older than this supports no change figure: a weekly
 * source is at most 8 days old on the day before its next reading.
 */
export const GROWTH_MAX_LATEST_AGE_DAYS = 9;

/**
 * Pure growth computation over a creator+platform's snapshots (newest
 * first). Returns null when there are no snapshots at all; deltas/pcts are
 * null when the comparison snapshot for that window is missing.
 *
 * The windows are counted back from the NEWEST reading, not from `now`.
 * Counted from `now`, an account read once a week (Stream Hatchet's social
 * export) had a 7-day figure only on the two days after each reading, and
 * six days after it the reading "7 days ago" was the newest one itself, a
 * false flat 0. For an account polled every day the two are the same thing.
 */
export function computeGrowthFromSnapshots(
  snapshots: SnapshotPoint[],
  now: Date = new Date(),
): GrowthRollupData | null {
  if (snapshots.length === 0) return null;

  const latest = snapshots[0]!;
  const latestFollowers = latest.followerCount ?? 0n;
  const anchorMs = latest.snapshotAt.getTime();

  if (
    snapshots.length < 2 ||
    now.getTime() - anchorMs > GROWTH_MAX_LATEST_AGE_DAYS * DAY_MS
  ) {
    // A single observation, or one too old to speak for today, cannot
    // support any delta — all unknown.
    return {
      followerCount: latestFollowers,
      delta1d: null,
      delta7d: null,
      delta30d: null,
      pct1d: null,
      pct7d: null,
      pct30d: null,
      trendDirection: "FLAT",
      acceleration: "STABLE",
    };
  }

  const snap1d = findClosestSnapshot(
    snapshots,
    new Date(anchorMs - 1 * DAY_MS),
    1,
  );
  const snap7d = findClosestSnapshot(
    snapshots,
    new Date(anchorMs - 7 * DAY_MS),
    2,
  );
  const snap14d = findClosestSnapshot(
    snapshots,
    new Date(anchorMs - 14 * DAY_MS),
    2,
  );
  const snap30d = findClosestSnapshot(
    snapshots,
    new Date(anchorMs - 30 * DAY_MS),
    3,
  );

  const deltaFrom = (base: SnapshotPoint | null): bigint | null =>
    base && base.followerCount !== null
      ? latestFollowers - base.followerCount
      : null;

  const pct1d = pctChange(latestFollowers, snap1d?.followerCount ?? null);
  const pct7d = pctChange(latestFollowers, snap7d?.followerCount ?? null);
  const pct30d = pctChange(latestFollowers, snap30d?.followerCount ?? null);

  const prevPct7d =
    snap7d && snap14d
      ? pctChange(snap7d.followerCount, snap14d.followerCount)
      : null;

  return {
    followerCount: latestFollowers,
    delta1d: deltaFrom(snap1d),
    delta7d: deltaFrom(snap7d),
    delta30d: deltaFrom(snap30d),
    pct1d: roundPct(pct1d),
    pct7d: roundPct(pct7d),
    pct30d: roundPct(pct30d),
    trendDirection: determineTrend(pct7d),
    acceleration: determineAcceleration(pct7d, prevPct7d),
  };
}

async function computeGrowthRollup(
  creatorProfileId: string,
  platform: Platform,
): Promise<GrowthRollupData | null> {
  const snapshots = await prisma.metricSnapshot.findMany({
    where: { creatorProfileId, platform },
    orderBy: { snapshotAt: "desc" },
    take: 200,
    select: {
      snapshotAt: true,
      followerCount: true,
    },
  });

  return computeGrowthFromSnapshots(snapshots);
}

export async function recomputeCreatorGrowthRollups(
  creatorProfileId: string,
  platforms: Platform[],
): Promise<number> {
  let updated = 0;

  for (const platform of [...new Set(platforms)]) {
    const rollup = await computeGrowthRollup(creatorProfileId, platform);

    if (!rollup) {
      continue;
    }

    await prisma.creatorGrowthRollup.upsert({
      where: {
        creatorProfileId_platform: {
          creatorProfileId,
          platform,
        },
      },
      update: {
        followerCount: rollup.followerCount,
        delta1d: rollup.delta1d,
        delta7d: rollup.delta7d,
        delta30d: rollup.delta30d,
        pct1d: rollup.pct1d,
        pct7d: rollup.pct7d,
        pct30d: rollup.pct30d,
        trendDirection: rollup.trendDirection,
        acceleration: rollup.acceleration,
        computedAt: new Date(),
      },
      create: {
        creatorProfileId,
        platform,
        followerCount: rollup.followerCount,
        delta1d: rollup.delta1d,
        delta7d: rollup.delta7d,
        delta30d: rollup.delta30d,
        pct1d: rollup.pct1d,
        pct7d: rollup.pct7d,
        pct30d: rollup.pct30d,
        trendDirection: rollup.trendDirection,
        acceleration: rollup.acceleration,
      },
    });

    updated++;
  }

  return updated;
}

// ─── Card follower change from every reading we have ─────────────────────────

/**
 * One follower reading of an account for the card's follower change:
 * "file" = Stream Hatchet's daily channel file (Twitch, YouTube, stream days),
 * "snapshot" = a stored point, "weak" = a stored point from a source that
 * lags on this platform (follower-sources.ts), "now" = the account's current
 * count at its last check (lastSyncedAt).
 */
export type GrowthReading = {
  at: number;
  count: number;
  kind: "file" | "snapshot" | "weak" | "now";
};

/**
 * Platforms whose stored points are written on every change and whose last
 * check confirms the count since: the daily YouTube API check, and Kick's
 * weekly export refresh. Between two readings the count held.
 */
const HOLD_PLATFORMS = new Set(["youtube", "kick"]);
/**
 * Twitch is read only on days a channel streams (the daily file). A reading
 * stands for the days after it for this long; a longer gap is unknown.
 */
const TWITCH_HOLD_DAYS = 8;
/** The days back from the newest reading computeGrowthFromSnapshots asks for. */
const GROWTH_OFFSETS_DAYS = [0, 1, 7, 14, 30];

/**
 * The points computeGrowthFromSnapshots reads (newest first), built from
 * every reading of one account.
 *
 * WHY. Points were stored only when a count changed, so a YouTube count that
 * held for two weeks had no point "7 days ago" and the card said "Not enough
 * history" though the daily check had confirmed it every day: 81 % of listed
 * creators' cards on 2026-12-04 (Twitch 422,575 of 477,742). Here a count
 * holds from one reading to the next where we know it did (YouTube, Kick),
 * Twitch reads come from the daily file, lagging sources only fill in for a
 * channel with nothing else, and Instagram / TikTok / X keep their real
 * points only: Stream Hatchet's export often repeats months-old figures there,
 * and holding them would print a made-up "+0".
 */
export function growthPointsFromReadings(
  platform: string,
  readings: GrowthReading[],
): SnapshotPoint[] {
  const hasStrong = readings.some((r) => r.kind !== "weak");
  // One reading per UTC day: the daily file's, else the day's latest.
  const byDay = new Map<number, GrowthReading>();
  for (const r of readings) {
    if (r.kind === "weak" && hasStrong) continue;
    const day = Math.floor(r.at / DAY_MS);
    const current = byDay.get(day);
    if (
      !current ||
      (r.kind === "file" && current.kind !== "file") ||
      ((r.kind === "file") === (current.kind === "file") && r.at >= current.at)
    ) {
      byDay.set(day, r);
    }
  }
  const sorted = [...byDay.values()].sort((a, b) => a.at - b.at);
  if (sorted.length === 0) return [];
  const toPoint = (at: number, count: number): SnapshotPoint => ({
    snapshotAt: new Date(at),
    followerCount: BigInt(Math.round(count)),
  });

  const hold = HOLD_PLATFORMS.has(platform);
  if (!hold && platform !== "twitch") {
    return sorted.reverse().map((r) => toPoint(r.at, r.count));
  }

  const anchor = sorted.at(-1)!.at;
  const first = sorted[0]!.at;
  const points: SnapshotPoint[] = [];
  for (const back of GROWTH_OFFSETS_DAYS) {
    const at = anchor - back * DAY_MS;
    if (at < first) break;
    let reading: GrowthReading | undefined;
    for (const r of sorted) {
      if (r.at <= at) reading = r;
      else break;
    }
    if (!reading) break;
    if (!hold && at - reading.at > TWITCH_HOLD_DAYS * DAY_MS) continue;
    points.push(toPoint(at, reading.count));
  }
  return points;
}
