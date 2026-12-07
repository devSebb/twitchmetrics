import { describe, expect, it } from "vitest";
import type { Platform } from "@twitchmetrics/database";
import {
  aggregateCreatorRollups,
  aggregateShRollups,
  averageSessionAirtime,
  clipVodsToWindow,
  computeFollowerGain,
  combineViewerStats,
  completeDayWindow,
  daysBeforeRecent,
  extractSnapshotViewerStats,
  RECENT_LIVE_DAYS,
  rollupWindowStart,
  viewerMetricsFromExtended,
  vodIntervalsByDay,
  withRecentLiveTotals,
  type CreatorRollupDay,
  type ShRollupTotals,
} from "./streaming-stats";

describe("rollupWindowStart", () => {
  it("truncates to UTC midnight so @db.Date boundary days are included", () => {
    const now = new Date("2026-07-28T14:30:00.000Z");
    const start = rollupWindowStart(30, now);
    // A rollup dated exactly 30 days ago is stored as midnight UTC and must
    // satisfy `date >= start`.
    expect(start.toISOString()).toBe("2026-06-28T00:00:00.000Z");
    const boundaryRollupDate = new Date("2026-06-28T00:00:00.000Z");
    expect(boundaryRollupDate.getTime()).toBeGreaterThanOrEqual(
      start.getTime(),
    );
  });

  it("handles windows crossing midnight", () => {
    const now = new Date("2026-07-28T00:10:00.000Z");
    expect(rollupWindowStart(7, now).toISOString()).toBe(
      "2026-07-21T00:00:00.000Z",
    );
  });
});

describe("completeDayWindow", () => {
  it("is N whole days ending on the last complete day", () => {
    const window = completeDayWindow(30, new Date("2026-10-18T00:00:00Z"));
    expect(window.start.toISOString()).toBe("2026-09-19T00:00:00.000Z");
    expect(window.lastDay.toISOString()).toBe("2026-10-18T00:00:00.000Z");
    expect(window.end.toISOString()).toBe("2026-10-19T00:00:00.000Z");
  });

  it("truncates a last day given with a time of day", () => {
    const window = completeDayWindow(7, new Date("2026-10-18T13:45:00Z"));
    expect(window.start.toISOString()).toBe("2026-10-12T00:00:00.000Z");
    expect(window.lastDay.toISOString()).toBe("2026-10-18T00:00:00.000Z");
  });
});

describe("clipVodsToWindow", () => {
  const window = completeDayWindow(7, new Date("2026-10-18T00:00:00Z"));
  const vod = (startedAt: string, hours: number) => ({
    startedAt: new Date(startedAt),
    durationSeconds: hours * 3600,
  });

  it("keeps a VOD inside the window as is", () => {
    expect(clipVodsToWindow([vod("2026-10-15T18:00:00Z", 4)], window)).toEqual([
      vod("2026-10-15T18:00:00Z", 4),
    ]);
  });

  it("cuts a VOD that runs past the last midnight", () => {
    expect(clipVodsToWindow([vod("2026-10-18T22:00:00Z", 5)], window)).toEqual([
      vod("2026-10-18T22:00:00Z", 2),
    ]);
  });

  it("drops a VOD after the window", () => {
    expect(clipVodsToWindow([vod("2026-10-19T10:00:00Z", 3)], window)).toEqual(
      [],
    );
  });
});

describe("viewerMetricsFromExtended", () => {
  it("prefers PEAK_VIEWERS/AVG_VIEWERS and falls back to live count", () => {
    expect(
      viewerMetricsFromExtended({ PEAK_VIEWERS: 900, AVG_VIEWERS: 400 }),
    ).toEqual({ peak: 900, avg: 400 });
    expect(viewerMetricsFromExtended({ LIVE_VIEWER_COUNT: 250 })).toEqual({
      peak: 250,
      avg: 250,
    });
    expect(viewerMetricsFromExtended(null)).toEqual({ peak: null, avg: null });
  });
});

describe("extractSnapshotViewerStats", () => {
  it("takes the max peak and collects positive avg samples", () => {
    const stats = extractSnapshotViewerStats([
      {
        platform: "twitch",
        extendedMetrics: { PEAK_VIEWERS: 100, AVG_VIEWERS: 80 },
      },
      {
        platform: "twitch",
        extendedMetrics: { PEAK_VIEWERS: 300, AVG_VIEWERS: 120 },
      },
      { platform: "kick", extendedMetrics: { AVG_VIEWERS: 0 } },
      { platform: "youtube", extendedMetrics: null },
    ]);
    expect(stats.peak).toBe(300);
    expect(stats.peakPlatform).toBe("twitch");
    expect(stats.avgSamples).toEqual([80, 120]);
    expect(stats.platforms).toEqual(["twitch"]);
    expect(stats.avgPlatforms).toEqual(["twitch"]);
  });

  it("names the platform of the highest peak", () => {
    const stats = extractSnapshotViewerStats([
      { platform: "twitch", extendedMetrics: { PEAK_VIEWERS: 100 } },
      { platform: "kick", extendedMetrics: { PEAK_VIEWERS: 900 } },
    ]);
    expect(stats.peakPlatform).toBe("kick");
  });
});

describe("aggregateShRollups", () => {
  it("sums airtime, watch time, sessions and takes the max peak", () => {
    const totals = aggregateShRollups([
      {
        airtimeMinutes: 120,
        minutesWatched: 24_000n,
        sessionCount: 2,
        peakViewers: 500,
      },
      {
        airtimeMinutes: 60,
        minutesWatched: 3_000n,
        sessionCount: 1,
        peakViewers: null,
      },
    ]);
    expect(totals).toEqual({
      airtimeSeconds: 180 * 60,
      watchedAirtimeSeconds: 180 * 60,
      minutesWatched: 27_000,
      streamCount: 3,
      peak: 500,
      peakPlatform: null,
      airtimePlatforms: [],
      watchPlatforms: [],
    });
  });

  it("lists airtime/watch platforms and the peak platform from mapped rows", () => {
    const totals = aggregateShRollups([
      {
        airtimeMinutes: 240,
        minutesWatched: 50_000n,
        sessionCount: 1,
        peakViewers: 900,
        internalPlatform: "twitch",
      },
      {
        airtimeMinutes: 240,
        minutesWatched: 90_000n,
        sessionCount: 1,
        peakViewers: 1_500,
        internalPlatform: "youtube",
      },
      {
        airtimeMinutes: 30,
        minutesWatched: 0n,
        sessionCount: 1,
        peakViewers: null,
        internalPlatform: "kick",
      },
      {
        airtimeMinutes: 10,
        minutesWatched: 100n,
        sessionCount: 1,
        peakViewers: 5,
        internalPlatform: null,
      },
    ]);
    expect(totals.peakPlatform).toBe("youtube");
    expect(totals.airtimePlatforms).toEqual(["twitch", "youtube", "kick"]);
    expect(totals.watchPlatforms).toEqual(["twitch", "youtube"]);
  });
});

describe("combineViewerStats", () => {
  const shTotals = (
    overrides: Partial<ShRollupTotals> = {},
  ): ShRollupTotals => ({
    airtimeSeconds: 0,
    watchedAirtimeSeconds: 0,
    minutesWatched: 0,
    streamCount: 0,
    peak: null,
    peakPlatform: null,
    airtimePlatforms: [],
    watchPlatforms: [],
    ...overrides,
  });

  it("uses the watch-time-weighted SH average instead of a mean of means", () => {
    // 27,000 minutes watched over 180 minutes of airtime = 150 avg viewers.
    // An unweighted mix with the snapshot samples (80, 120) would distort it.
    const result = combineViewerStats(
      { peak: 300, avgSamples: [80, 120], avgPlatforms: ["twitch"] },
      shTotals({
        airtimeSeconds: 180 * 60,
        watchedAirtimeSeconds: 180 * 60,
        minutesWatched: 27_000,
        streamCount: 3,
        peak: 500,
        peakPlatform: "youtube",
        watchPlatforms: ["twitch", "youtube"],
      }),
    );
    expect(result.avgViewers).toBe(150);
    expect(result.peakViewers).toBe(500);
    expect(result.peakPlatform).toBe("youtube");
    expect(result.viewerPlatforms).toEqual(["twitch", "youtube"]);
  });

  it("keeps SH's peak even when one of our readings was higher", () => {
    const totals = shTotals({
      airtimeSeconds: 60 * 60,
      minutesWatched: 6_000,
      peak: 500,
      peakPlatform: "youtube",
    });

    // QA 2026-11: every number SH has comes from SH, so a snapshot reading
    // above SH's peak no longer replaces it.
    const result = combineViewerStats(
      { peak: 900, avgSamples: [], peakPlatform: "twitch" },
      totals,
    );
    expect(result.peakViewers).toBe(500);
    expect(result.peakPlatform).toBe("youtube");
  });

  it("falls back to the snapshot mean when SH has no airtime", () => {
    const result = combineViewerStats(
      {
        peak: 300,
        avgSamples: [80, 120],
        peakPlatform: "kick",
        avgPlatforms: ["kick"],
      },
      shTotals(),
    );
    expect(result.avgViewers).toBe(100);
    expect(result.peakViewers).toBe(300);
    expect(result.peakPlatform).toBe("kick");
    expect(result.viewerPlatforms).toEqual(["kick"]);
  });

  it("reports SH's platform whenever SH has a peak", () => {
    for (const snapshotPeak of [500, 800]) {
      expect(
        combineViewerStats(
          { peak: snapshotPeak, avgSamples: [], peakPlatform: "twitch" },
          shTotals({ peak: 500, peakPlatform: "youtube" }),
        ).peakPlatform,
      ).toBe("youtube");
    }
  });

  it("reports no peak platform when the inputs carry none", () => {
    expect(
      combineViewerStats({ peak: 300, avgSamples: [] }, null).peakPlatform,
    ).toBeNull();
  });

  it("handles snapshot-only and SH-only inputs", () => {
    expect(combineViewerStats({ peak: 300, avgSamples: [100] }, null)).toEqual({
      peakViewers: 300,
      avgViewers: 100,
      peakPlatform: null,
      viewerPlatforms: [],
    });
    expect(
      combineViewerStats(
        { peak: null, avgSamples: [] },
        shTotals({
          airtimeSeconds: 3600,
          watchedAirtimeSeconds: 3600,
          minutesWatched: 6_000,
          streamCount: 1,
          peak: 240,
        }),
      ),
    ).toEqual({
      peakViewers: 240,
      avgViewers: 100,
      peakPlatform: null,
      viewerPlatforms: [],
    });
    expect(combineViewerStats({ peak: null, avgSamples: [] }, null)).toEqual({
      peakViewers: null,
      avgViewers: null,
      peakPlatform: null,
      viewerPlatforms: [],
    });
  });
});

describe("vodIntervalsByDay", () => {
  it("splits a stream crossing midnight into one interval per UTC day", () => {
    const byDay = vodIntervalsByDay([
      {
        startedAt: new Date("2026-09-10T23:00:00.000Z"),
        durationSeconds: 7200,
      },
    ]);
    expect([...byDay.entries()]).toEqual([
      ["2026-09-10", [[1380, 1440]]],
      ["2026-09-11", [[0, 60]]],
    ]);
  });

  it("ignores zero-length VODs", () => {
    expect(
      vodIntervalsByDay([
        { startedAt: new Date("2026-09-10T10:00:00.000Z"), durationSeconds: 0 },
      ]).size,
    ).toBe(0);
  });
});

describe("averageSessionAirtime", () => {
  const span = (begin: string, end: string) => ({
    streamBeginsAt: new Date(begin),
    streamEndsAt: new Date(end),
  });
  // QA 2026-11-13, Rubius 7D: 6–12 Nov UTC.
  const week = completeDayWindow(7, new Date("2026-11-12T00:00:00Z"));

  it("averages whole streams that touch the window, like Stream Hatchet BI", () => {
    // Rubius's six Twitch sessions from SH's feed: three cross UTC midnight
    // and the first began the day before the window. Per-day blocks gave 8
    // and 4:06; BI shows 5 sessions (6 overlapping) and 6:42.
    const result = averageSessionAirtime(
      [
        span("2026-11-05T16:29:00Z", "2026-11-06T01:57:00Z"),
        span("2026-11-06T16:42:00Z", "2026-11-07T03:01:00Z"),
        span("2026-11-07T18:25:00Z", "2026-11-07T23:19:00Z"),
        span("2026-11-09T17:44:00Z", "2026-11-09T22:09:00Z"),
        span("2026-11-10T19:25:00Z", "2026-11-11T01:55:00Z"),
        span("2026-11-11T18:39:00Z", "2026-11-11T23:27:00Z"),
      ],
      week,
    );
    expect(result).toEqual({ sessions: 6, meanSeconds: 404 * 60 });
  });

  it("keeps a simulcast as two recorded streams; the mean barely moves", () => {
    const result = averageSessionAirtime(
      [
        span("2026-11-08T18:00:00Z", "2026-11-08T22:00:00Z"),
        span("2026-11-08T18:00:00Z", "2026-11-08T21:50:00Z"),
      ],
      week,
    );
    expect(result).toEqual({ sessions: 2, meanSeconds: 235 * 60 });
  });

  // BI lists a stream that is still live once per daily export, over its
  // last three days (Sessions tab, TheBurntPeanut 24/7, 2026-11-21).
  it("counts a 24/7 stream as one 72 h session per day, like BI", () => {
    // Live since April and still live after the window. The sessions of
    // 6 to 12 Nov end inside it, and those of 13 and 14 Nov began inside it
    // (11 and 12 Nov): nine. A YouTube stream is averaged once, at its
    // newest session (12-14 Nov, a minute short of 72 h).
    const result = averageSessionAirtime(
      [span("2026-04-08T00:00:00Z", "2026-11-14T23:59:00Z")],
      week,
    );
    expect(result).toEqual({ sessions: 9, meanSeconds: 72 * 3600 - 60 });
  });

  it("starts a long YouTube stream's sessions at its first export, two days in", () => {
    // Began 8 Nov 12:00, ended 12 Nov 06:00 (90 h). The raw files show such
    // a stream first on its third day (HotSpanish Vlogs, 2026-11-12): 60 h
    // (8 Nov 12:00 - 11 Nov), 72 h (9-11 Nov), 54 h (10 Nov - its end).
    const result = averageSessionAirtime(
      [span("2026-11-08T12:00:00Z", "2026-11-12T06:00:00Z")],
      week,
    );
    expect(result).toEqual({ sessions: 3, meanSeconds: 54 * 3600 });
  });

  // BI Viewership tab, 6 Nov - 5 Dec 2026, against Stream Hatchet's raw
  // daily files: a channel's own 24/7 stream next to its other streams.
  it("averages a YouTube stream once next to the channel's other streams (C5N)", () => {
    const month = completeDayWindow(30, new Date("2026-12-05T00:00:00Z"));
    const c5n = { platform: "yt", platformUserId: "UCFgk2Q2mVO1BklRQhSv6p0w" };
    const result = averageSessionAirtime(
      [
        {
          ...span("2026-04-08T00:00:00Z", "2026-12-05T23:59:00Z"),
          ...c5n,
          platformVideoId: "rZtTUCxpPuI",
        },
        {
          ...span("2026-11-15T00:24:00Z", "2026-11-15T04:10:00Z"),
          ...c5n,
          platformVideoId: "WyF-lYxtZ-k",
        },
        {
          ...span("2026-11-15T20:42:00Z", "2026-11-16T02:55:00Z"),
          ...c5n,
          platformVideoId: "gEOG-VOQDF4",
        },
      ],
      month,
    );
    // BI: 32 sessions, 27h19m. The mean of the 32 sessions was 67h48m.
    expect(result).toEqual({
      sessions: 32,
      meanSeconds: Math.round(((4319 + 226 + 373) * 60) / 3),
    });
  });

  it("keeps every session of a 24/7 channel of its own at 72 h (TheBurntPeanut)", () => {
    const month = completeDayWindow(30, new Date("2026-12-05T00:00:00Z"));
    const result = averageSessionAirtime(
      [
        {
          ...span("2026-04-08T00:00:00Z", "2026-12-05T23:59:00Z"),
          platform: "yt",
          platformUserId: "247-channel",
          platformVideoId: "9mje8irnVH0",
        },
        {
          ...span("2026-11-10T20:00:00Z", "2026-11-11T02:00:00Z"),
          platform: "twitch",
          platformUserId: "main",
          airtimeMinutes: 358,
        },
      ],
      month,
    );
    // 30 sessions of 4,319 min on the 24/7 channel, one of 358 on Twitch.
    expect(result).toEqual({
      sessions: 31,
      meanSeconds: Math.round(((30 * 4319 + 358) * 60) / 31),
    });
  });

  it("counts streams with the same times on one channel once (Lofi Girl, GMA)", () => {
    const month = completeDayWindow(30, new Date("2026-12-05T00:00:00Z"));
    const lofi = (video: string) => ({
      ...span("2026-04-08T00:00:00Z", "2026-12-05T23:59:00Z"),
      platform: "yt",
      platformUserId: "UCSJ4gkVC6NrvII8umztf0Ow",
      platformVideoId: video,
    });
    const twin = (video: string) => ({
      ...span("2026-11-20T10:00:00Z", "2026-11-20T10:30:00Z"),
      platform: "yt",
      platformUserId: "UCSJ4gkVC6NrvII8umztf0Ow",
      platformVideoId: video,
    });
    const result = averageSessionAirtime(
      [lofi("a"), lofi("b"), lofi("c"), twin("d"), twin("e")],
      month,
    );
    // One session a day for the three 24/7 streams, one for the twins.
    expect(result).toEqual({
      sessions: 31,
      meanSeconds: Math.round(((4319 + 30) * 60) / 2),
    });
  });

  it("uses the feed's airtime for a stream that is one session", () => {
    // Twitch's airtime runs 2 min under end - start (hasanabi's 12 h blocks).
    const result = averageSessionAirtime(
      [
        {
          ...span("2026-11-08T10:38:00Z", "2026-11-08T22:37:00Z"),
          platform: "twitch",
          airtimeMinutes: 717,
        },
      ],
      week,
    );
    expect(result).toEqual({ sessions: 1, meanSeconds: 717 * 60 });
  });

  it("keeps a Twitch 24/7 block of 72 h 01 m as one session", () => {
    const result = averageSessionAirtime(
      [span("2026-11-07T00:00:00Z", "2026-11-10T00:01:00Z")],
      week,
    );
    expect(result).toEqual({ sessions: 1, meanSeconds: 72 * 3600 + 60 });
  });

  // BI lists Trymacs's single 109 h Twitch stream (18-22 Nov) as two
  // sessions; the raw files cut it at 00:01 on the third midnight after its
  // start: 10:34 -> 21 Nov 00:01 and 00:02 -> 22 Nov 23:49.
  it("cuts a Twitch or Kick stream where the export closed it", () => {
    const month = completeDayWindow(30, new Date("2026-12-02T00:00:00Z"));
    for (const platform of ["twitch", "kick"]) {
      const result = averageSessionAirtime(
        [
          {
            ...span("2026-11-18T10:34:00Z", "2026-11-22T23:49:00Z"),
            platform,
          },
        ],
        month,
      );
      expect(result).toEqual({
        sessions: 2,
        meanSeconds: Math.round(((3687 + 2867) * 60) / 2),
      });
    }
  });

  it("cuts a Twitch stream under 73 h that crosses the export's end (Kai Cenat)", () => {
    // 18 Nov 13:02 -> 21 Nov 08:57, 68 h: two of BI's 32 sessions.
    const month = completeDayWindow(30, new Date("2026-12-05T00:00:00Z"));
    const result = averageSessionAirtime(
      [
        {
          ...span("2026-11-18T13:02:00Z", "2026-11-21T08:57:00Z"),
          platform: "twitch",
          airtimeMinutes: 4073,
        },
      ],
      month,
    );
    expect(result).toEqual({
      sessions: 2,
      meanSeconds: Math.round(((3539 + 535) * 60) / 2),
    });
  });

  it("still cuts a long YouTube stream into one session per export", () => {
    const result = averageSessionAirtime(
      [
        {
          ...span("2026-11-08T12:00:00Z", "2026-11-12T06:00:00Z"),
          platform: "yt",
        },
      ],
      week,
    );
    expect(result?.sessions).toBe(3);
  });

  it("keeps a Twitch stream up to 73 h as one session", () => {
    const result = averageSessionAirtime(
      [
        {
          ...span("2026-11-07T00:00:00Z", "2026-11-10T00:01:00Z"),
          platform: "twitch",
        },
      ],
      week,
    );
    expect(result).toEqual({ sessions: 1, meanSeconds: 72 * 3600 + 60 });
  });

  it("drops the daily sessions of a long stream that fall outside the window", () => {
    // Ended 3 Nov; its last session (1-3 Nov) is before the window.
    expect(
      averageSessionAirtime(
        [span("2026-10-01T00:00:00Z", "2026-11-03T12:00:00Z")],
        week,
      ),
    ).toBeNull();
  });

  it("ignores streams outside the window and empty spans", () => {
    expect(
      averageSessionAirtime(
        [
          span("2026-11-04T10:00:00Z", "2026-11-04T12:00:00Z"),
          span("2026-11-13T00:00:00Z", "2026-11-13T02:00:00Z"),
          span("2026-11-08T10:00:00Z", "2026-11-08T10:00:00Z"),
        ],
        week,
      ),
    ).toBeNull();
  });
});

describe("aggregateCreatorRollups", () => {
  const day = (over: Partial<CreatorRollupDay> = {}): CreatorRollupDay => ({
    date: new Date("2026-09-10T00:00:00.000Z"),
    uniqueAirtimeMinutes: 240,
    minutesWatched: 2_880_000n,
    streamBlocks: 1,
    platforms: ["twitch", "youtube"],
    intervals: [[600, 840]],
    peakViewers: 15_000,
    peakPlatform: "twitch",
    ...over,
  });

  it("reports the merged simulcast airtime, so the average is not halved", () => {
    // The QA fixture: 4 h simulcast, 2.4M + 480k watch minutes. Summing the
    // channel rows would give 480 min of airtime and avg 6,000.
    const totals = aggregateCreatorRollups([
      day({ minutesWatched: 2_880_000n }),
    ]);
    expect(totals.airtimeSeconds).toBe(240 * 60);
    expect(combineViewerStats({ peak: null, avgSamples: [] }, totals)).toEqual({
      peakViewers: 15_000,
      avgViewers: 12_000,
      peakPlatform: "twitch",
      viewerPlatforms: ["twitch", "youtube"],
    });
  });

  it("does not add VOD time on a day Stream Hatchet already covers Twitch", () => {
    const totals = aggregateCreatorRollups(
      [day()],
      [
        {
          startedAt: new Date("2026-09-10T10:00:00.000Z"),
          durationSeconds: 4 * 3600,
        },
      ],
    );
    expect(totals.airtimeSeconds).toBe(240 * 60);
    expect(totals.vodMinutesAdded).toBe(0);
  });

  it("unions VOD time with a non-Twitch day instead of adding it", () => {
    // YouTube 10:00-14:00 stored; the Twitch VOD runs 12:00-16:00, so only the
    // two non-overlapping hours are new.
    const totals = aggregateCreatorRollups(
      [day({ platforms: ["youtube"], intervals: [[600, 840]] })],
      [
        {
          startedAt: new Date("2026-09-10T12:00:00.000Z"),
          durationSeconds: 4 * 3600,
        },
      ],
    );
    expect(totals.airtimeSeconds).toBe(360 * 60);
    expect(totals.vodMinutesAdded).toBe(120);
    expect(totals.streamBlocks).toBe(1);
    expect(totals.airtimePlatforms).toContain("twitch");
  });

  it("averages viewers over Stream Hatchet's airtime only, not VOD-filled time", () => {
    // QA 2026-11, Rubius 30D: SH rows hold 6,876 min / 147.78M watched
    // (avg 21,492, BI 21,700); a 280-min VOD for a stream SH missed carries
    // no viewers. Dividing by all 7,156 min gave the 20.7K on the page.
    const totals = aggregateCreatorRollups(
      [
        day({
          date: new Date("2026-11-11T00:00:00.000Z"),
          uniqueAirtimeMinutes: 6_876,
          minutesWatched: 147_778_666n,
          intervals: [[0, 1440]],
        }),
      ],
      [
        {
          startedAt: new Date("2026-11-12T18:00:00.000Z"),
          durationSeconds: 280 * 60,
        },
      ],
    );
    expect(totals.airtimeSeconds).toBe(7_156 * 60);
    expect(totals.watchedAirtimeSeconds).toBe(6_876 * 60);
    expect(
      combineViewerStats({ peak: null, avgSamples: [] }, totals).avgViewers,
    ).toBe(21_492);
  });

  it("falls back to snapshot samples when only VOD time is known", () => {
    const totals = aggregateCreatorRollups(
      [],
      [
        {
          startedAt: new Date("2026-09-12T08:00:00.000Z"),
          durationSeconds: 2 * 3600,
        },
      ],
    );
    expect(totals.watchedAirtimeSeconds).toBe(0);
    expect(
      combineViewerStats({ peak: 90, avgSamples: [40, 60] }, totals).avgViewers,
    ).toBe(50);
  });

  it("counts a VOD-only day in full", () => {
    const totals = aggregateCreatorRollups(
      [],
      [
        {
          startedAt: new Date("2026-09-12T08:00:00.000Z"),
          durationSeconds: 2 * 3600,
        },
      ],
    );
    expect(totals.airtimeSeconds).toBe(120 * 60);
    expect(totals.streamBlocks).toBe(1);
    expect(totals.airtimePlatforms).toEqual(["twitch"]);
  });

  it("keeps the stored figure when intervals are missing", () => {
    const totals = aggregateCreatorRollups(
      [day({ platforms: ["youtube"], intervals: null })],
      [
        {
          startedAt: new Date("2026-09-10T12:00:00.000Z"),
          durationSeconds: 3600,
        },
      ],
    );
    expect(totals.airtimeSeconds).toBe(240 * 60);
    expect(totals.vodMinutesAdded).toBe(0);
  });

  it("sums watch time across days and keeps the highest peak", () => {
    const totals = aggregateCreatorRollups([
      day({ peakViewers: 9_000, peakPlatform: "youtube" }),
      day({
        date: new Date("2026-09-11T00:00:00.000Z"),
        uniqueAirtimeMinutes: 120,
        minutesWatched: 600_000n,
        peakViewers: 21_000,
        peakPlatform: "kick",
        platforms: ["kick"],
      }),
    ]);
    expect(totals.airtimeSeconds).toBe(360 * 60);
    expect(totals.minutesWatched).toBe(3_480_000);
    expect(totals.peak).toBe(21_000);
    expect(totals.peakPlatform).toBe("kick");
    expect(totals.streamCount).toBe(2);
  });
});

describe("computeFollowerGain", () => {
  // 30 whole days: Sep 25 – Oct 24 (end = Oct 25 00:00, exclusive).
  const window = completeDayWindow(30, new Date("2026-10-24T00:00:00Z"));
  const at = (iso: string) => new Date(iso);
  const twitch = (iso: string, count: number | null) => ({
    platform: "twitch" as const,
    snapshotAt: at(iso),
    followerCount: count === null ? null : BigInt(count),
  });

  it("measures a polled series from the reading before the window start", () => {
    const result = computeFollowerGain(
      [
        twitch("2026-09-24T18:00:00Z", 1_000),
        twitch("2026-10-05T18:00:00Z", 1_040),
        twitch("2026-10-24T18:00:00Z", 1_100),
      ],
      window,
    );
    expect(result).toEqual({ gain: 100, platforms: ["twitch"], since: null });
  });

  it("is unmeasurable with no reading in the window (change-only data)", () => {
    // One catalog reading months ago: "no new snapshot" is not "no change".
    expect(
      computeFollowerGain([twitch("2026-03-01T00:00:00Z", 1_000)], window),
    ).toEqual({ gain: null, platforms: [], since: null });
  });

  it("rejects a months-old baseline against a fresh change", () => {
    // Would credit seven months of growth to this window.
    expect(
      computeFollowerGain(
        [
          twitch("2026-03-01T00:00:00Z", 100),
          twitch("2026-10-20T00:00:00Z", 150),
        ],
        window,
      ),
    ).toEqual({ gain: null, platforms: [], since: null });
  });

  it("rejects an end reading too far before the window end", () => {
    expect(
      computeFollowerGain(
        [
          twitch("2026-09-24T00:00:00Z", 100),
          twitch("2026-10-10T00:00:00Z", 150),
        ],
        window,
      ).gain,
    ).toBeNull();
  });

  it("does not count readings after the window", () => {
    expect(
      computeFollowerGain(
        [
          twitch("2026-09-24T00:00:00Z", 100),
          twitch("2026-10-23T00:00:00Z", 120),
          twitch("2026-10-26T00:00:00Z", 999),
        ],
        window,
      ).gain,
    ).toBe(20);
  });

  it("measures an honest zero when polls confirm an unchanged count", () => {
    expect(
      computeFollowerGain(
        [
          twitch("2026-09-24T12:00:00Z", 500),
          twitch("2026-10-24T12:00:00Z", 500),
        ],
        window,
      ),
    ).toEqual({ gain: 0, platforms: ["twitch"], since: null });
  });

  it("skips null-count readings instead of reading them as 0", () => {
    expect(
      computeFollowerGain(
        [
          twitch("2026-09-24T12:00:00Z", 500),
          twitch("2026-10-24T06:00:00Z", 510),
          twitch("2026-10-24T12:00:00Z", null),
        ],
        window,
      ).gain,
    ).toBe(10);
  });

  it("sums measurable platforms and leaves out the rest", () => {
    const result = computeFollowerGain(
      [
        twitch("2026-09-24T12:00:00Z", 500),
        twitch("2026-10-24T12:00:00Z", 530),
        {
          platform: "youtube",
          snapshotAt: at("2026-09-20T00:00:00Z"),
          followerCount: 10_000n,
        },
        {
          platform: "youtube",
          snapshotAt: at("2026-10-23T00:00:00Z"),
          followerCount: 10_200n,
        },
        // Kick: only an old reading, not measurable.
        {
          platform: "kick",
          snapshotAt: at("2026-06-01T00:00:00Z"),
          followerCount: 300n,
        },
      ],
      window,
    );
    expect(result.gain).toBe(230);
    expect(result.platforms.sort()).toEqual(["twitch", "youtube"]);
  });

  it("tightens the tolerance on short windows", () => {
    const week = completeDayWindow(7, new Date("2026-10-24T00:00:00Z"));
    // Start reading 3 days before a 7-day window: over 25 % of it.
    expect(
      computeFollowerGain(
        [
          twitch("2026-10-15T00:00:00Z", 100),
          twitch("2026-10-24T12:00:00Z", 110),
        ],
        week,
      ).gain,
    ).toBeNull();
    expect(
      computeFollowerGain(
        [
          twitch("2026-10-17T12:00:00Z", 100),
          twitch("2026-10-24T12:00:00Z", 110),
        ],
        week,
      ).gain,
    ).toBe(10);
  });
});

describe("computeFollowerGain, partial (6M / 1Y)", () => {
  // 1Y: Oct 25, 2025 – Oct 24, 2026.
  const year = completeDayWindow(365, new Date("2026-10-24T00:00:00Z"));
  const reading = (
    platform: "twitch" | "youtube",
    iso: string,
    count: number,
  ) => ({ platform, snapshotAt: new Date(iso), followerCount: BigInt(count) });

  it("covers the tracked span and says where it starts", () => {
    const result = computeFollowerGain(
      [
        reading("twitch", "2026-04-22T06:00:00Z", 1_000),
        reading("twitch", "2026-07-01T06:00:00Z", 1_500),
        reading("twitch", "2026-10-24T06:00:00Z", 2_000),
      ],
      year,
      { partial: true },
    );
    expect(result).toEqual({
      gain: 1_000,
      platforms: ["twitch"],
      since: new Date("2026-04-22T06:00:00Z"),
    });
  });

  it("counts every platform from its own first reading", () => {
    const result = computeFollowerGain(
      [
        reading("twitch", "2026-04-22T06:00:00Z", 1_000),
        reading("twitch", "2026-07-19T00:00:00Z", 1_400),
        reading("twitch", "2026-10-24T06:00:00Z", 2_000),
        reading("youtube", "2026-07-19T06:00:00Z", 50_000),
        reading("youtube", "2026-10-24T06:00:00Z", 51_000),
      ],
      year,
      { partial: true },
    );
    // Twitch from Apr 22, not from YouTube's Jul 19 start: a late-tracked
    // platform must not cut months off another one's history.
    expect(result.gain).toBe(1_000 + 1_000);
    expect(result.platforms.sort()).toEqual(["twitch", "youtube"]);
    expect(result.since).toEqual(new Date("2026-04-22T06:00:00Z"));
  });

  it("counts a change-only platform from its one early reading", () => {
    const result = computeFollowerGain(
      [
        // Twitch: change-only, nothing between March and October.
        reading("twitch", "2026-03-01T00:00:00Z", 100),
        reading("twitch", "2026-10-24T00:00:00Z", 900),
        reading("youtube", "2026-06-01T00:00:00Z", 5_000),
        reading("youtube", "2026-10-23T00:00:00Z", 5_500),
      ],
      year,
      { partial: true },
    );
    // The March reading is a real count on that day, so 800 since then is
    // exact even with nothing in between.
    expect(result.gain).toBe(800 + 500);
    expect(result.platforms.sort()).toEqual(["twitch", "youtube"]);
    expect(result.since).toEqual(new Date("2026-03-01T00:00:00Z"));
  });

  it("drops a platform that joined too recently instead of blanking the tile", () => {
    // QA 2026-11: Caedrel's 6M. Twitch tracked since June; YouTube got its
    // single reading on Nov 9 when the channel was attached. The shared start
    // used to jump to Nov 9, leaving a 2-day span and a "—".
    const sixMonths = completeDayWindow(180, new Date("2026-11-11T00:00:00Z"));
    const result = computeFollowerGain(
      [
        reading("twitch", "2026-06-13T12:00:00Z", 1_500_000),
        reading("twitch", "2026-09-01T00:00:00Z", 1_650_000),
        reading("twitch", "2026-11-11T18:00:00Z", 1_796_392),
        reading("youtube", "2026-11-09T00:00:00Z", 663_000),
      ],
      sixMonths,
      { partial: true },
    );
    expect(result).toEqual({
      gain: 296_392,
      platforms: ["twitch"],
      since: new Date("2026-06-13T12:00:00Z"),
    });
  });

  it("keeps a late joiner that still spans 30 days", () => {
    const sixMonths = completeDayWindow(180, new Date("2026-11-11T00:00:00Z"));
    const result = computeFollowerGain(
      [
        reading("twitch", "2026-06-13T12:00:00Z", 1_000),
        reading("twitch", "2026-10-01T00:00:00Z", 1_400),
        reading("twitch", "2026-11-11T18:00:00Z", 2_000),
        reading("youtube", "2026-10-01T06:00:00Z", 50_000),
        reading("youtube", "2026-11-09T00:00:00Z", 51_000),
      ],
      sixMonths,
      { partial: true },
    );
    expect(result.gain).toBe(1_000 + 1_000);
    expect(result.platforms.sort()).toEqual(["twitch", "youtube"]);
    expect(result.since).toEqual(new Date("2026-06-13T12:00:00Z"));
  });

  it("is never smaller than a shorter period because social tracking started late", () => {
    // QA 2026-11, Caedrel 6M: Twitch since Jun 13, socials since Oct 1. The
    // shared start used to be Oct 1, which left 6M (117K) below 3M (133K).
    const sixMonths = completeDayWindow(180, new Date("2026-11-11T00:00:00Z"));
    const result = computeFollowerGain(
      [
        reading("twitch", "2026-06-13T12:00:00Z", 1_575_385),
        reading("twitch", "2026-10-01T00:00:00Z", 1_690_000),
        reading("twitch", "2026-11-11T18:00:00Z", 1_796_392),
        reading("youtube", "2026-10-01T00:00:00Z", 263_506),
        reading("youtube", "2026-11-09T00:00:00Z", 267_240),
      ],
      sixMonths,
      { partial: true },
    );
    expect(result.gain).toBe(221_007 + 3_734);
    expect(result.since).toEqual(new Date("2026-06-13T12:00:00Z"));
  });

  it("needs at least 30 days of tracking", () => {
    expect(
      computeFollowerGain(
        [
          reading("twitch", "2026-10-01T00:00:00Z", 100),
          reading("twitch", "2026-10-24T00:00:00Z", 150),
        ],
        year,
        { partial: true },
      ).gain,
    ).toBeNull();
  });

  it("needs a recent end reading", () => {
    expect(
      computeFollowerGain(
        [
          reading("twitch", "2026-04-22T00:00:00Z", 100),
          reading("twitch", "2026-08-01T00:00:00Z", 150),
        ],
        year,
        { partial: true },
      ).gain,
    ).toBeNull();
  });

  it("prefers the full window when a platform covers it", () => {
    const result = computeFollowerGain(
      [
        reading("twitch", "2025-10-20T00:00:00Z", 100),
        reading("twitch", "2026-10-24T00:00:00Z", 400),
        reading("youtube", "2026-07-19T00:00:00Z", 5_000),
        reading("youtube", "2026-10-24T00:00:00Z", 6_000),
      ],
      year,
      { partial: true },
    );
    expect(result).toEqual({ gain: 300, platforms: ["twitch"], since: null });
  });

  it("stays strict without the partial option", () => {
    expect(
      computeFollowerGain(
        [
          reading("twitch", "2026-04-22T06:00:00Z", 1_000),
          reading("twitch", "2026-10-24T06:00:00Z", 2_000),
        ],
        year,
      ).gain,
    ).toBeNull();
  });
});

describe("6M / 1Y totals with Stream Hatchet's newest 90 days", () => {
  const older = {
    airTimeSeconds: 100 * 3600,
    peakViewers: 50_000,
    avgViewers: 10_000,
    platforms: ["twitch"] as Platform[],
    airtimePlatforms: ["twitch"] as Platform[],
    viewerPlatforms: ["twitch"] as Platform[],
    peakPlatforms: ["twitch"] as Platform[],
  };
  const olderSh = {
    minutesWatched: 100 * 60 * 10_000,
    watchedAirtimeSeconds: 100 * 3600,
  };
  const recent = {
    airtimeMinutes: 300 * 60,
    hoursWatched: 300 * 20_000,
    avgViewers: 20_000,
    peakViewers: 134_348,
    platforms: ["kick", "twitch"] as Platform[],
  };

  it("cuts the newest 90 days off the window for our own rollups", () => {
    const window = completeDayWindow(180, new Date("2026-11-29T00:00:00Z"));
    const before = daysBeforeRecent(window, RECENT_LIVE_DAYS);
    expect(before.start).toEqual(window.start);
    expect(before.end.toISOString()).toBe("2026-09-01T00:00:00.000Z");
    expect(before.lastDay.toISOString()).toBe("2026-08-31T00:00:00.000Z");
  });

  it("adds airtime, keeps the higher peak and averages over all airtime", () => {
    const totals = withRecentLiveTotals(older, olderSh, recent);
    expect(totals.airTimeSeconds).toBe(400 * 3600);
    expect(totals.peakViewers).toBe(134_348);
    expect(totals.peakCombined).toBe(true);
    // (100 h x 10,000 + 300 h x 20,000) / 400 h
    expect(totals.avgViewers).toBe(17_500);
    expect(totals.platforms.sort()).toEqual(["kick", "twitch"]);
  });

  it("keeps an older, higher peak as a single-platform peak", () => {
    const totals = withRecentLiveTotals(
      { ...older, peakViewers: 200_000 },
      olderSh,
      recent,
    );
    expect(totals.peakViewers).toBe(200_000);
    expect(totals.peakCombined).toBe(false);
    expect(totals.peakPlatforms).toEqual(["twitch"]);
  });

  it("equals Stream Hatchet's 90 days when we hold nothing older", () => {
    const totals = withRecentLiveTotals(
      {
        airTimeSeconds: null,
        peakViewers: null,
        avgViewers: null,
        platforms: [],
        airtimePlatforms: [],
        viewerPlatforms: [],
        peakPlatforms: [],
      },
      null,
      recent,
    );
    expect(totals.airTimeSeconds).toBe(300 * 3600);
    expect(totals.peakViewers).toBe(134_348);
    expect(totals.avgViewers).toBe(20_000);
  });
});
