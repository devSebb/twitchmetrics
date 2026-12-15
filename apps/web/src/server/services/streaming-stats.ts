import type { Platform } from "@twitchmetrics/database";
import { mergeIntervals, totalMinutes } from "@twitchmetrics/core/rollups";

/**
 * Pure aggregation math shared by the profile stats (trpc snapshot router)
 * and the /creators list batch stats. Two rules enforced here:
 *
 * 1. Windows over `@db.Date` rollup columns must start at UTC midnight —
 *    a timestamp with a time-of-day component silently excludes the earliest
 *    rollup day (stored as midnight) from every `gte` comparison.
 * 2. Never mix per-poll snapshot averages with Stream Hatchet aggregates in
 *    one mean. SH totals are watch-time-weighted (Σ minutesWatched /
 *    Σ airtimeMinutes) over complete daily coverage; per-poll AVG_VIEWERS
 *    samples carry no weight. When SH covers the period it wins; snapshot
 *    samples are the fallback, not a co-equal vote.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC-midnight start of an N-day window ending now. */
export function rollupWindowStart(days: number, now: Date = new Date()): Date {
  const start = new Date(now.getTime() - days * DAY_MS);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

export type StatsWindow = {
  /** UTC midnight of the first day. */
  start: Date;
  /** UTC midnight after the last day (exclusive). */
  end: Date;
  /** UTC midnight of the last day — the day the range label ends on. */
  lastDay: Date;
};

/**
 * The N whole UTC days ending on `lastDay`, inclusive.
 *
 * Creator stats used to run from midnight N days back to NOW: N+1 calendar
 * days, the newest one or two of them still empty because a day's Stream
 * Hatchet data only lands the next day. Totals read short of SH's and the
 * window had no stated dates (QA 2026-10, Anyme023 / Caedrel avg airtime).
 * Ending on the newest complete day makes "30d" mean 30 measured days.
 */
export function completeDayWindow(days: number, lastDay: Date): StatsWindow {
  const last = new Date(lastDay);
  last.setUTCHours(0, 0, 0, 0);
  const end = new Date(last.getTime() + DAY_MS);
  return { start: new Date(end.getTime() - days * DAY_MS), end, lastDay: last };
}

/**
 * VODs cut to the window: one starting before `end` but running past it keeps
 * only its in-window part, so the day after the window gains no airtime.
 */
export function clipVodsToWindow(
  vods: VodAirtime[],
  window: Pick<StatsWindow, "start" | "end">,
): VodAirtime[] {
  const clipped: VodAirtime[] = [];
  for (const vod of vods) {
    const begins = Math.max(vod.startedAt.getTime(), window.start.getTime());
    const ends = Math.min(
      vod.startedAt.getTime() + vod.durationSeconds * 1000,
      window.end.getTime(),
    );
    if (ends <= begins) continue;
    clipped.push({
      startedAt: new Date(begins),
      durationSeconds: Math.round((ends - begins) / 1000),
    });
  }
  return clipped;
}

export type ViewerMetrics = {
  peak: number | null;
  avg: number | null;
};

/** Peak/avg viewer readings from one MetricSnapshot's extendedMetrics JSON. */
export function viewerMetricsFromExtended(
  ext: Record<string, unknown> | null,
): ViewerMetrics {
  if (!ext) return { peak: null, avg: null };

  const peak =
    typeof ext.PEAK_VIEWERS === "number"
      ? ext.PEAK_VIEWERS
      : typeof ext.LIVE_VIEWER_COUNT === "number"
        ? ext.LIVE_VIEWER_COUNT
        : null;

  const avg =
    typeof ext.AVG_VIEWERS === "number"
      ? ext.AVG_VIEWERS
      : typeof ext.LIVE_VIEWER_COUNT === "number"
        ? ext.LIVE_VIEWER_COUNT
        : null;

  return { peak, avg };
}

export type SnapshotViewerStats = {
  peak: number | null;
  /** Platform of the snapshot that holds `peak`. */
  peakPlatform: Platform | null;
  avgSamples: number[];
  /** Platforms with at least one peak reading. */
  platforms: Platform[];
  /** Platforms that contributed a positive avg sample. */
  avgPlatforms: Platform[];
};

/** Fold a period's MetricSnapshot rows into peak + avg samples. */
export function extractSnapshotViewerStats(
  snapshots: { platform: Platform; extendedMetrics: unknown }[],
): SnapshotViewerStats {
  let peak: number | null = null;
  let peakPlatform: Platform | null = null;
  const avgSamples: number[] = [];
  const platforms = new Set<Platform>();
  const avgPlatforms = new Set<Platform>();

  for (const snapshot of snapshots) {
    const metrics = viewerMetricsFromExtended(
      snapshot.extendedMetrics as Record<string, unknown> | null,
    );
    if (metrics.peak !== null) {
      if (peak === null || metrics.peak > peak) {
        peak = metrics.peak;
        peakPlatform = snapshot.platform;
      }
      platforms.add(snapshot.platform);
    }
    if (metrics.avg !== null && metrics.avg > 0) {
      avgSamples.push(metrics.avg);
      avgPlatforms.add(snapshot.platform);
    }
  }

  return {
    peak,
    peakPlatform,
    avgSamples,
    platforms: [...platforms],
    avgPlatforms: [...avgPlatforms],
  };
}

export type ShRollupTotals = {
  airtimeSeconds: number;
  /**
   * The part of `airtimeSeconds` that Stream Hatchet covered, i.e. the time
   * `minutesWatched` was measured over. Twitch VOD time filled in for days SH
   * missed carries no viewers, so dividing by the full airtime would deflate
   * the average (QA 2026-11: Rubius 30D 20.7K shown vs 21.7K in BI).
   */
  watchedAirtimeSeconds: number;
  minutesWatched: number;
  streamCount: number;
  peak: number | null;
  /** Platform of the rollup row that holds `peak` (null when unknown). */
  peakPlatform: Platform | null;
  /** Platforms with airtime in the period. */
  airtimePlatforms: Platform[];
  /** Platforms with watch time in the period (they feed the SH average). */
  watchPlatforms: Platform[];
};

/**
 * Sum a period's ChannelDailyRollup rows into combined SH totals. Rows carry
 * `internalPlatform` (the SH code already mapped) when the caller needs the
 * per-metric platform lists; without it those lists stay empty.
 */
export function aggregateShRollups(
  rollups: {
    airtimeMinutes: number;
    minutesWatched: bigint;
    sessionCount: number;
    peakViewers: number | null;
    internalPlatform?: Platform | null;
  }[],
): ShRollupTotals {
  let airtimeSeconds = 0;
  let minutesWatched = 0;
  let streamCount = 0;
  let peak: number | null = null;
  let peakPlatform: Platform | null = null;
  const airtimePlatforms = new Set<Platform>();
  const watchPlatforms = new Set<Platform>();

  for (const row of rollups) {
    airtimeSeconds += row.airtimeMinutes * 60;
    minutesWatched += Number(row.minutesWatched);
    streamCount += row.sessionCount;
    if (row.peakViewers !== null && (peak === null || row.peakViewers > peak)) {
      peak = row.peakViewers;
      peakPlatform = row.internalPlatform ?? null;
    }
    if (row.internalPlatform) {
      if (row.airtimeMinutes > 0) airtimePlatforms.add(row.internalPlatform);
      if (row.minutesWatched > 0n) watchPlatforms.add(row.internalPlatform);
    }
  }

  return {
    airtimeSeconds,
    watchedAirtimeSeconds: airtimeSeconds,
    minutesWatched,
    streamCount,
    peak,
    peakPlatform,
    airtimePlatforms: [...airtimePlatforms],
    watchPlatforms: [...watchPlatforms],
  };
}

/** One CreatorDailyRollup row, as both read paths select it. */
export type CreatorRollupDay = {
  date: Date;
  uniqueAirtimeMinutes: number;
  minutesWatched: bigint;
  streamBlocks: number;
  platforms: Platform[];
  /** Merged [startMinute, endMinute] pairs from 00:00Z; Json, so unknown. */
  intervals: unknown;
  peakViewers: number | null;
  peakPlatform: Platform | null;
};

/** A Twitch VOD, as the Videos API returns it. */
export type VodAirtime = { startedAt: Date; durationSeconds: number };

const MINUTE_MS = 60_000;

/** One stream as Stream Hatchet's session feed records it. */
export type SessionSpan = {
  streamBeginsAt: Date;
  streamEndsAt: Date;
  /**
   * Stream Hatchet platform code ("twitch", "kick", "yt"). Decides how a
   * long stream is cut into BI's sessions (biSessions) and how a cut
   * session is measured (sessionDurationMs); a span without one is treated
   * the YouTube way.
   */
  platform?: string;
  /**
   * The channel. BI counts sessions and averages them per channel; spans
   * without one are taken as one channel per platform.
   */
  platformUserId?: string | null;
  /**
   * Video id of the stored stream. Not read by the session math: sessions
   * are told apart by channel, begin and end.
   */
  platformVideoId?: string | null;
  /**
   * The feed's own airtime for the stored stream: the duration of a stream
   * that is one session, when positive (sessionDurationMs).
   */
  airtimeMinutes?: number | null;
};

export type SessionAverage = {
  /** BI's "Total Sessions": the sessions that touch the window. */
  sessions: number;
  /** BI's "Average Session Airtime", in seconds. */
  meanSeconds: number | null;
};

/** Stream Hatchet reports a stream that is still live over its last 3 days. */
const BI_SESSION_WINDOW_DAYS = 3;
/**
 * Above this a stored YouTube stream is several of BI's sessions. Over 72 h
 * on purpose: one export's sighting is at most 72 h (4,319 min).
 */
const BI_LONG_SESSION_MS = BI_SESSION_WINDOW_DAYS * DAY_MS + 60 * 60 * 1000;
/**
 * A Twitch or Kick export closes a stream at 00:01, three days after the
 * UTC midnight it began on, and the next export carries on from 00:02.
 */
const BI_TWITCH_CUT_SLACK_MS = 60 * 1000;

/** UTC midnight at or before `ms`. */
function utcDayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/**
 * One stored stream as the sessions Stream Hatchet BI lists for it, as
 * [begin, end] in ms.
 *
 * Every daily export shows a stream that is still live over the last three
 * days, and BI lists each of those sightings as its own session: a
 * YouTube 24/7 stream is a new 72 h session every day, each overlapping the
 * one before (BI Sessions tab, TheBurntPeanut 24/7, 2026-11-21: Nov 11-13,
 * Nov 12-14, ...). The import merges the sightings into one row
 * (rollups/facts.ts), which is right for airtime and wrong for this tile:
 * his merged stream of 5,010 h made the average 70 h against BI's 27 h 50 m.
 * So a stream longer than the window is taken apart again, one session per
 * export, from two days before the export's day to its end. The first
 * export is the third day of the stream, already a full 72 h: the 9 YouTube
 * streams over 72 h that began after 1 Nov 2026 all start at 00:00 and
 * first appear in the file two days later (HotSpanish Vlogs from 10 Nov,
 * first file 12 Nov: BI 24 sessions in 6 Nov - 5 Dec, one per day of its
 * first two would have made 26).
 *
 * Twitch and Kick don't slide: an export closes a stream at 00:01 on the
 * third UTC midnight after the day it began, and the next one carries on
 * from 00:02 under the same video id, which the import merges back. The
 * raw files of 1 Nov - 5 Dec 2026 show it on every marathon: Kai Cenat's
 * 18 Nov 13:02 stream is 13:02 -> 21 Nov 00:01 (3,537 min) and 00:02 ->
 * 08:57 (533 min), two of BI's 32 sessions although only 68 h long; Trymacs's
 * 109 h stream of 18-22 Nov is 10:34 -> 21 Nov 00:01 and 00:02 -> 22 Nov
 * 23:49. The earlier rule (72 h blocks from the start, only past 73 h) kept
 * Kai Cenat's stream whole, 31 sessions.
 */
export function biSessions(span: SessionSpan): [number, number][] {
  const begin = span.streamBeginsAt.getTime();
  const end = span.streamEndsAt.getTime();
  if (span.platform === "twitch" || span.platform === "kick") {
    const sessions: [number, number][] = [];
    let start = begin;
    for (;;) {
      const cut =
        utcDayStart(start) +
        BI_SESSION_WINDOW_DAYS * DAY_MS +
        BI_TWITCH_CUT_SLACK_MS;
      // A 24/7 block of 00:00 -> 00:01 three days later is one session.
      if (end <= cut + BI_TWITCH_CUT_SLACK_MS) {
        sessions.push([start, end]);
        return sessions;
      }
      sessions.push([start, cut]);
      start = cut + BI_TWITCH_CUT_SLACK_MS;
    }
  }
  if (end - begin <= BI_LONG_SESSION_MS) return [[begin, end]];
  const sessions: [number, number][] = [];
  // The stream's last instant belongs to the day it ended on.
  const lastDayStart = Math.floor((end - 1) / DAY_MS) * DAY_MS;
  for (
    let dayStart = utcDayStart(begin) + (BI_SESSION_WINDOW_DAYS - 1) * DAY_MS;
    dayStart <= lastDayStart;
    dayStart += DAY_MS
  ) {
    sessions.push([
      Math.max(begin, dayStart - (BI_SESSION_WINDOW_DAYS - 1) * DAY_MS),
      Math.min(end, dayStart + DAY_MS),
    ]);
  }
  return sessions;
}

function isYouTubeCode(platform: string | undefined): boolean {
  return platform !== "twitch" && platform !== "kick";
}

/**
 * The duration BI measures for one session biSessions made of `span`, in
 * ms, or null when there is no valid measurement (a negative one). The one
 * decision the Avg Airtime tile and the Recent Streams list share.
 * - `whole` (the stream is one session), by the feed's airtime: positive,
 *   that airtime; absent, the elapsed time; zero, 0 (not the elapsed time).
 * - Cut, Twitch: elapsed minus 2 min, never below 1 min: a tail of 1 to
 *   3 min measures 1 min, one shorter keeps its elapsed time.
 * - Cut, Kick: elapsed.
 * - Cut, YouTube or no platform: elapsed minus 1 min on a part that ends at
 *   a midnight cut, before the stream's end (the sighting runs to 23:59);
 *   elapsed on the part that ends with the stream. A part no longer than
 *   the minute keeps its elapsed time.
 */
export function sessionDurationMs(
  span: SessionSpan,
  [begin, end]: [number, number],
  whole: boolean,
): number | null {
  const elapsed = end - begin;
  let ms: number;
  if (whole) {
    ms =
      span.airtimeMinutes == null ? elapsed : span.airtimeMinutes * MINUTE_MS;
  } else if (span.platform === "twitch") {
    ms = elapsed - Math.min(2 * MINUTE_MS, Math.max(0, elapsed - MINUTE_MS));
  } else {
    const deducted =
      isYouTubeCode(span.platform) && end < span.streamEndsAt.getTime()
        ? MINUTE_MS
        : 0;
    ms = elapsed > deducted ? elapsed - deducted : elapsed;
  }
  return ms >= 0 ? ms : null;
}

/**
 * Stream Hatchet BI's "Total Sessions" and "Average Session Airtime" for a
 * window, from the stored streams.
 *
 * Sessions, per channel (platform and channel id, yt and ytg being one
 * YouTube channel): every session biSessions makes of a stream that touches
 * the window, whole even where it crosses the window's edge; sessions with
 * the same begin and end count once, so a channel's 24/7 streams running
 * side by side are one session a day.
 *
 * Average, per channel: the mean of its distinct measured durations
 * (sessionDurationMs), a duration counting once however many sessions have
 * it. A 24/7 stream beside two short ones averages (4,319 + 226 + 373) / 3
 * min. The sessions and the durations are separate sets: one session
 * measured 59 and 60 min is one session of mean 59.5 min. A session with
 * no valid measurement counts, but not in the mean. A point sighting
 * (begin = end) is a session of its airtime when that is positive and it
 * begins in the window.
 *
 * The creator's figure is the channels' means weighted by their session
 * counts; nothing is deduplicated across channels.
 *
 * Returns null when no session touches the window. With sessions but no
 * valid measurements, only the mean is null.
 */
export function averageSessionAirtime(
  spans: SessionSpan[],
  window: Pick<StatsWindow, "start" | "end">,
): SessionAverage | null {
  const startMs = window.start.getTime();
  const endMs = window.end.getTime();
  /** Per channel: its sessions (begin|end) and its measured ms, apart. */
  const channels = new Map<
    string,
    { sessions: Set<string>; durations: Set<number> }
  >();
  for (const span of spans) {
    const all = biSessions(span);
    const whole = all.length === 1;
    const parts = all.filter((part) => {
      const [begin, end] = part;
      if (end > begin) return end > startMs && begin < endMs;
      return (
        end === begin &&
        begin >= startMs &&
        begin < endMs &&
        (sessionDurationMs(span, part, whole) ?? 0) > 0
      );
    });
    if (parts.length === 0) continue;
    const platform = span.platform === "ytg" ? "yt" : (span.platform ?? "");
    const key = `${platform}|${span.platformUserId ?? ""}`;
    let channel = channels.get(key);
    if (!channel) {
      channel = { sessions: new Set(), durations: new Set() };
      channels.set(key, channel);
    }
    for (const part of parts) {
      channel.sessions.add(`${part[0]}|${part[1]}`);
      const ms = sessionDurationMs(span, part, whole);
      if (ms !== null) channel.durations.add(ms);
    }
  }
  let sessions = 0;
  let weightedSessions = 0;
  let weightedMs = 0;
  // In key and value order: the float sums must not depend on the order of
  // the spans.
  for (const key of [...channels.keys()].sort()) {
    const channel = channels.get(key)!;
    sessions += channel.sessions.size;
    if (channel.durations.size === 0) continue;
    const meanMs =
      [...channel.durations]
        .sort((a, b) => a - b)
        .reduce((sum, d) => sum + d, 0) / channel.durations.size;
    weightedSessions += channel.sessions.size;
    weightedMs += channel.sessions.size * meanMs;
  }
  if (sessions === 0) return null;
  if (weightedSessions === 0) return { sessions, meanSeconds: null };
  return {
    sessions,
    meanSeconds: Math.round(weightedMs / weightedSessions / 1000),
  };
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseIntervals(value: unknown): [number, number][] | null {
  if (!Array.isArray(value)) return null;
  const parsed: [number, number][] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [start, end] = entry;
    if (typeof start !== "number" || typeof end !== "number") continue;
    parsed.push([start, end]);
  }
  return parsed;
}

/**
 * Split VODs into per-UTC-day minute intervals. A stream crossing midnight
 * yields one interval per day it touches, in the same shape (minutes from
 * 00:00Z) that `CreatorDailyRollup.intervals` stores, so the two can merge.
 */
export function vodIntervalsByDay(
  vods: VodAirtime[],
): Map<string, [number, number][]> {
  const byDay = new Map<string, [number, number][]>();
  for (const vod of vods) {
    if (vod.durationSeconds <= 0) continue;
    const startMs = vod.startedAt.getTime();
    const endMs = startMs + vod.durationSeconds * 1000;

    let cursor = new Date(vod.startedAt);
    cursor.setUTCHours(0, 0, 0, 0);
    while (cursor.getTime() < endMs) {
      const dayStartMs = cursor.getTime();
      const start = Math.max(startMs, dayStartMs);
      const end = Math.min(endMs, dayStartMs + DAY_MS);
      if (end > start) {
        const key = dayKey(cursor);
        const list = byDay.get(key) ?? [];
        list.push([
          (start - dayStartMs) / MINUTE_MS,
          (end - dayStartMs) / MINUTE_MS,
        ]);
        byDay.set(key, list);
      }
      cursor = new Date(dayStartMs + DAY_MS);
    }
  }
  return byDay;
}

/**
 * Fold CreatorDailyRollup rows into the same shape `combineViewerStats` takes,
 * so the viewer math is identical whichever table fed it.
 *
 * Airtime is the creator's MERGED wall-clock time: a simulcast counts once, so
 * `Σ minutesWatched / airtime` is the combined concurrent average rather than
 * a halved one (the QA sheet's "should be unique airtime" and "doing the
 * average instead of both platforms combined").
 *
 * Twitch VOD time is UNIONED, never added. SH's Twitch feed misses ~8 % of
 * live channels, so VODs still have to fill those gaps — but on a day SH
 * already covers Twitch, adding VOD duration would double-count the very
 * stream the rollup describes. Days SH covers for Twitch are therefore left
 * alone, and on other days the VOD intervals merge with the stored ones, so
 * time that overlaps a YouTube or Kick block is not counted twice either.
 */
export function aggregateCreatorRollups(
  rows: CreatorRollupDay[],
  vods: VodAirtime[] = [],
): ShRollupTotals & { streamBlocks: number; vodMinutesAdded: number } {
  const vodsByDay = vodIntervalsByDay(vods);

  let airtimeMinutes = 0;
  let watchedAirtimeMinutes = 0;
  let minutesWatched = 0;
  let streamBlocks = 0;
  let vodMinutesAdded = 0;
  let peak: number | null = null;
  let peakPlatform: Platform | null = null;
  const airtimePlatforms = new Set<Platform>();
  const watchPlatforms = new Set<Platform>();

  for (const row of rows) {
    const key = dayKey(row.date);
    const dayVods = vodsByDay.get(key);
    vodsByDay.delete(key);

    const stored = parseIntervals(row.intervals);
    const coversTwitch = row.platforms.includes("twitch");
    // Rows written before `intervals` existed, or by a path that left it null,
    // can't be merged against — keep their own figure and skip the union.
    const canMerge = stored !== null && stored.length > 0;

    if (dayVods && !coversTwitch && canMerge) {
      const merged = mergeIntervals([...stored, ...dayVods]);
      const mergedMinutes = Math.round(totalMinutes(merged));
      vodMinutesAdded += Math.max(0, mergedMinutes - row.uniqueAirtimeMinutes);
      airtimeMinutes += mergedMinutes;
      streamBlocks += merged.length;
      airtimePlatforms.add("twitch");
    } else {
      airtimeMinutes += row.uniqueAirtimeMinutes;
      streamBlocks += row.streamBlocks;
    }

    // Only the stored SH time carries viewers; VOD minutes merged above do not.
    watchedAirtimeMinutes += row.uniqueAirtimeMinutes;
    minutesWatched += Number(row.minutesWatched);
    if (row.peakViewers !== null && (peak === null || row.peakViewers > peak)) {
      peak = row.peakViewers;
      peakPlatform = row.peakPlatform;
    }
    for (const platform of row.platforms) {
      if (row.uniqueAirtimeMinutes > 0) airtimePlatforms.add(platform);
      if (row.minutesWatched > 0n) watchPlatforms.add(platform);
    }
  }

  // Days with VODs but no rollup row at all: SH never saw the creator that
  // day, so the VOD time is all we have.
  for (const dayVods of vodsByDay.values()) {
    const merged = mergeIntervals(dayVods);
    const mergedMinutes = Math.round(totalMinutes(merged));
    if (mergedMinutes <= 0) continue;
    airtimeMinutes += mergedMinutes;
    vodMinutesAdded += mergedMinutes;
    streamBlocks += merged.length;
    airtimePlatforms.add("twitch");
  }

  return {
    airtimeSeconds: airtimeMinutes * 60,
    watchedAirtimeSeconds: watchedAirtimeMinutes * 60,
    minutesWatched,
    streamCount: streamBlocks,
    streamBlocks,
    vodMinutesAdded,
    peak,
    peakPlatform,
    airtimePlatforms: [...airtimePlatforms],
    watchPlatforms: [...watchPlatforms],
  };
}

/**
 * Combine snapshot-derived and SH-derived viewer stats into the displayed
 * peak/avg pair. Both come from Stream Hatchet whenever it has them, and from
 * our own snapshots only for creators it doesn't cover: the two sources are
 * never mixed (QA 2026-11, Stream Hatchet: every number SH has should be
 * SH's). Before this, a snapshot peak above SH's replaced it, so the tile
 * could show a figure SH's own pages never would. `peakPlatform` names where
 * the peak came from; `viewerPlatforms` lists the platforms behind the
 * average.
 */
export function combineViewerStats(
  snapshot: {
    peak: number | null;
    avgSamples: number[];
    peakPlatform?: Platform | null;
    avgPlatforms?: Platform[];
  },
  sh: ShRollupTotals | null,
): {
  peakViewers: number | null;
  avgViewers: number | null;
  peakPlatform: Platform | null;
  viewerPlatforms: Platform[];
} {
  const shPeak = sh?.peak ?? null;
  const snapshotWins = snapshot.peak !== null && shPeak === null;
  const peakViewers = snapshotWins ? snapshot.peak : shPeak;
  const peakPlatform =
    peakViewers === null
      ? null
      : snapshotWins
        ? (snapshot.peakPlatform ?? null)
        : (sh?.peakPlatform ?? null);

  let avgViewers: number | null = null;
  let viewerPlatforms: Platform[] = [];
  // Watched minutes over the airtime they were measured on, so VOD-filled
  // time (no viewer data) cannot dilute the average.
  if (sh && sh.watchedAirtimeSeconds > 0) {
    avgViewers = Math.round(
      sh.minutesWatched / (sh.watchedAirtimeSeconds / 60),
    );
    viewerPlatforms = sh.watchPlatforms;
  } else if (snapshot.avgSamples.length > 0) {
    avgViewers = Math.round(
      snapshot.avgSamples.reduce((a, b) => a + b, 0) /
        snapshot.avgSamples.length,
    );
    viewerPlatforms = snapshot.avgPlatforms ?? [];
  }

  return {
    peakViewers,
    avgViewers,
    peakPlatform,
    viewerPlatforms,
  };
}

// ============================================================
// FOLLOWER GAIN
// ============================================================

/**
 * Longest gap allowed between a follower reading and the window edge it
 * stands for. Shared with the data pipeline's follower-verification rule
 * (PLAN-infra R4): weekly re-checks plus late GitHub starts fit inside it.
 */
export const FOLLOWER_VERIFY_TOLERANCE_DAYS = 10;

/** Share of the window a reading may sit away from its edge (7D → 1.75 days). */
const FOLLOWER_EDGE_SHARE = 0.25;

/** Shortest tracked span a "since <date>" partial gain may cover. */
export const FOLLOWER_PARTIAL_MIN_DAYS = 30;

export type FollowerReading = {
  platform: Platform;
  snapshotAt: Date;
  followerCount: bigint | null;
};

export type FollowerGain = {
  /** Summed over measurable platforms; null when none is measurable. */
  gain: number | null;
  /** The platforms the gain covers. */
  platforms: Platform[];
  /**
   * Set when the gain covers only part of the window: tracking started
   * after the window did. The earliest reading the gain starts from; other
   * platforms in the sum may start later.
   */
  since: Date | null;
};

/**
 * Follower change over a window, only where both ends are actually measured.
 *
 * Per platform: the start is the latest reading at or before the window
 * start, the end the latest reading before the window end. Each must sit
 * within min(10 days, 25 % of the window) of its edge, and the end must fall
 * inside the window. Anything looser invents a number: Stream Hatchet writes
 * a snapshot only when the count changes, so a months-old baseline against a
 * fresh change would credit months of growth to one window, and "no reading"
 * is not "no change". Null-count readings (Kick polls) are skipped.
 *
 * With `partial` (6M / 1Y, where most tracking is younger than the window):
 * when no platform covers the whole window, each platform's gain may instead
 * run from its own first reading, at least 30 days before its last; `since`
 * is the earliest of those starts, and the tile says so.
 */
export function computeFollowerGain(
  readings: FollowerReading[],
  window: Pick<StatsWindow, "start" | "end">,
  options: { partial?: boolean } = {},
): FollowerGain {
  const windowMs = window.end.getTime() - window.start.getTime();
  const toleranceMs = Math.min(
    FOLLOWER_VERIFY_TOLERANCE_DAYS * DAY_MS,
    windowMs * FOLLOWER_EDGE_SHARE,
  );
  const startMs = window.start.getTime();
  const endMs = window.end.getTime();

  const byPlatform = new Map<
    Platform,
    { start?: FollowerReading; end?: FollowerReading }
  >();
  for (const reading of readings) {
    if (reading.followerCount === null) continue;
    const at = reading.snapshotAt.getTime();
    const edges = byPlatform.get(reading.platform) ?? {};
    if (
      at <= startMs &&
      (!edges.start || at > edges.start.snapshotAt.getTime())
    ) {
      edges.start = reading;
    }
    if (
      at >= startMs &&
      at < endMs &&
      (!edges.end || at > edges.end.snapshotAt.getTime())
    ) {
      edges.end = reading;
    }
    byPlatform.set(reading.platform, edges);
  }

  let gain = 0;
  const platforms: Platform[] = [];
  for (const [platform, { start, end }] of byPlatform) {
    if (!start || !end) continue;
    if (startMs - start.snapshotAt.getTime() > toleranceMs) continue;
    if (endMs - end.snapshotAt.getTime() > toleranceMs) continue;
    gain += Number(end.followerCount! - start.followerCount!);
    platforms.push(platform);
  }
  if (platforms.length > 0 || !options.partial) {
    return { gain: platforms.length > 0 ? gain : null, platforms, since: null };
  }
  return partialFollowerGain(readings, window, toleranceMs);
}

/**
 * The partial gain: every platform whose end is measured counts from its own
 * first reading in the window, and `since` is the earliest of those starts.
 * A first reading is a real measurement on its day, so the gain from it is
 * exact however long ago it was.
 *
 * Platforms used to share one start, the latest of their first readings, so
 * that every platform covered the same days. Social accounts only got
 * readings from 2026-10-01, which cut months of Twitch history off the sum:
 * Caedrel's 6M (117K) came out below his own 3M (133K), Rubius's 1Y (39.7K)
 * below his 6M (245.9K) (QA 2026-11).
 *
 * A platform tracked for less than the minimum span is left out: a channel
 * attached days ago says nothing about a 6M or 1Y period.
 */
function partialFollowerGain(
  readings: FollowerReading[],
  window: Pick<StatsWindow, "start" | "end">,
  toleranceMs: number,
): FollowerGain {
  const startMs = window.start.getTime();
  const endMs = window.end.getTime();
  const series = new Map<Platform, FollowerReading[]>();
  for (const r of readings) {
    const at = r.snapshotAt.getTime();
    if (r.followerCount === null || at < startMs || at >= endMs) continue;
    const list = series.get(r.platform) ?? [];
    list.push(r);
    series.set(r.platform, list);
  }

  let gain = 0;
  let sinceMs = Infinity;
  const platforms: Platform[] = [];
  for (const [platform, list] of series) {
    list.sort((a, b) => a.snapshotAt.getTime() - b.snapshotAt.getTime());
    const start = list[0]!;
    const end = list[list.length - 1]!;
    if (endMs - end.snapshotAt.getTime() > toleranceMs) continue;
    if (
      end.snapshotAt.getTime() - start.snapshotAt.getTime() <
      FOLLOWER_PARTIAL_MIN_DAYS * DAY_MS
    ) {
      continue;
    }
    gain += Number(end.followerCount! - start.followerCount!);
    platforms.push(platform);
    sinceMs = Math.min(sinceMs, start.snapshotAt.getTime());
  }
  if (platforms.length === 0) return { gain: null, platforms: [], since: null };
  return { gain, platforms, since: new Date(sinceMs) };
}

/** The newest days of a 6M / 1Y period come from Stream Hatchet's 90-day totals. */
export const RECENT_LIVE_DAYS = 90;

/** `window` without its newest `recentDays` days. */
export function daysBeforeRecent(
  window: StatsWindow,
  recentDays: number,
): StatsWindow {
  const end = new Date(window.end.getTime() - recentDays * DAY_MS);
  return {
    start: window.start,
    end,
    lastDay: new Date(end.getTime() - DAY_MS),
  };
}

export type PeriodTotals = {
  airTimeSeconds: number | null;
  peakViewers: number | null;
  avgViewers: number | null;
  platforms: Platform[];
  airtimePlatforms: Platform[];
  viewerPlatforms: Platform[];
  peakPlatforms: Platform[];
};

/**
 * A 6M / 1Y period's totals: Stream Hatchet's own totals for the newest 90
 * days (`recent`) plus ours for the days before them (`older`, with the
 * rollup sums behind its average in `olderSh`). Airtime adds up, the peak is
 * the higher of the two, and the average is all watch time over all the
 * airtime it was measured on. So the period never shows less airtime or a
 * lower peak than the 3M tile, which prints `recent` as it is.
 */
export function withRecentLiveTotals(
  older: PeriodTotals,
  olderSh: Pick<
    ShRollupTotals,
    "minutesWatched" | "watchedAirtimeSeconds"
  > | null,
  recent: {
    airtimeMinutes: number;
    hoursWatched: number;
    avgViewers: number;
    peakViewers: number;
    platforms: Platform[];
  },
): PeriodTotals & { peakCombined: boolean } {
  const recentPeakWins = recent.peakViewers >= (older.peakViewers ?? 0);
  const watchedMinutes =
    recent.airtimeMinutes + (olderSh?.watchedAirtimeSeconds ?? 0) / 60;
  const minutesWatched =
    recent.hoursWatched * 60 + (olderSh?.minutesWatched ?? 0);
  const union = (a: Platform[], b: Platform[]) => [...new Set([...a, ...b])];
  return {
    airTimeSeconds: (older.airTimeSeconds ?? 0) + recent.airtimeMinutes * 60,
    peakViewers: recentPeakWins ? recent.peakViewers : older.peakViewers,
    avgViewers:
      watchedMinutes > 0
        ? Math.round(minutesWatched / watchedMinutes)
        : Math.round(recent.avgViewers),
    platforms: union(older.platforms, recent.platforms),
    airtimePlatforms: union(older.airtimePlatforms, recent.platforms),
    viewerPlatforms: union(older.viewerPlatforms, recent.platforms),
    peakPlatforms: recentPeakWins ? recent.platforms : older.peakPlatforms,
    // Stream Hatchet's peak is every platform at the same moment; ours is the
    // best single platform.
    peakCombined: recentPeakWins,
  };
}
