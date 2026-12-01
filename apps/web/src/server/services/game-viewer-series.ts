import type { PrismaClient } from "@twitchmetrics/database";

/**
 * A game's viewers and live channels per platform, one value per 30-minute
 * slot. The game page's header and both of its charts read this one series,
 * so they always agree (QA 2026-11: the header's Twitch average came from
 * Stream Hatchet's daily files, the chart's from Twitch's API, 66.1K against
 * 75.7K on the same page; the charts showed Twitch only).
 *
 * Per platform and slot the value is, in this order:
 *
 * 1. Stream Hatchet's live reading. One call covers Twitch, Kick and YouTube
 *    at the same moment and counts every channel. Its viewers are within a
 *    few percent of the platforms' own APIs (measured over 5,641 slots).
 * 2. The platform's own API reading (Twitch every 30 minutes, Kick hourly).
 *    Their channel counts stop at the top 5,000 streams (Twitch) and the top
 *    100 channels per category (Kick), so a count at that limit is left out
 *    rather than shown low.
 * 3. The reading before, for up to an hour: Kick's hourly reading covers its
 *    hour, and one missed run doesn't dent the total.
 * 4. Zero, when Stream Hatchet's call for the slot kept every game and
 *    didn't list this one: nobody was streaming it there. The charts draw
 *    the zero; the average viewers figure leaves the time not live out, as
 *    Stream Hatchet BI does (summarizeGameSeries).
 *
 * A day our readings mostly failed (the scheduler outage of 2026-11-17 to
 * 19) has its missing viewer slots set to Stream Hatchet's average for that
 * day and marked `estimated`: see fillOutageDays.
 *
 * YouTube has no reading of its own, so it starts with Stream Hatchet's:
 * 2026-11-04 for the biggest games, and for every game the day all are kept.
 * Until then a call kept the 100 biggest games only, so a smaller game was
 * listed just at its spikes, and averaging those alone reads far too high
 * (Stardew Valley's YouTube: a 3.2K "average" from a few spikes, against 659
 * on Twitch). A game listed in under half of those calls starts with the
 * calls that kept every game.
 */

export const SERIES_PLATFORMS = ["twitch", "kick", "youtube"] as const;
export type SeriesPlatform = (typeof SERIES_PLATFORMS)[number];

export const SLOT_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const LIVE_SOURCE = "streamhatchet_live";
const LIVE_GAMES_JOB = "streamhatchet-live-games-snapshot";

/**
 * Channel counts at or above these came from a capped list. Twitch's reading
 * pages through 5,000 streams and loses a few to duplicates (highest seen:
 * 4,962); Kick's returns 100 channels per category.
 */
const API_CHANNEL_CEILING: Record<SeriesPlatform, number> = {
  twitch: 4_500,
  kick: 100,
  youtube: Number.POSITIVE_INFINITY,
};

export type SeriesReading = {
  platform: SeriesPlatform;
  /** Stream Hatchet's live reading, or the platform's own API. */
  live: boolean;
  at: Date;
  viewers: number;
  channels: number | null;
};

type Values = (number | null)[];

export type GameSeries = {
  /** Slot starts (ISO), every 30 minutes with no holes. */
  slots: string[];
  /** Only platforms with at least one value. */
  viewers: Partial<Record<SeriesPlatform, Values>>;
  channels: Partial<Record<SeriesPlatform, Values>>;
  /**
   * Per platform, the runs of slots ([first, last] by index) where its
   * viewers are its average for the day and not a reading (fillOutageDays).
   */
  estimated?: Partial<Record<SeriesPlatform, SlotRun[]>>;
  /**
   * Per platform, the highest minute inside each slot, where the slot comes
   * from Stream Hatchet's per-minute game file (applyGameFile); null where it
   * is a reading. A slot's value is its 30-minute mean, which is right for
   * the averages and too low for a peak.
   */
  peaks?: Partial<Record<SeriesPlatform, Values>>;
  /** The highest minute of those platforms together, per slot. */
  peakTotals?: Values;
  /**
   * Per platform, the minutes of each slot the game was live, where the slot
   * comes from the per-minute game file; null where it is a reading.
   */
  liveMinutes?: Partial<Record<SeriesPlatform, Values>>;
  /** The minutes of each slot the game was live on any of those platforms. */
  liveTotals?: Values;
  /**
   * Per platform and UTC day (ISO date), a day's viewer-minutes and live
   * minutes from the daily game file, for whole days in the series that have
   * no per-minute data (the game averaged under 10 viewers that day).
   */
  dayTotals?: Partial<Record<SeriesPlatform, Record<string, DayTotals>>>;
};

export type DayTotals = { watched: number; live: number };

export type SlotRun = [first: number, last: number];

function slotOf(date: Date): number {
  return Math.floor(date.getTime() / SLOT_MS) * SLOT_MS;
}

type SlotValue = { viewers: number; channels: number | null };
/**
 * How far a reading is carried: an hourly reading stands for its hour, also
 * when the next one lands a few minutes late and so a slot further on.
 */
const CARRY_SLOTS = 2;

export function buildGameSeries(input: {
  readings: SeriesReading[];
  /** Slots whose Stream Hatchet call kept every game. */
  allGamesSlots?: ReadonlySet<number>;
  /** Slots whose call kept the 100 biggest games only (until 2026-11). */
  topGamesSlots?: ReadonlySet<number>;
  since: Date;
  until: Date;
}): GameSeries {
  const first = slotOf(input.since);
  const last = slotOf(input.until);
  const allGames = (slot: number) => input.allGamesSlots?.has(slot) ?? false;

  const listedInTopGames = new Set<number>();
  for (const reading of input.readings) {
    const slot = slotOf(reading.at);
    if (reading.live && !allGames(slot)) listedInTopGames.add(slot);
  }
  const onlyAtSpikes =
    listedInTopGames.size < (input.topGamesSlots?.size ?? 0) / 2;

  // "platform:slot" -> Stream Hatchet's reading, and the API's
  const live = new Map<string, SlotValue>();
  const api = new Map<string, SlotValue>();
  for (const reading of input.readings) {
    const slot = slotOf(reading.at);
    // Earlier slots are read too, for the carry.
    if (slot < first - CARRY_SLOTS * SLOT_MS || slot > last) continue;
    const key = `${reading.platform}:${slot}`;
    if (reading.live) {
      if (onlyAtSpikes && !allGames(slot)) continue;
      live.set(key, { viewers: reading.viewers, channels: reading.channels });
    } else {
      const capped =
        reading.channels !== null &&
        reading.channels >= API_CHANNEL_CEILING[reading.platform];
      api.set(key, {
        viewers: reading.viewers,
        channels: capped ? null : reading.channels,
      });
    }
  }

  // Viewers and channels are picked separately: an API row whose channel
  // count is capped still gives viewers, and its channels come from the carry.
  const pick = (
    platform: SeriesPlatform,
    slot: number,
    field: keyof SlotValue,
  ): number | null => {
    const key = (back: number) => `${platform}:${slot - back * SLOT_MS}`;
    const now = live.get(key(0))?.[field] ?? api.get(key(0))?.[field];
    if (now != null) return now;
    // The platform's API answers for this game, so Stream Hatchet not
    // listing it is a different spelling, not an empty category.
    let apiKnows = api.has(key(0));
    for (let back = 1; back <= CARRY_SLOTS; back++) {
      apiKnows ||= api.has(key(back));
    }
    for (let back = 0; back <= CARRY_SLOTS; back++) {
      if (back > 0) {
        const earlier = allGames(slot)
          ? api.get(key(back))?.[field]
          : (live.get(key(back))?.[field] ?? api.get(key(back))?.[field]);
        if (earlier != null) return earlier;
      }
      if (allGames(slot - back * SLOT_MS) && !apiKnows) return 0;
    }
    return null;
  };

  const columns = SERIES_PLATFORMS.map((platform) => {
    const viewers: Values = [];
    const channels: Values = [];
    for (let slot = first; slot <= last; slot += SLOT_MS) {
      viewers.push(pick(platform, slot, "viewers"));
      channels.push(pick(platform, slot, "channels"));
    }
    return { platform, viewers, channels };
  });

  // Start at the first slot anything was read, so a game tracked for three
  // days doesn't open a 30-day chart on 27 empty ones.
  const hasValue = (index: number) =>
    columns.some((column) => column.viewers[index] !== null);
  const slotCount = (last - first) / SLOT_MS + 1;
  let start = 0;
  while (start < slotCount && !hasValue(start)) start++;
  let end = slotCount;
  while (end > start && !hasValue(end - 1)) end--;

  const series: GameSeries = { slots: [], viewers: {}, channels: {} };
  for (let index = start; index < end; index++) {
    series.slots.push(new Date(first + index * SLOT_MS).toISOString());
  }
  for (const column of columns) {
    const viewers = column.viewers.slice(start, end);
    if (viewers.every((value) => value === null)) continue;
    series.viewers[column.platform] = viewers;
    const channels = column.channels.slice(start, end);
    if (channels.some((value) => value !== null)) {
      series.channels[column.platform] = channels;
    }
  }
  return series;
}

/** Above this share of a day's slots without a Twitch reading, we were down. */
const OUTAGE_SHARE = 0.25;

const dayOf = (slot: string) => slot.slice(0, 10);

/**
 * The UTC days (ISO dates) our readings mostly failed. The Twitch snapshot
 * writes a row for every game on every run, also when nobody is streaming
 * it, so a day with many empty Twitch slots is a day the jobs didn't run.
 */
export function outageDays(series: GameSeries): string[] {
  const twitch = series.viewers.twitch;
  if (!twitch) return [];
  const byDay = new Map<string, { slots: number; empty: number }>();
  series.slots.forEach((slot, index) => {
    const day = byDay.get(dayOf(slot)) ?? { slots: 0, empty: 0 };
    day.slots++;
    if (twitch[index] === null) day.empty++;
    byDay.set(dayOf(slot), day);
  });
  return [...byDay]
    .filter(([, day]) => day.empty > day.slots * OUTAGE_SHARE)
    .map(([day]) => day);
}

export const dailyAverageKey = (platform: SeriesPlatform, day: string) =>
  `${platform}:${day}`;

/**
 * Sets the viewer slots without a reading on `days` to the platform's
 * average for that day, from Stream Hatchet's daily data (hours watched over
 * 24 hours), so the averages count those days at their real level. Readings
 * that did land stay. The filled slots are marked `estimated`: the chart
 * draws them apart and the peaks leave them out, because a day's average
 * says nothing about how the day moved.
 *
 * Channels are not filled: the daily data counts far fewer channels than a
 * live reading does (League of Legends on Twitch: 446 against 1,891).
 *
 * A platform is filled only when it was being read within a day of the
 * outage, so a platform we never read for this game doesn't appear for the
 * outage alone.
 */
export function fillOutageDays(
  series: GameSeries,
  days: string[],
  dailyAverages: ReadonlyMap<string, number>,
): GameSeries {
  const slotsPerDay = DAY_MS / SLOT_MS;
  const viewers = { ...series.viewers };
  const estimated: NonNullable<GameSeries["estimated"]> = {};

  for (const day of days) {
    const first = series.slots.findIndex((slot) => dayOf(slot) === day);
    if (first < 0) continue;
    let last = first;
    while (
      last + 1 < series.slots.length &&
      dayOf(series.slots[last + 1]!) === day
    ) {
      last++;
    }
    for (const platform of SERIES_PLATFORMS) {
      const average = dailyAverages.get(dailyAverageKey(platform, day));
      const column = series.viewers[platform];
      if (average === undefined || !column) continue;
      const readNearby = column
        .slice(Math.max(0, first - slotsPerDay), last + 1 + slotsPerDay)
        .some((value) => value !== null);
      if (!readNearby) continue;
      const values = [...viewers[platform]!];
      const runs = estimated[platform] ?? [];
      for (let index = first; index <= last; index++) {
        if (values[index] !== null) continue;
        values[index] = average;
        const run = runs[runs.length - 1];
        if (run && run[1] === index - 1) run[1] = index;
        else runs.push([index, index]);
      }
      viewers[platform] = values;
      if (runs.length > 0) estimated[platform] = runs;
    }
  }
  return Object.keys(estimated).length > 0
    ? { ...series, viewers, estimated }
    : series;
}

/** One 30-minute slot of one platform from the per-minute game file. */
export type GameFileSlot = {
  /** Mean of the slot's 30 minutes; a minute without data counts as 0. */
  viewers: number;
  channels: number;
  /** Highest minute of the slot. */
  peak: number;
  /** Minutes of the slot with viewers. */
  liveMinutes: number;
};

export type GameFileSlots = {
  /** platform -> slot start (ms) -> values. Only days the file covers. */
  platforms: Partial<Record<SeriesPlatform, ReadonlyMap<number, GameFileSlot>>>;
  /** slot start (ms) -> highest minute of the file's platforms together. */
  peakTotals: ReadonlyMap<number, number>;
  /** slot start (ms) -> minutes live on any of the file's platforms. */
  liveTotals?: ReadonlyMap<number, number>;
  /** platform -> UTC day start (ms) -> the daily game file's totals. */
  days?: Partial<Record<SeriesPlatform, ReadonlyMap<number, DayTotals>>>;
};

/**
 * Replaces the slots Stream Hatchet's per-minute game file covers with the
 * file's values. The file is the day as Stream Hatchet BI shows it: every
 * channel, every minute. Our own readings are one sample per 30 minutes, so
 * they miss a peak between two samples and a day's average drifts by a few
 * percent. Slots the file does not cover (today, a game too small to have a
 * series, a platform not switched yet) keep their readings.
 */
export function applyGameFile(
  series: GameSeries,
  file: GameFileSlots,
): GameSeries {
  const slotStarts = series.slots.map((slot) => Date.parse(slot));
  const viewers = { ...series.viewers };
  const channels = { ...series.channels };
  const peaks: NonNullable<GameSeries["peaks"]> = {};
  const liveMinutes: NonNullable<GameSeries["liveMinutes"]> = {};
  let covered = false;

  for (const platform of SERIES_PLATFORMS) {
    const slots = file.platforms[platform];
    if (!slots || slots.size === 0) continue;
    const viewerValues =
      viewers[platform]?.slice() ??
      new Array<number | null>(slotStarts.length).fill(null);
    const channelValues =
      channels[platform]?.slice() ??
      new Array<number | null>(slotStarts.length).fill(null);
    const peakValues = new Array<number | null>(slotStarts.length).fill(null);
    const liveValues = new Array<number | null>(slotStarts.length).fill(null);
    let any = false;
    slotStarts.forEach((start, index) => {
      const value = slots.get(start);
      if (!value) return;
      viewerValues[index] = Math.round(value.viewers);
      channelValues[index] = Math.round(value.channels);
      peakValues[index] = value.peak;
      liveValues[index] = value.liveMinutes;
      any = true;
    });
    if (!any) continue;
    covered = true;
    viewers[platform] = viewerValues;
    channels[platform] = channelValues;
    peaks[platform] = peakValues;
    liveMinutes[platform] = liveValues;
  }
  // Whole days only: a day the window cuts keeps its readings.
  const slotsPerDay = DAY_MS / SLOT_MS;
  const slotCounts = new Map<number, number>();
  for (const start of slotStarts) {
    const day = Math.floor(start / DAY_MS) * DAY_MS;
    slotCounts.set(day, (slotCounts.get(day) ?? 0) + 1);
  }
  const dayTotals: NonNullable<GameSeries["dayTotals"]> = {};
  for (const platform of SERIES_PLATFORMS) {
    for (const [day, totals] of file.days?.[platform] ?? []) {
      if (slotCounts.get(day) !== slotsPerDay) continue;
      (dayTotals[platform] ??= {})[new Date(day).toISOString().slice(0, 10)] =
        totals;
      covered = true;
    }
  }
  if (!covered) return series;
  return {
    ...series,
    ...(Object.keys(dayTotals).length > 0 ? { dayTotals } : {}),
    viewers,
    channels,
    peaks,
    liveMinutes,
    peakTotals: slotStarts.map((start) => file.peakTotals.get(start) ?? null),
    liveTotals: slotStarts.map((start) => file.liveTotals?.get(start) ?? null),
  };
}

export type SlotReading = {
  platform: SeriesPlatform;
  source: string;
  bucketStartedAt: Date;
  viewers: number;
  channels: number | null;
};

export type SlotTotals = {
  kickViewers: number;
  kickChannels: number;
  youtubeViewers: number;
  youtubeChannels: number;
  totalViewers: number;
  totalChannels: number;
};

/**
 * All platforms' viewers and channels for the slot the Twitch snapshot just
 * read: what the game lists rank and print (browse, home, search), so a game
 * that is big on Kick or YouTube no longer ranks by its Twitch audience
 * alone. Per platform: Stream Hatchet's newest reading among `recent` (the
 * last hour), else the platform's own.
 */
export function slotTotals(
  twitch: { viewers: number; channels: number },
  recent: SlotReading[],
): SlotTotals {
  const best = new Map<SeriesPlatform, SlotReading>();
  for (const reading of recent) {
    const current = best.get(reading.platform);
    const isLive = reading.source === LIVE_SOURCE;
    const currentIsLive = current?.source === LIVE_SOURCE;
    if (
      !current ||
      (isLive && !currentIsLive) ||
      (isLive === currentIsLive &&
        reading.bucketStartedAt > current.bucketStartedAt)
    ) {
      best.set(reading.platform, reading);
    }
  }
  const twitchLive = best.get("twitch");
  const twitchBest =
    twitchLive?.source === LIVE_SOURCE
      ? {
          viewers: twitchLive.viewers,
          channels: twitchLive.channels ?? twitch.channels,
        }
      : twitch;
  const kick = best.get("kick");
  const youtube = best.get("youtube");
  const totals = {
    kickViewers: kick?.viewers ?? 0,
    kickChannels: kick?.channels ?? 0,
    youtubeViewers: youtube?.viewers ?? 0,
    youtubeChannels: youtube?.channels ?? 0,
  };
  return {
    ...totals,
    totalViewers:
      twitchBest.viewers + totals.kickViewers + totals.youtubeViewers,
    totalChannels:
      twitchBest.channels + totals.kickChannels + totals.youtubeChannels,
  };
}

export type PlatformFigure = {
  platform: SeriesPlatform;
  value: number;
  /** The platform's first slot in the window, when it starts late. */
  since: string | null;
};

export type SeriesFigures = { rows: PlatformFigure[]; total: number };

export type GameSeriesSummary = {
  /**
   * Average viewers per platform while the game was live there, as Stream
   * Hatchet BI's Average CCV: watch time over live time, not over the whole
   * window. The same for a game that is always live; for one live a few hours
   * a week the window's mean reads several times lower (Kings League on
   * Twitch: 2.6K against BI's 12K, BI check 2026-11-30). The total is all
   * platforms' watch time over the time the game was live on any of them,
   * so it is the rows' sum only for a game that is always live (Kings League,
   * week of 2026-11-23: Twitch 11.6K, Kick 13.5K, together 15.5K in BI).
   */
  avgViewers: SeriesFigures;
  /** Mean over the window per platform; the total is their sum. */
  avgChannels: SeriesFigures;
  /**
   * Highest slot per platform in the window's last 24 hours. The total is the
   * highest slot of all platforms together, not the sum of the rows: they
   * peak at different moments. Peaks are readings only: slots filled with a
   * day's average are left out.
   */
  peakViewers24h: SeriesFigures;
  /** Highest slot of all platforms together, over the whole window. */
  peakViewers: number;
};

function mean(values: Values): number | null {
  let sum = 0;
  let count = 0;
  for (const value of values) {
    if (value === null) continue;
    sum += value;
    count++;
  }
  return count > 0 ? Math.round(sum / count) : null;
}

const SLOT_MINUTES = SLOT_MS / 60_000;

type LiveSums = { watched: number; live: number; any: boolean };

/**
 * A platform's viewer-minutes and live minutes over the series. A day from
 * the daily game file counts as that file gives it; a slot from the
 * per-minute file knows its live minutes; a reading with viewers counts as a
 * whole slot.
 */
function liveSums(series: GameSeries, platform: SeriesPlatform): LiveSums {
  const values = series.viewers[platform];
  const days = series.dayTotals?.[platform];
  const liveMinutes = series.liveMinutes?.[platform];
  const sums: LiveSums = { watched: 0, live: 0, any: false };
  for (const totals of Object.values(days ?? {})) {
    sums.watched += totals.watched;
    sums.live += totals.live;
    sums.any = true;
  }
  values?.forEach((value, index) => {
    if (value === null || days?.[dayOf(series.slots[index]!)]) return;
    sums.any = true;
    sums.watched += value * SLOT_MINUTES;
    sums.live += liveMinutes?.[index] ?? (value > 0 ? SLOT_MINUTES : 0);
  });
  return sums;
}

/**
 * Minutes the game was live on any platform: per day, the per-minute file's
 * count (a reading with viewers is a whole slot), and at least the longest
 * day a platform has in the daily game file.
 */
function liveMinutesOnAny(series: GameSeries): number {
  const totals = columnTotals(series.viewers, series.slots.length);
  const perDay = new Map<string, number>();
  series.slots.forEach((slot, index) => {
    const live =
      series.liveTotals?.[index] ??
      ((totals[index] ?? 0) > 0 ? SLOT_MINUTES : 0);
    perDay.set(dayOf(slot), (perDay.get(dayOf(slot)) ?? 0) + live);
  });
  for (const days of Object.values(series.dayTotals ?? {})) {
    for (const [day, dayTotals] of Object.entries(days)) {
      perDay.set(day, Math.max(perDay.get(day) ?? 0, dayTotals.live));
    }
  }
  let live = 0;
  for (const minutes of perDay.values()) live += minutes;
  return live;
}

/** Each slot's sum over the platforms that have a value; null when none has. */
export function columnTotals(
  columns: Partial<Record<SeriesPlatform, Values>>,
  slotCount: number,
): Values {
  const totals: Values = new Array<number | null>(slotCount).fill(null);
  for (const values of Object.values(columns)) {
    values.forEach((value, index) => {
      if (value !== null) totals[index] = (totals[index] ?? 0) + value;
    });
  }
  return totals;
}

function highest(values: Values, from = 0): number {
  let peak = 0;
  for (let index = from; index < values.length; index++) {
    peak = Math.max(peak, values[index] ?? 0);
  }
  return peak;
}

export function summarizeGameSeries(series: GameSeries): GameSeriesSummary {
  const slotCount = series.slots.length;
  // A day's slack: a reading or two missed at the window's edge is not a
  // shorter window worth flagging.
  const lateFrom = DAY_MS / SLOT_MS;
  const dayStart = Math.max(0, slotCount - DAY_MS / SLOT_MS);
  // Peaks are readings only.
  const readings: GameSeries["viewers"] = {};
  for (const platform of SERIES_PLATFORMS) {
    const values = series.viewers[platform];
    if (!values) continue;
    const kept = [...values];
    for (const [first, last] of series.estimated?.[platform] ?? []) {
      kept.fill(null, first, last + 1);
    }
    readings[platform] = kept;
  }

  const averages = (
    columns: Partial<Record<SeriesPlatform, Values>>,
    whileLive = false,
  ): SeriesFigures => {
    const rows: PlatformFigure[] = [];
    for (const platform of SERIES_PLATFORMS) {
      const values = columns[platform];
      let value = values ? mean(values) : null;
      if (values && whileLive) {
        const sums = liveSums(series, platform);
        value = !sums.any
          ? null
          : sums.live > 0
            ? Math.round(sums.watched / sums.live)
            : 0;
      }
      if (!values || value === null) continue;
      const firstIndex = values.findIndex((entry) => entry !== null);
      rows.push({
        platform,
        value,
        since: firstIndex >= lateFrom ? series.slots[firstIndex]! : null,
      });
    }
    return { rows, total: rows.reduce((sum, row) => sum + row.value, 0) };
  };

  // Where a slot comes from the per-minute file, its peak is the highest
  // minute, not the slot's mean.
  const peakRows: PlatformFigure[] = [];
  const peakColumns: GameSeries["viewers"] = {};
  for (const platform of SERIES_PLATFORMS) {
    const values = readings[platform];
    if (!values) continue;
    const filePeaks = series.peaks?.[platform];
    const column = filePeaks
      ? values.map((value, index) => filePeaks[index] ?? value)
      : values;
    peakColumns[platform] = column;
    peakRows.push({ platform, value: highest(column, dayStart), since: null });
  }
  // All platforms together: the file's platforms at their highest minute
  // together, plus the slot's reading of every other platform.
  const totals = columnTotals(readings, slotCount).map((total, index) => {
    const fileTotal = series.peakTotals?.[index];
    if (fileTotal == null) return total;
    let others = 0;
    for (const platform of SERIES_PLATFORMS) {
      if (series.peaks?.[platform]?.[index] != null) continue;
      others += readings[platform]?.[index] ?? 0;
    }
    return fileTotal + others;
  });

  const avgViewers = averages(series.viewers, true);
  // Only where Stream Hatchet's files say when the game was live; from
  // readings alone the rows' sum is the better estimate.
  let together: number | null = null;
  if (series.dayTotals || series.liveTotals?.some((value) => value !== null)) {
    let watched = 0;
    for (const platform of SERIES_PLATFORMS) {
      watched += liveSums(series, platform).watched;
    }
    const live = liveMinutesOnAny(series);
    together = live > 0 ? Math.round(watched / live) : 0;
  }
  return {
    avgViewers: { rows: avgViewers.rows, total: together ?? avgViewers.total },
    avgChannels: averages(series.channels),
    peakViewers24h: { rows: peakRows, total: highest(totals, dayStart) },
    peakViewers: highest(totals),
  };
}

/**
 * The readings for the slots from `since` to `until`, both included. Pages
 * read loadGameSeries (game-series-load.ts), which also fills outage days.
 */
export async function getGameSeries(
  prisma: PrismaClient,
  input: { gameId: string; since: Date; until: Date },
): Promise<GameSeries> {
  // Earlier slots too, for the carry into the window's first slots.
  const from = new Date(slotOf(input.since) - CARRY_SLOTS * SLOT_MS);
  const [twitch, platformRows, runs] = await Promise.all([
    prisma.gameViewerSnapshot.findMany({
      where: {
        gameId: input.gameId,
        snapshotAt: { gte: from, lte: input.until },
      },
      // Oldest first: of two rows in one slot the later one stays.
      orderBy: { snapshotAt: "asc" },
      select: { snapshotAt: true, twitchViewers: true, twitchChannels: true },
    }),
    prisma.gamePlatformViewerSnapshot.findMany({
      where: {
        gameId: input.gameId,
        platform: { in: [...SERIES_PLATFORMS] },
        source: { in: [LIVE_SOURCE, "kick_api"] },
        bucketStartedAt: { gte: from, lte: input.until },
      },
      select: {
        platform: true,
        source: true,
        bucketStartedAt: true,
        viewers: true,
        channels: true,
      },
    }),
    prisma.ingestionRun.findMany({
      where: {
        jobType: LIVE_GAMES_JOB,
        status: "completed",
        recordsWritten: { gt: 0 },
        startedAt: { gte: from, lte: input.until },
      },
      select: { startedAt: true, metadata: true },
    }),
  ]);

  const readings: SeriesReading[] = twitch.map((row) => ({
    platform: "twitch",
    live: false,
    at: row.snapshotAt,
    viewers: row.twitchViewers,
    channels: row.twitchChannels,
  }));
  for (const row of platformRows) {
    readings.push({
      platform: row.platform as SeriesPlatform,
      live: row.source === LIVE_SOURCE,
      at: row.bucketStartedAt,
      viewers: row.viewers,
      channels: row.channels,
    });
  }

  const allGamesSlots = new Set<number>();
  const topGamesSlots = new Set<number>();
  for (const run of runs) {
    const metadata = run.metadata as { allGames?: unknown } | null;
    (metadata?.allGames === true ? allGamesSlots : topGamesSlots).add(
      slotOf(run.startedAt),
    );
  }

  return buildGameSeries({
    readings,
    allGamesSlots,
    topGamesSlots,
    since: input.since,
    until: input.until,
  });
}
