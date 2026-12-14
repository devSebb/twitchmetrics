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
   * the averages and too low for a peak. On a day from the daily game file,
   * a slot that holds the time of one of that file's peaks has that peak
   * (the highest, when several spellings of the game peaked in it). Such a
   * slot has no live minutes: that tells the two apart.
   */
  peaks?: Partial<Record<SeriesPlatform, Values>>;
  /** The highest minute of those platforms together, per slot. */
  peakTotals?: Values;
  /**
   * Per platform, the minutes of each slot the game was live, where the slot
   * comes from the per-minute game file; null where it is a reading.
   */
  liveMinutes?: Partial<Record<SeriesPlatform, Values>>;
  /**
   * Per platform, the slot's viewer-minutes exactly as the per-minute game
   * file has them (its unrounded mean times the slot's 30 minutes); null
   * where the slot is a reading. The averages count these: `viewers` is
   * rounded, and over a few live minutes that rounding reads above the peak
   * (20 viewers for 16 minutes: a mean of 10.67, shown as 11, and 11 * 30
   * minutes over 16 live ones is 21).
   */
  viewerMinutes?: Partial<Record<SeriesPlatform, Values>>;
  /** The minutes of each slot the game was live on any of those platforms. */
  liveTotals?: Values;
  /**
   * Per platform and UTC day (ISO date), a day's viewer-minutes and live
   * minutes from the daily game file, for whole days in the series that have
   * no per-minute data (the game averaged under 10 viewers that day).
   */
  dayTotals?: Partial<Record<SeriesPlatform, Record<string, DayTotals>>>;
  /**
   * Per platform and UTC day (ISO date), the daily game file's peak viewers
   * that have no time, for the days in `dayTotals`: the highest of the
   * game's spellings. A peak with its time is in `peaks`, in its slot, and
   * not here.
   */
  dayPeaks?: Partial<Record<SeriesPlatform, Record<string, number>>>;
  /**
   * The window's end (ISO), as asked for. The slots can stop before it: the
   * newest slots without a value are trimmed. The last 24 hours are counted
   * back from here, not from the last slot (summarizeGameSeries).
   */
  until?: string;
};

export type DayTotals = { watched: number; live: number };

/**
 * A day's peaks in the daily game file. `timed`: one per spelling of the
 * game whose peak has its time (UTC ms). They are kept apart, because which
 * of them is inside a window is known only on the window's slots: the
 * highest spelling can have peaked before the last 24 hours and a lower one
 * inside them. `untimed`: the highest peak among the spellings without a
 * time, or null.
 */
export type DayPeaks = {
  timed: { peak: number; at: number }[];
  untimed: number | null;
};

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

type GameSeriesInput = {
  readings: SeriesReading[];
  /** Slots whose Stream Hatchet call kept every game. */
  allGamesSlots?: ReadonlySet<number>;
  /** Slots whose call kept the 100 biggest games only (until 2026-11). */
  topGamesSlots?: ReadonlySet<number>;
  since: Date;
  until: Date;
};

/**
 * The readings on the whole window: every slot from `since` to `until` and
 * a column for every platform, also where nothing was read. Stream Hatchet's
 * files go on this grid (applyGameFile) before it is trimmed
 * (trimGameSeries): they know days and slots the readings don't, and a day
 * counts as whole by the window, not by where the readings start.
 */
export function buildGameGrid(input: GameSeriesInput): GameSeries {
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

  const series: GameSeries = {
    slots: [],
    viewers: {},
    channels: {},
    until: input.until.toISOString(),
  };
  for (let slot = first; slot <= last; slot += SLOT_MS) {
    series.slots.push(new Date(slot).toISOString());
  }
  for (const platform of SERIES_PLATFORMS) {
    const viewers: Values = [];
    const channels: Values = [];
    for (let slot = first; slot <= last; slot += SLOT_MS) {
      viewers.push(pick(platform, slot, "viewers"));
      channels.push(pick(platform, slot, "channels"));
    }
    series.viewers[platform] = viewers;
    series.channels[platform] = channels;
  }
  return series;
}

/**
 * Cuts a series to the slots from the first to the last one with a value,
 * so a game tracked for three days doesn't open a 30-day chart on 27 empty
 * ones. A slot has a value when a platform has viewers or a peak in it, when
 * the per-minute file has a total for it, or when its day comes from the
 * daily game file: a quiet day that is in that file only keeps its slots.
 * Platforms left without a value are dropped. With no value anywhere the
 * series is empty.
 */
export function trimGameSeries(series: GameSeries): GameSeries {
  const slotCount = series.slots.length;
  const fileDays = new Set<string>();
  for (const days of [
    ...Object.values(series.dayTotals ?? {}),
    ...Object.values(series.dayPeaks ?? {}),
  ]) {
    for (const day of Object.keys(days)) fileDays.add(day);
  }
  const columns = [
    ...Object.values(series.viewers),
    ...Object.values(series.peaks ?? {}),
    series.peakTotals ?? [],
    series.liveTotals ?? [],
  ];
  const hasValue = (index: number) =>
    columns.some((values) => values[index] != null) ||
    fileDays.has(dayOf(series.slots[index]!));
  let start = 0;
  while (start < slotCount && !hasValue(start)) start++;
  let end = slotCount;
  while (end > start && !hasValue(end - 1)) end--;
  if (start === end) {
    return {
      slots: [],
      viewers: {},
      channels: {},
      ...(series.until === undefined ? {} : { until: series.until }),
    };
  }

  const cut = (values: Values) => values.slice(start, end);
  const cutEach = (columns: Partial<Record<SeriesPlatform, Values>>) => {
    const kept: Partial<Record<SeriesPlatform, Values>> = {};
    for (const platform of SERIES_PLATFORMS) {
      const values = columns[platform];
      if (values) kept[platform] = cut(values);
    }
    return kept;
  };
  const trimmed: GameSeries = {
    ...series,
    slots: series.slots.slice(start, end),
    viewers: {},
    channels: {},
  };
  for (const platform of SERIES_PLATFORMS) {
    const viewers = cut(series.viewers[platform] ?? []);
    if (viewers.every((value) => value === null)) continue;
    trimmed.viewers[platform] = viewers;
    const channels = cut(series.channels[platform] ?? []);
    if (channels.some((value) => value !== null)) {
      trimmed.channels[platform] = channels;
    }
  }
  if (series.peaks) trimmed.peaks = cutEach(series.peaks);
  if (series.liveMinutes) trimmed.liveMinutes = cutEach(series.liveMinutes);
  if (series.viewerMinutes) {
    trimmed.viewerMinutes = cutEach(series.viewerMinutes);
  }
  if (series.peakTotals) trimmed.peakTotals = cut(series.peakTotals);
  if (series.liveTotals) trimmed.liveTotals = cut(series.liveTotals);
  if (series.estimated) {
    // Filled slots have a value, so a run is never cut: it only moves.
    trimmed.estimated = {};
    for (const platform of SERIES_PLATFORMS) {
      const runs = series.estimated[platform];
      if (!runs) continue;
      trimmed.estimated[platform] = runs.map(
        ([first, last]): SlotRun => [first - start, last - start],
      );
    }
  }
  return trimmed;
}

/**
 * The readings for a window, cut to the slots anything was read in. Where
 * Stream Hatchet's files are applied too, they go on the grid first
 * (buildGameGrid, loadGameSeries).
 */
export function buildGameSeries(input: GameSeriesInput): GameSeries {
  return trimGameSeries(buildGameGrid(input));
}

/**
 * The `since` to load a period's window with. A series holds the slots from
 * `since` to `until`, both included, so `until` minus 24 hours gives 49
 * slots, and the first one starts 24 hours before the end or earlier: it has
 * expired. The header's 24-hour peak leaves that slot out, and the 24h
 * chart's peak is its whole window's, so the two disagreed whenever the
 * day's high sat in it (CS2, QA 2026-12-14: header 617,052, chart
 * 1,626,317). A 24h window therefore starts one slot later, at the first
 * slot that starts after `until` minus 24 hours: the same 48 slots as the
 * header's. The 7d and 30d windows keep their first slot: their peaks are
 * the whole period's and no figure counts them in hours.
 */
export function windowSince(until: Date, periodMs: number): Date {
  return new Date(
    until.getTime() - periodMs + (periodMs === DAY_MS ? SLOT_MS : 0),
  );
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
  /** platform -> UTC day start (ms) -> the daily game file's peaks that day. */
  dayPeaks?: Partial<Record<SeriesPlatform, ReadonlyMap<number, DayPeaks>>>;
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
  const viewerMinutes: NonNullable<GameSeries["viewerMinutes"]> = {};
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
    const minuteValues = new Array<number | null>(slotStarts.length).fill(null);
    let any = false;
    slotStarts.forEach((start, index) => {
      const value = slots.get(start);
      if (!value) return;
      viewerValues[index] = Math.round(value.viewers);
      channelValues[index] = Math.round(value.channels);
      peakValues[index] = value.peak;
      liveValues[index] = value.liveMinutes;
      // Unrounded, for the averages (GameSeries.viewerMinutes).
      minuteValues[index] = value.viewers * SLOT_MINUTES;
      any = true;
    });
    if (!any) continue;
    covered = true;
    viewers[platform] = viewerValues;
    channels[platform] = channelValues;
    peaks[platform] = peakValues;
    liveMinutes[platform] = liveValues;
    viewerMinutes[platform] = minuteValues;
  }
  // Whole days only: a day the window cuts keeps its readings.
  const slotsPerDay = DAY_MS / SLOT_MS;
  const slotCounts = new Map<number, number>();
  for (const start of slotStarts) {
    const day = Math.floor(start / DAY_MS) * DAY_MS;
    slotCounts.set(day, (slotCounts.get(day) ?? 0) + 1);
  }
  const dayTotals: NonNullable<GameSeries["dayTotals"]> = {};
  // A day's peaks come from the same file as its totals, where the file
  // gives any. One with its time goes in the slot that holds that time, also
  // on a day the window cuts: every window with that slot counts it, and no
  // other. Each spelling's goes in on its own, and the highest in a slot
  // stays. One without a time stays with its whole day (dayPeaks), and so
  // does one whose time is not inside its own day.
  const dayPeaks: NonNullable<GameSeries["dayPeaks"]> = {};
  const slotIndex = new Map(slotStarts.map((start, index) => [start, index]));
  for (const platform of SERIES_PLATFORMS) {
    // A day the per-minute file covers for the platform has its own peaks.
    // The daily file's is a second source for the same day and the two can
    // disagree, so it is not taken there.
    const minuteDays = new Set<number>();
    for (const start of file.platforms[platform]?.keys() ?? []) {
      minuteDays.add(Math.floor(start / DAY_MS) * DAY_MS);
    }
    for (const [day, totals] of file.days?.[platform] ?? []) {
      const candidates = minuteDays.has(day)
        ? undefined
        : file.dayPeaks?.[platform]?.get(day);
      let untimed = candidates?.untimed ?? null;
      for (const { peak, at } of candidates?.timed ?? []) {
        if (at < day || at >= day + DAY_MS) {
          untimed = Math.max(untimed ?? 0, peak);
          continue;
        }
        const index = slotIndex.get(Math.floor(at / SLOT_MS) * SLOT_MS);
        if (index === undefined) continue;
        const values = (peaks[platform] ??= new Array<number | null>(
          slotStarts.length,
        ).fill(null));
        values[index] = Math.max(values[index] ?? 0, peak);
        covered = true;
      }
      if (slotCounts.get(day) !== slotsPerDay) continue;
      const date = new Date(day).toISOString().slice(0, 10);
      (dayTotals[platform] ??= {})[date] = totals;
      if (untimed !== null) (dayPeaks[platform] ??= {})[date] = untimed;
      covered = true;
    }
  }
  if (!covered) return series;
  return {
    ...series,
    ...(Object.keys(dayTotals).length > 0 ? { dayTotals } : {}),
    ...(Object.keys(dayPeaks).length > 0 ? { dayPeaks } : {}),
    viewers,
    channels,
    peaks,
    liveMinutes,
    viewerMinutes,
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
   * Highest slot per platform in the window's last 24 hours: the slots that
   * start after the series' `until` minus 24 hours (without `until`, its
   * last 48 slots). The total is the highest slot of all platforms together,
   * not the sum of the rows: they peak at different moments. Peaks are
   * readings only: slots filled with a day's average are left out. A day
   * from the daily game file counts that file's peak: in the slot that holds
   * its time, or, without a time, only when the whole day is inside the 24
   * hours.
   */
  peakViewers24h: SeriesFigures;
  /**
   * Highest slot of all platforms together, over the whole window, and at
   * least the daily game file's peak of each day taken from that file, with
   * a time or without.
   */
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
 * per-minute file knows its live minutes and its exact viewer-minutes; a
 * reading with viewers counts as a whole slot at its value.
 */
function liveSums(series: GameSeries, platform: SeriesPlatform): LiveSums {
  const values = series.viewers[platform];
  const days = series.dayTotals?.[platform];
  const liveMinutes = series.liveMinutes?.[platform];
  const viewerMinutes = series.viewerMinutes?.[platform];
  const sums: LiveSums = { watched: 0, live: 0, any: false };
  for (const totals of Object.values(days ?? {})) {
    sums.watched += totals.watched;
    sums.live += totals.live;
    sums.any = true;
  }
  values?.forEach((value, index) => {
    if (value === null || days?.[dayOf(series.slots[index]!)]) return;
    sums.any = true;
    sums.watched += viewerMinutes?.[index] ?? value * SLOT_MINUTES;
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
  // The last 24 hours, by time: the slots that start after `until` minus 24
  // hours. The slot that starts exactly there has expired. Counting 48 slots
  // back from the last one reaches further back than 24 hours when the
  // newest slots had no value and were trimmed. A series without `until`
  // has only its slots to count.
  const expired = series.until ? Date.parse(series.until) - DAY_MS : NaN;
  let dayStart = Math.max(0, slotCount - DAY_MS / SLOT_MS);
  if (Number.isFinite(expired)) {
    dayStart = series.slots.findIndex((slot) => Date.parse(slot) > expired);
    if (dayStart < 0) dayStart = slotCount;
  }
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
      const values = columns[platform] ?? [];
      let value = mean(values);
      if (whileLive) {
        const sums = liveSums(series, platform);
        value = !sums.any
          ? null
          : sums.live > 0
            ? Math.round(sums.watched / sums.live)
            : 0;
      }
      if (value === null) continue;
      const firstIndex = values.findIndex((entry) => entry !== null);
      rows.push({
        platform,
        value,
        since: firstIndex >= lateFrom ? series.slots[firstIndex]! : null,
      });
    }
    return { rows, total: rows.reduce((sum, row) => sum + row.value, 0) };
  };

  // A day from the daily game file has no per-minute slots, and its average
  // is the file's (liveSums) while our 30-minute readings miss its real
  // peak: the average read above the peak (Dream Corps, QA 2026-12-14: 7d
  // average 2, peak 1). So the file's own peak of such a day counts as well.
  // With its time it is in `peaks`, in the slot that holds it: a peak in a
  // slot with no live minutes is the daily file's, not the per-minute file's.
  const timed = (platform: SeriesPlatform, index: number) =>
    series.peaks?.[platform]?.[index] != null &&
    series.liveMinutes?.[platform]?.[index] == null;
  // Without a time it counts where its whole day does: the highest of a
  // platform's days whose first slot is at `from` or later, or of all its
  // days. A day in `dayPeaks` has all its slots in the series.
  const dailyPeak = (platform: SeriesPlatform, from?: number): number => {
    let peak = 0;
    const days = Object.entries(series.dayPeaks?.[platform] ?? {});
    for (const [day, value] of days) {
      if (
        from === undefined ||
        series.slots.indexOf(`${day}T00:00:00.000Z`) >= from
      ) {
        peak = Math.max(peak, value);
      }
    }
    return peak;
  };
  const dailyPeaks = (from?: number) =>
    Math.max(...SERIES_PLATFORMS.map((platform) => dailyPeak(platform, from)));

  // Where a slot comes from the per-minute file, its peak is the highest
  // minute, not the slot's mean. The daily file's peak doesn't replace the
  // slot's reading: the higher of the two counts.
  const peakRows: PlatformFigure[] = [];
  for (const platform of SERIES_PLATFORMS) {
    const values = readings[platform] ?? series.peaks?.[platform] ?? [];
    const filePeaks = series.peaks?.[platform];
    const column = filePeaks
      ? values.map((value, index) => {
          const peak = filePeaks[index];
          if (peak == null) return value;
          return timed(platform, index) ? Math.max(peak, value ?? 0) : peak;
        })
      : values;
    const value = Math.max(
      highest(column, dayStart),
      dailyPeak(platform, dayStart),
    );
    if (!readings[platform] && !value) continue;
    peakRows.push({
      platform,
      value,
      since: null,
    });
  }
  // All platforms together: the file's platforms at their highest minute
  // together, plus the slot's reading of every other platform.
  const totals = columnTotals(readings, slotCount).map((total, index) => {
    const fileTotal = series.peakTotals?.[index];
    let best = total;
    if (fileTotal != null) {
      let others = 0;
      for (const platform of SERIES_PLATFORMS) {
        // A platform with the daily file's peak here is not in the file's
        // total: its reading still counts.
        if (
          series.peaks?.[platform]?.[index] != null &&
          !timed(platform, index)
        ) {
          continue;
        }
        others += readings[platform]?.[index] ?? 0;
      }
      best = fileTotal + others;
    }
    // A platform at its daily peak, plus the slot's reading of every
    // platform with no peak here. Two peaks are never added up: they are
    // not known to be the same minute. The highest such moment counts.
    for (const platform of SERIES_PLATFORMS) {
      let moment = series.peaks?.[platform]?.[index];
      if (moment == null || !timed(platform, index)) continue;
      for (const other of SERIES_PLATFORMS) {
        if (other === platform || series.peaks?.[other]?.[index] != null) {
          continue;
        }
        moment += readings[other]?.[index] ?? 0;
      }
      best = Math.max(best ?? 0, moment);
    }
    return best;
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
    // One platform's daily peak is a moment all platforms together were at
    // least that high: the highest one counts, never a sum.
    peakViewers24h: {
      rows: peakRows,
      total: Math.max(highest(totals, dayStart), dailyPeaks(dayStart)),
    },
    peakViewers: Math.max(highest(totals), dailyPeaks()),
  };
}

/**
 * The readings for the slots from `since` to `until`, both included, cut to
 * the slots anything was read in. Pages read loadGameSeries
 * (game-series-load.ts), which also applies Stream Hatchet's files and fills
 * outage days.
 */
export async function getGameSeries(
  prisma: PrismaClient,
  input: { gameId: string; since: Date; until: Date },
): Promise<GameSeries> {
  return trimGameSeries(await readGameGrid(prisma, input));
}

/**
 * The same readings on the whole window, untrimmed (buildGameGrid): what
 * loadGameSeries applies Stream Hatchet's files to before it trims.
 */
export async function readGameGrid(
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

  return buildGameGrid({
    readings,
    allGamesSlots,
    topGamesSlots,
    since: input.since,
    until: input.until,
  });
}
