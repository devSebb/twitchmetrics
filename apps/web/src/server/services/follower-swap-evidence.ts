/**
 * Which of a profile's stored follower points are another channel's counts.
 *
 * Stored points (MetricSnapshot) are kept per profile and platform, not per
 * channel. When the channel a profile shows was exchanged for another one
 * (workers/sh-header-channels.ts), points stored before the exchange can sit
 * on the wrong profile. Production, 2026-12-14, IShowSpeed on Twitch: the
 * main profile's stored points read about 50 on 08-04..16 and the merged
 * copy of Kassan247 read 5,574,820 to 5,923,823 on 08-08, 10, 11 and 12,
 * while the daily file, which is kept per channel, first reads the main
 * channel at 6,050,236 (08-21) and Kassan247 at 53 (08-31). The stored
 * points are swapped: each profile's resemble the other channel's file.
 *
 * Two channels with a stored point on the same day prove nothing by
 * themselves: two real channels of one creator do that every day. So the
 * points are judged against the file. With H the header channel, X a
 * channel left out of the chart, F0 and Lx the first file reading of each,
 * and d(a, b) = |ln a - ln b|:
 *
 * 1. Both file readings exist and are positive, and at least
 *    MIN_OVERLAP_DAYS days before F0's day have a stored point of both H and
 *    X (the last positive one of the day counts), all of them before Lx's
 *    day.
 * 2. On EVERY such day, with h and x the two points:
 *      d(h, Lx) < d(h, F0)             H's point is nearer X's file,
 *      d(x, F0) < d(x, Lx)             X's point is nearer H's file,
 *      d(h, Lx) + d(x, F0) < d(h, x)   and the two resemble the swapped
 *                                      files more than each other.
 *    One day that fails any of the three, and nothing is swapped.
 * 3. Then H's stored points before F0's day that are nearer Lx than F0
 *    (d(h, Lx) < d(h, F0)) are X's counts. A point at the same distance of
 *    both, or nearer F0 (the days after the exchange and before the file),
 *    is H's own.
 *
 * Nothing is written and no point is given to X: the caller leaves the
 * points out of H's line for one reading of the chart.
 *
 * Only distances are compared, never sizes, so there is no threshold. The
 * comparisons are done on whole numbers: d(a, b) is the log of
 * max(a, b) / min(a, b), so d(a, b) < d(a, c) is a comparison of two such
 * ratios, by cross-multiplying. A tie is then exactly a tie, which rounded
 * logarithms do not guarantee.
 */

/** A stored follower point: its time (ms) and count. */
export type StoredPoint = { at: number; count: number | null };

/** A channel's first reading in the daily file: its UTC day (ms) and count. */
export type FirstFileReading = { day: number; count: number | null };

/**
 * Days with a stored point of both channels that the evidence needs. Two,
 * so that one coincidence is never enough; a choice, not a measured value.
 */
export const MIN_OVERLAP_DAYS = 2;

const DAY_MS = 24 * 60 * 60 * 1000;

const dayOf = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;

/** A count as a whole number above 0, or null: only those have a logarithm. */
function positive(count: number | null | undefined): bigint | null {
  if (count == null || !Number.isFinite(count)) return null;
  const whole = Math.round(count);
  return whole > 0 ? BigInt(whole) : null;
}

/** max / min of two counts as [numerator, denominator]: e to the d(a, b). */
function ratio(a: bigint, b: bigint): [bigint, bigint] {
  return a > b ? [a, b] : [b, a];
}

/** d(a, b) < d(a, c): `a` is nearer `b` than `c`. Not at an equal distance. */
function nearer(a: bigint, b: bigint, c: bigint): boolean {
  const [toB, perB] = ratio(a, b);
  const [toC, perC] = ratio(a, c);
  return toB * perC < toC * perB;
}

/** d(h, lx) + d(x, f0) < d(h, x), as the product of the two ratios. */
function swapFitsBetter(h: bigint, x: bigint, f0: bigint, lx: bigint) {
  const [hToLx, perLx] = ratio(h, lx);
  const [xToF0, perF0] = ratio(x, f0);
  const [hToX, perX] = ratio(h, x);
  return hToLx * xToF0 * perX < hToX * perLx * perF0;
}

/** Per day, the last point of the day with a count above 0. */
function lastPositiveByDay(points: StoredPoint[]): Map<number, bigint> {
  const byDay = new Map<number, { at: number; count: bigint }>();
  for (const point of points) {
    const count = positive(point.count);
    if (count === null) continue;
    const day = dayOf(point.at);
    const current = byDay.get(day);
    if (!current || point.at >= current.at) {
      byDay.set(day, { at: point.at, count });
    }
  }
  return new Map([...byDay].map(([day, value]) => [day, value.count]));
}

export type SwapEvidence<T extends StoredPoint> = {
  /** Steps 1 and 2 hold: the stored points of H and X are swapped. */
  swapped: boolean;
  /** Days with a positive stored point of both, before F0's day. */
  overlapDays: number;
  /** H's points that are X's counts (step 3); empty unless `swapped`. */
  discard: T[];
};

/**
 * The evidence for one left-out channel X against the header channel H.
 * `header` and `excluded` are their stored points (those from F0's day on
 * are not looked at), `headerFirstFile` is F0 and `excludedFirstFile` Lx.
 */
export function swapEvidence<T extends StoredPoint>(input: {
  header: T[];
  excluded: StoredPoint[];
  headerFirstFile: FirstFileReading | null;
  excludedFirstFile: FirstFileReading | null;
}): SwapEvidence<T> {
  const none = (overlapDays = 0): SwapEvidence<T> => ({
    swapped: false,
    overlapDays,
    discard: [],
  });
  const { headerFirstFile, excludedFirstFile } = input;
  const f0 = positive(headerFirstFile?.count);
  const lx = positive(excludedFirstFile?.count);
  if (!headerFirstFile || !excludedFirstFile || f0 === null || lx === null) {
    return none();
  }

  const beforeFile = <P extends StoredPoint>(points: P[]) =>
    points.filter((point) => point.at < headerFirstFile.day);
  const headerPoints = beforeFile(input.header);
  const h = lastPositiveByDay(headerPoints);
  const x = lastPositiveByDay(beforeFile(input.excluded));
  const days = [...h.keys()].filter((day) => x.has(day));

  if (days.length < MIN_OVERLAP_DAYS) return none(days.length);
  if (Math.max(...days) >= excludedFirstFile.day) return none(days.length);
  const everyDaySwapped = days.every((day) => {
    const hDay = h.get(day)!;
    const xDay = x.get(day)!;
    return (
      nearer(hDay, lx, f0) &&
      nearer(xDay, f0, lx) &&
      swapFitsBetter(hDay, xDay, f0, lx)
    );
  });
  if (!everyDaySwapped) return none(days.length);

  return {
    swapped: true,
    overlapDays: days.length,
    discard: headerPoints.filter((point) => {
      const count = positive(point.count);
      return count !== null && nearer(count, lx, f0);
    }),
  };
}
