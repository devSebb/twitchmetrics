type SnapshotLike = {
  snapshotAt: Date;
  totalViewers: number;
  totalChannels: number;
};

type GameDerivedMetrics = {
  currentViewers: number;
  currentChannels: number;
  peakViewers24h: number;
  avgViewers7d: number;
  avgLiveChannels: number;
  hoursWatched7d: bigint;
};

const HALF_HOUR_MS = 30 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * Game snapshots ran every 30 minutes until this moment and hourly from it
 * (to let the database sleep more: the 30-minute job alone kept it awake
 * ~10 h a day). The first hourly run was 2026-12-04 20:00 UTC (the last
 * half-hour one 19:30). Readings before it keep their 30 minutes.
 */
export const GAME_SNAPSHOT_HOURLY_FROM = Date.UTC(2026, 11, 4, 20);

/** How long a reading taken at `at` stands for when the next one is on time. */
function readingInterval(at: Date): number {
  return at.getTime() >= GAME_SNAPSHOT_HOURLY_FROM ? HOUR_MS : HALF_HOUR_MS;
}

/**
 * Milliseconds each (time-ordered) snapshot stands for: the gap to the next
 * snapshot, clamped to [0, the reading interval]; the last one gets the
 * interval. Snapshots that share a timestamp (legacy retry duplicates) get
 * ~0 weight, and a gap in coverage never lets one reading dominate.
 */
export function intervalWeights(
  snapshots: Pick<SnapshotLike, "snapshotAt">[],
): number[] {
  return snapshots.map((current, index) => {
    const span = readingInterval(current.snapshotAt);
    const next = snapshots[index + 1];
    return next
      ? Math.max(
          0,
          Math.min(
            span,
            next.snapshotAt.getTime() - current.snapshotAt.getTime(),
          ),
        )
      : span;
  });
}

/** Time-weighted mean (floored); 0 for no snapshots. */
function weightedFloorAverage(values: number[], weights: number[]): number {
  let weighted = 0;
  let totalWeight = 0;
  values.forEach((value, index) => {
    const weight = weights[index] ?? 0;
    weighted += value * weight;
    totalWeight += weight;
  });
  return totalWeight > 0 ? Math.floor(weighted / totalWeight) : 0;
}

function computeViewerHours(
  snapshots: SnapshotLike[],
  weights: number[],
): bigint {
  let viewerHours = 0;
  snapshots.forEach((snapshot, index) => {
    viewerHours +=
      snapshot.totalViewers * ((weights[index] ?? 0) / (60 * 60 * 1000));
  });
  return BigInt(Math.round(viewerHours));
}

/**
 * Time-weighted average and peak of one window of snapshots — the arithmetic
 * behind the header's 7d average and 24h peak, so a chart showing the same
 * window prints the same two numbers (QA: the avg line was a plain mean of the
 * points and never matched the header).
 */
export function summarizeViewerSeries(
  points: { snapshotAt: Date; totalViewers: number }[],
): { average: number; peak: number } {
  const ordered = [...points].sort(
    (left, right) => left.snapshotAt.getTime() - right.snapshotAt.getTime(),
  );
  const values = ordered.map((point) => point.totalViewers);
  return {
    average: weightedFloorAverage(values, intervalWeights(ordered)),
    peak: values.reduce((peak, value) => Math.max(peak, value), 0),
  };
}

export function deriveGameMetrics(
  snapshots: SnapshotLike[],
  now: Date = new Date(),
): GameDerivedMetrics {
  const ordered = snapshots
    .filter((snapshot) => snapshot.snapshotAt.getTime() <= now.getTime())
    .sort(
      (left, right) => left.snapshotAt.getTime() - right.snapshotAt.getTime(),
    );
  const latest = ordered[ordered.length - 1];
  if (!latest) {
    return {
      currentViewers: 0,
      currentChannels: 0,
      peakViewers24h: 0,
      avgViewers7d: 0,
      avgLiveChannels: 0,
      hoursWatched7d: 0n,
    };
  }

  const since24h = now.getTime() - DAY_MS;
  const since7d = now.getTime() - WEEK_MS;

  const last24h = ordered.filter(
    (snapshot) => snapshot.snapshotAt.getTime() > since24h,
  );
  const last7d = ordered.filter(
    (snapshot) => snapshot.snapshotAt.getTime() > since7d,
  );
  // Averages are time-weighted like viewer hours: an unweighted mean let
  // duplicate retry snapshots skew avgViewers7d above peakViewers24h.
  const weights7d = intervalWeights(last7d);

  return {
    currentViewers: latest.totalViewers,
    currentChannels: latest.totalChannels,
    peakViewers24h: last24h.reduce(
      (peak, snapshot) => Math.max(peak, snapshot.totalViewers),
      0,
    ),
    avgViewers7d: weightedFloorAverage(
      last7d.map((snapshot) => snapshot.totalViewers),
      weights7d,
    ),
    avgLiveChannels: weightedFloorAverage(
      last7d.map((snapshot) => snapshot.totalChannels),
      weights7d,
    ),
    hoursWatched7d: computeViewerHours(last7d, weights7d),
  };
}
