import type { Prisma } from "@twitchmetrics/database";
import { storedText } from "./minute-interval-backfill";
import {
  exactMinuteIntervals,
  type MinuteIntervals,
  type MinuteProblem,
} from "./minute-intervals";
import type { ShPlatform } from "./profile-game-channels";

/**
 * The rows workers/streamhatchet-profile-game.ts stores from a day's cg.json
 * and cd.json (profile-game-channels.ts): one builder per table, used by the
 * full import and by --missing-rows-only alike, so a row added later is the
 * row the full import would have written.
 */

const text = storedText;
/** A file's epoch seconds as a Date (null stays null). */
export const epoch = (seconds: number | null): Date | null =>
  seconds == null ? null : new Date(Number(seconds) * 1000);

/** A line of cg.json: one channel's game on the day (channelDaySql). */
export type ChannelGameLine = {
  user_id: string;
  creator_profile_id: string;
  display_name: string | null;
  game: string;
  game_id: string | null;
  airtime: number;
  mw: number;
  peak: number | null;
  minute_state: string;
  minute_intervals: unknown;
};

/** A line of cd.json: one channel's day (channelDaySql). */
export type ChannelDayLine = {
  user_id: string;
  creator_profile_id: string;
  display_name: string | null;
  username: string | null;
  logo: string | null;
  followers: number | null;
  start_followers: number | null;
  primary_game: string | null;
  games: string[] | null;
  languages: string[] | null;
  airtime: number;
  mw: number;
  peak: number | null;
  peak_ts: number | null;
  intervals: number[][];
};

/** The day's channel-game rows by how their minute ranges came out. */
export type MinuteIntervalCounts = Record<"stored" | MinuteProblem, number>;

export function newMinuteIntervalCounts(): MinuteIntervalCounts {
  return { stored: 0, empty: 0, malformed: 0, "airtime-mismatch": 0 };
}

/** The row's minute ranges, or null (counted by reason) when not exact. */
export function channelGameMinuteIntervals(
  r: ChannelGameLine,
  counts: MinuteIntervalCounts,
): MinuteIntervals | null {
  if (r.minute_state !== "ok") {
    counts[
      r.minute_state === "empty" || r.minute_state === "airtime-mismatch"
        ? r.minute_state
        : "malformed"
    ]++;
    return null;
  }
  // Checked again as the site reads them.
  const result = exactMinuteIntervals(r.minute_intervals, Number(r.airtime));
  counts[result.problem ?? "stored"]++;
  return result.intervals;
}

/** The ShChannelGameDaily row of a cg.json line. */
export function channelGameRow(
  platform: ShPlatform,
  day: Date,
  r: ChannelGameLine,
  minuteIntervals: MinuteIntervalCounts,
): Prisma.ShChannelGameDailyCreateManyInput {
  const intervals = channelGameMinuteIntervals(r, minuteIntervals);
  return {
    platform,
    date: day,
    creatorProfileId: r.creator_profile_id,
    platformUserId: r.user_id,
    displayName: text(r.display_name, 200),
    gameName: text(r.game, 300) ?? "",
    shGameId: r.game_id,
    airtimeMinutes: Number(r.airtime),
    minutesWatched: BigInt(r.mw),
    averageViewers: r.airtime > 0 ? Number(r.mw) / Number(r.airtime) : null,
    peakViewers: r.peak == null ? null : Number(r.peak),
    // Left null (not written) when the samples are not exact.
    ...(intervals ? { minuteIntervals: intervals } : {}),
  };
}

/** The ShChannelDaily row of a cd.json line. */
export function channelDayRow(
  platform: ShPlatform,
  day: Date,
  r: ChannelDayLine,
): Prisma.ShChannelDailyCreateManyInput {
  return {
    platform,
    date: day,
    creatorProfileId: r.creator_profile_id,
    platformUserId: r.user_id,
    username: text(r.username, 200),
    displayName: text(r.display_name, 200),
    logoUrl: text(r.logo, 1000),
    airtimeMinutes: Number(r.airtime),
    minutesWatched: BigInt(r.mw),
    averageViewers: r.airtime > 0 ? Number(r.mw) / Number(r.airtime) : null,
    peakViewers: r.peak == null ? null : Number(r.peak),
    peakViewersAt: epoch(r.peak_ts),
    followers: r.followers == null ? null : BigInt(r.followers),
    // BI's New Followers for the day is followers - startFollowers (Twitch).
    startFollowers:
      r.start_followers == null ? null : BigInt(r.start_followers),
    primaryGameName: text(r.primary_game, 300),
    gameNames: (r.games ?? [])
      .map((g) => text(g, 300))
      .filter((g): g is string => g !== null),
    languages: (r.languages ?? []).filter(Boolean),
    intervals: r.intervals,
  };
}
