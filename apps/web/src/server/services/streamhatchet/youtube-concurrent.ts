/**
 * YouTube channels running several streams at once (24/7 music and news
 * channels, sports restreams): Stream Hatchet BI adds the streams up, its
 * 7/30/90-day file (live_metrics) does not.
 *
 * BI check 2026-12-06 (windows ending 2026-12-05): on lofigirl, chloe-sims,
 * tay-658f9117 and tempodotco the file's airtime equals BI but its hours,
 * average and peak are 30-55 % under it. BI's figures are the channel's
 * per-minute series from the profile_game file (ShChannelDaily: every
 * stream's viewers added up minute by minute): hours = the series' minutes
 * watched (tay 84.5K h, file 57.9K h; lofigirl 30 days 19.5M h with its
 * Twitch channel, file 8.9M h), average = those hours over the file's
 * airtime (tempodotco 4,069 = BI), peak = the series' highest minute (tay
 * 30,709, chloe-sims 49,198, tempodotco 9,715 = BI). Where a channel never
 * has two streams at once the series and the file agree to the hour
 * (alarabiya 7/30/90 days, theburntpeanut, jynxzi).
 *
 * Only the YouTube channel rows and their contact's creator row change. Hours
 * and average only where the series beats the file's hours clearly
 * (MIN_GAIN_*): a few hours of overlap on a big channel (kaicenat +0.06 %,
 * ishowspeed +0.13 %) keep the file's, which BI matches there. The peak
 * wherever the series' is higher: a short second stream adds little time but
 * can carry the peak (luzu-tv 7 days: hours +0.6 %, peak 335,254 vs the
 * file's 232,725; BI 336K). The creator's peak is the higher of the file's
 * (all platforms at the same moment) and the series': kaicenat keeps its
 * file peak (253K = BI, Twitch and YouTube together) over its YouTube
 * series' 183,646. Where BI's peak is YouTube's added-up streams plus other
 * platforms at the same minute, no daily figure gives it and the result stays
 * under BI (pgl 7 days: 201,481, BI 242K; its hours now equal BI's 7.24M).
 *
 * Kept free of path aliases: workers/streamhatchet-live-metrics.ts imports it
 * under plain tsx.
 */

export const LIVE_WINDOWS = ["7d", "30d", "90d"] as const;
export type LiveWindow = (typeof LIVE_WINDOWS)[number];

/** Days each window covers, ending on the file's day. */
export const LIVE_WINDOW_DAYS: Record<LiveWindow, number> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

/** The series must beat the file's hours by this share and these hours. */
export const MIN_GAIN_SHARE = 0.02;
export const MIN_GAIN_HOURS = 1;

export type WindowFigures = {
  airtimeMinutes: number;
  hoursWatched: number;
  avgViewers: number;
  peakViewers: number;
};

/** A channel's per-minute series over one window (ShChannelDaily sums). */
export type SeriesTotals = { hoursWatched: number; peakViewers: number };

export type ChannelSeries = Partial<Record<LiveWindow, SeriesTotals>>;

/**
 * A YouTube channel's figures for one window with its concurrent streams
 * added up, or null when the file's figures stand.
 */
export function youtubeChannelWindow(
  file: WindowFigures,
  series: SeriesTotals | undefined,
): WindowFigures | null {
  if (!series || file.airtimeMinutes <= 0) return null;
  const gain = series.hoursWatched - file.hoursWatched;
  const hours =
    gain >= MIN_GAIN_HOURS && gain >= file.hoursWatched * MIN_GAIN_SHARE;
  const peakViewers = Math.max(file.peakViewers, series.peakViewers);
  if (!hours && peakViewers === file.peakViewers) return null;
  return {
    airtimeMinutes: file.airtimeMinutes,
    hoursWatched: hours ? series.hoursWatched : file.hoursWatched,
    avgViewers: hours
      ? (series.hoursWatched * 60) / file.airtimeMinutes
      : file.avgViewers,
    peakViewers,
  };
}

/** What a contact's corrected YouTube channels add to its creator row. */
export type ContactGain = { extraHours: number; peakViewers: number };

/**
 * The creator row with its YouTube channels' added hours: airtime as in the
 * file (counted once across platforms), the average over it, and the higher
 * of the file's peak and the channels' series peak. The series has no
 * minute-by-minute view of the other platforms, so where the creator is live
 * elsewhere at the YouTube peak the result is that much under BI (lofigirl:
 * 43,220 vs BI 43.5K with its Twitch channel's ~280).
 */
export function creatorWindow(
  file: WindowFigures,
  gain: ContactGain | undefined,
): WindowFigures | null {
  if (!gain || file.airtimeMinutes <= 0) return null;
  const peakViewers = Math.max(file.peakViewers, gain.peakViewers);
  if (gain.extraHours <= 0) {
    return peakViewers === file.peakViewers ? null : { ...file, peakViewers };
  }
  const hoursWatched = file.hoursWatched + gain.extraHours;
  return {
    airtimeMinutes: file.airtimeMinutes,
    hoursWatched,
    avgViewers: (hoursWatched * 60) / file.airtimeMinutes,
    peakViewers,
  };
}

/** The import's row shape: level, ids and `<metric><window>` numbers. */
export type LiveMetricRow = {
  level: string;
  contactId: number | string;
  platform: string;
  platformUserId: string;
} & Record<
  `${"avgViewers" | "peakViewers" | "hoursWatched" | "airtimeMinutes"}${LiveWindow}`,
  number
>;

function figures(row: LiveMetricRow, w: LiveWindow): WindowFigures {
  return {
    airtimeMinutes: Number(row[`airtimeMinutes${w}`]) || 0,
    hoursWatched: Number(row[`hoursWatched${w}`]) || 0,
    avgViewers: Number(row[`avgViewers${w}`]) || 0,
    peakViewers: Number(row[`peakViewers${w}`]) || 0,
  };
}

function withFigures<R extends LiveMetricRow>(
  row: R,
  w: LiveWindow,
  f: WindowFigures,
): R {
  return {
    ...row,
    [`hoursWatched${w}`]: f.hoursWatched,
    [`avgViewers${w}`]: f.avgViewers,
    [`peakViewers${w}`]: f.peakViewers,
  };
}

export type CorrectionStats = {
  /** YouTube channel windows changed (hours or peak). */
  channelWindows: Record<LiveWindow, number>;
  /** Of those, the ones whose hours and average changed. */
  hourWindows: Record<LiveWindow, number>;
  creatorWindows: Record<LiveWindow, number>;
  extraHours: Record<LiveWindow, number>;
};

/**
 * Two passes over the import's rows: `addChannel` every row (YouTube channel
 * rows are noted), then `apply` every row on its way to the database.
 */
export class YoutubeConcurrentCorrector {
  private readonly channels = new Map<
    string,
    Partial<Record<LiveWindow, WindowFigures>>
  >();
  private readonly contacts = new Map<
    string,
    Partial<Record<LiveWindow, ContactGain>>
  >();
  readonly stats: CorrectionStats = {
    channelWindows: { "7d": 0, "30d": 0, "90d": 0 },
    hourWindows: { "7d": 0, "30d": 0, "90d": 0 },
    creatorWindows: { "7d": 0, "30d": 0, "90d": 0 },
    extraHours: { "7d": 0, "30d": 0, "90d": 0 },
  };

  constructor(private readonly series: Map<string, ChannelSeries>) {}

  addChannel(row: LiveMetricRow): void {
    if (row.level !== "channel" || row.platform !== "yt") return;
    const channelSeries = this.series.get(row.platformUserId);
    if (!channelSeries) return;
    const contact = String(row.contactId);
    for (const w of LIVE_WINDOWS) {
      const file = figures(row, w);
      const fixed = youtubeChannelWindow(file, channelSeries[w]);
      if (!fixed) continue;
      const perWindow = this.channels.get(row.platformUserId) ?? {};
      perWindow[w] = fixed;
      this.channels.set(row.platformUserId, perWindow);
      const gains = this.contacts.get(contact) ?? {};
      const gain = gains[w] ?? { extraHours: 0, peakViewers: 0 };
      gain.extraHours += fixed.hoursWatched - file.hoursWatched;
      gain.peakViewers = Math.max(gain.peakViewers, fixed.peakViewers);
      gains[w] = gain;
      this.contacts.set(contact, gains);
      this.stats.channelWindows[w]++;
      if (fixed.hoursWatched !== file.hoursWatched) this.stats.hourWindows[w]++;
      this.stats.extraHours[w] += fixed.hoursWatched - file.hoursWatched;
    }
  }

  apply<R extends LiveMetricRow>(row: R): R {
    let out = row;
    if (row.level === "channel" && row.platform === "yt") {
      const perWindow = this.channels.get(row.platformUserId);
      if (!perWindow) return row;
      for (const w of LIVE_WINDOWS) {
        const fixed = perWindow[w];
        if (fixed) out = withFigures(out, w, fixed);
      }
      return out;
    }
    if (row.level === "creator") {
      const gains = this.contacts.get(String(row.contactId));
      if (!gains) return row;
      for (const w of LIVE_WINDOWS) {
        const fixed = creatorWindow(figures(row, w), gains[w]);
        if (!fixed) continue;
        out = withFigures(out, w, fixed);
        this.stats.creatorWindows[w]++;
      }
    }
    return out;
  }
}
