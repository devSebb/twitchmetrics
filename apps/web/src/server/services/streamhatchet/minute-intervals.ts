/**
 * When a channel had a game on one UTC day, to the minute:
 * ShChannelGameDaily.minuteIntervals. Built from the profile_game file's
 * viewership samples (one per live minute) by channelDaySql
 * (profile-game-channels.ts), stored by workers/streamhatchet-profile-game.ts
 * and read by popular-games.ts to count a game once across a creator's
 * channels (a simulcast's minutes once).
 */

/** [startMinute, endMinute) pairs from 00:00 UTC, sorted, apart. */
export type MinuteIntervals = [number, number][];

/**
 * Why a row has no minute ranges. empty: no samples. malformed: samples or
 * ranges that are not whole minutes of the day as pairs. airtime-mismatch:
 * the minutes are not the row's airtime, so not the game's whole time.
 */
export type MinuteProblem = "empty" | "malformed" | "airtime-mismatch";

const DAY_MINUTES = 1440;
/** Ranges that neither overlap nor touch: at most one every other minute. */
const MAX_RANGES = DAY_MINUTES / 2;

/**
 * Stored minute ranges as the importer writes them: whole minutes of the
 * day, sorted, neither overlapping nor touching (touching ranges are one),
 * at most MAX_RANGES. Anything else is null: not to be read as exact.
 */
export function parseMinuteIntervals(value: unknown): MinuteIntervals | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (value.length > MAX_RANGES) return null;
  const intervals: MinuteIntervals = [];
  let previousEnd = -1;
  for (const pair of value) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !Number.isInteger(pair[0]) ||
      !Number.isInteger(pair[1]) ||
      pair[0] <= previousEnd ||
      pair[0] < 0 ||
      pair[1] > DAY_MINUTES ||
      pair[0] >= pair[1]
    ) {
      return null;
    }
    intervals.push([pair[0], pair[1]]);
    previousEnd = pair[1];
  }
  return intervals;
}

/**
 * The ranges when they are well formed and add up to the row's airtime;
 * otherwise null and why.
 */
export function exactMinuteIntervals(
  value: unknown,
  airtimeMinutes: number,
):
  | { intervals: MinuteIntervals; problem: null }
  | { intervals: null; problem: MinuteProblem } {
  if (value == null) return { intervals: null, problem: "empty" };
  const intervals = parseMinuteIntervals(value);
  if (!intervals) return { intervals: null, problem: "malformed" };
  const minutes = intervals.reduce((sum, [from, to]) => sum + to - from, 0);
  if (minutes !== airtimeMinutes) {
    return { intervals: null, problem: "airtime-mismatch" };
  }
  return { intervals, problem: null };
}
