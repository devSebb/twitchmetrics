import { describe, expect, it } from "vitest";
import {
  applyGameFile,
  type DayPeaks,
  type GameFileSlot,
  type GameFileSlots,
  buildGameGrid,
  buildGameSeries,
  columnTotals,
  dailyAverageKey,
  fillOutageDays,
  outageDays,
  slotTotals,
  summarizeGameSeries,
  trimGameSeries,
  windowSince,
  SLOT_MS,
  type GameSeries,
  type SeriesPlatform,
  type SeriesReading,
} from "./game-viewer-series";

/**
 * The game page's header and charts read one series (QA 2026-11: they used
 * to read three sources that disagreed, and the charts were Twitch only).
 */

const T0 = Date.parse("2026-11-20T00:00:00Z");
const slot = (index: number) => new Date(T0 + index * SLOT_MS);

function reading(
  platform: SeriesPlatform,
  live: boolean,
  index: number,
  viewers: number,
  channels: number | null = 10,
): SeriesReading {
  return { platform, live, at: slot(index), viewers, channels };
}

const build = (
  readings: SeriesReading[],
  options: { slots?: number; allGames?: number[]; topGames?: number[] } = {},
) =>
  buildGameSeries({
    readings,
    allGamesSlots: new Set(
      (options.allGames ?? []).map((i) => slot(i).getTime()),
    ),
    topGamesSlots: new Set(
      (options.topGames ?? []).map((i) => slot(i).getTime()),
    ),
    since: slot(0),
    until: slot((options.slots ?? 4) - 1),
  });

describe("buildGameSeries", () => {
  it("takes Stream Hatchet's reading over the platform's own", () => {
    const series = build([
      reading("twitch", false, 0, 100, 5),
      reading("twitch", true, 0, 104, 9),
    ]);
    expect(series.viewers.twitch?.[0]).toBe(104);
    expect(series.channels.twitch?.[0]).toBe(9);
  });

  it("falls back to the platform's own reading when Stream Hatchet has none", () => {
    const series = build([
      reading("twitch", true, 0, 104),
      reading("twitch", false, 1, 98),
      reading("twitch", true, 2, 110),
    ]);
    expect(series.viewers.twitch).toEqual([104, 98, 110, 110]);
  });

  it("leaves out an API channel count that sits at the API's limit", () => {
    const series = build([
      reading("twitch", false, 0, 250_000, 4_962),
      reading("kick", false, 0, 9_000, 100),
      reading("kick", false, 2, 9_000, 99),
    ]);
    expect(series.viewers.twitch?.[0]).toBe(250_000);
    expect(series.channels.twitch).toBeUndefined();
    expect(series.channels.kick).toEqual([null, null, 99, 99]);
  });

  it("takes channels from the slot before when the API's count is capped", () => {
    // Stream Hatchet read hourly, Kick's API on the hours between.
    const series = build([
      reading("kick", true, 0, 9_100, 330),
      reading("kick", false, 1, 9_000, 100),
      reading("kick", true, 2, 9_300, 340),
    ]);
    expect(series.viewers.kick).toEqual([9_100, 9_000, 9_300, 9_300]);
    expect(series.channels.kick).toEqual([330, 330, 340, 340]);
  });

  it("carries a reading for up to an hour", () => {
    // Kick's API is read hourly, and the next reading can land a slot late.
    const series = build(
      [reading("kick", false, 0, 500), reading("kick", false, 5, 700)],
      { slots: 6 },
    );
    expect(series.viewers.kick).toEqual([500, 500, 500, null, null, 700]);
  });

  it("reads the slot before the window for the first carry", () => {
    const series = build([
      reading("kick", false, -1, 500),
      reading("twitch", false, 0, 90),
    ]);
    expect(series.viewers.kick?.[0]).toBe(500);
  });

  it("counts a missing platform as nobody watching when the call kept every game", () => {
    const series = build([reading("twitch", false, 0, 90)], {
      slots: 1,
      allGames: [0],
    });
    expect(series.viewers).toEqual({ twitch: [90], kick: [0], youtube: [0] });
  });

  it("keeps the platform's own reading over that zero", () => {
    // Stream Hatchet spells the game differently and never lists it.
    const series = build(
      [
        reading("twitch", false, 0, 90),
        reading("kick", false, 0, 40),
        reading("twitch", false, 1, 95),
      ],
      { slots: 2, allGames: [0, 1] },
    );
    expect(series.viewers.twitch).toEqual([90, 95]);
    expect(series.viewers.kick).toEqual([40, 40]);
  });

  it("leaves a platform unknown when the call didn't keep every game", () => {
    const series = build([reading("twitch", false, 0, 90)], { slots: 1 });
    expect(series.viewers).toEqual({ twitch: [90] });
  });

  describe("calls that kept the 100 biggest games only", () => {
    const topGames = [0, 2, 4, 6];

    it("keeps the readings of a game listed in most of them", () => {
      const series = build(
        [
          reading("youtube", true, 0, 20_000),
          reading("youtube", true, 2, 22_000),
          reading("youtube", true, 6, 21_000),
        ],
        { slots: 8, topGames },
      );
      expect(series.viewers.youtube?.[0]).toBe(20_000);
    });

    it("leaves out a game listed only at its spikes, until every game is kept", () => {
      const series = build(
        [
          reading("twitch", false, 0, 600),
          reading("youtube", true, 2, 4_500),
          reading("twitch", false, 7, 650),
          reading("youtube", true, 7, 40),
        ],
        { slots: 8, topGames, allGames: [7] },
      );
      expect(series.viewers.youtube).toEqual([
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        40,
      ]);
    });
  });

  it("starts at the first slot with a reading and has every slot after it", () => {
    const series = build(
      [reading("twitch", false, 3, 90), reading("twitch", false, 7, 80)],
      { slots: 8 },
    );
    expect(series.slots).toEqual(
      [3, 4, 5, 6, 7].map((i) => slot(i).toISOString()),
    );
    expect(series.viewers.twitch).toEqual([90, 90, 90, null, 80]);
  });

  it("keeps the later of two readings in one slot", () => {
    const series = build([
      {
        platform: "twitch",
        live: false,
        at: new Date(T0 + 60_000),
        viewers: 10,
        channels: 1,
      },
      {
        platform: "twitch",
        live: false,
        at: new Date(T0 + 120_000),
        viewers: 12,
        channels: 1,
      },
    ]);
    expect(series.viewers.twitch?.[0]).toBe(12);
  });
});

describe("summarizeGameSeries", () => {
  const DAY_SLOTS = 48;
  const flat = (value: number | null, count: number) =>
    new Array<number | null>(count).fill(value);
  const seriesOf = (
    viewers: GameSeries["viewers"],
    channels: GameSeries["channels"] = {},
  ): GameSeries => {
    const count = Object.values(viewers)[0]!.length;
    return {
      slots: Array.from({ length: count }, (_, i) => slot(i).toISOString()),
      viewers,
      channels,
    };
  };

  it("averages each platform and adds the averages up", () => {
    const summary = summarizeGameSeries(
      seriesOf(
        { twitch: [100, 200], kick: [10, 30], youtube: [null, 40] },
        { twitch: [4, 6] },
      ),
    );
    expect(summary.avgViewers.rows.map((row) => row.value)).toEqual([
      150, 20, 40,
    ]);
    expect(summary.avgViewers.total).toBe(210);
    expect(summary.avgChannels).toEqual({
      rows: [{ platform: "twitch", value: 5, since: null }],
      total: 5,
    });
  });

  it("totals the peak as the highest combined moment, not the sum of peaks", () => {
    const summary = summarizeGameSeries(
      seriesOf({ twitch: [900, 100], youtube: [50, 700] }),
    );
    expect(summary.peakViewers24h.rows.map((row) => row.value)).toEqual([
      900, 700,
    ]);
    expect(summary.peakViewers24h.total).toBe(950);
  });

  it("looks for the 24-hour peak in the last day only", () => {
    const summary = summarizeGameSeries(
      seriesOf({
        twitch: [5_000, ...flat(100, DAY_SLOTS - 1), 300],
      }),
    );
    expect(summary.peakViewers24h.total).toBe(300);
    expect(summary.peakViewers).toBe(5_000);
  });

  describe("the last 24 hours by time", () => {
    const DAY_MS = DAY_SLOTS * SLOT_MS;
    // The window a period's chart loads, by the route's rule.
    const windowOf = (
      readings: SeriesReading[],
      until: Date,
      periodMs: number,
    ) =>
      buildGameSeries({
        readings,
        since: windowSince(until, periodMs),
        until,
      });
    // One Twitch reading in every slot, so nothing is carried.
    const everySlot = (
      from: number,
      to: number,
      peaks: Record<number, number>,
    ) =>
      Array.from({ length: to - from + 1 }, (_, i) =>
        reading("twitch", false, from + i, peaks[from + i] ?? 100),
      );

    it("leaves out the slot that starts exactly 24 hours before the end", () => {
      // CS2, QA 2026-12-14: header 617,052, the 24h chart "peak 1,626,317".
      const until = slot(96);
      const readings = everySlot(40, 96, { 48: 1_626_317, 70: 617_052 });
      const day = windowOf(readings, until, DAY_MS);
      expect(day.slots).toHaveLength(DAY_SLOTS);
      expect(day.slots[0]).toBe(slot(49).toISOString());
      const chart = summarizeGameSeries(day);
      expect(chart.peakViewers24h.total).toBe(617_052);
      expect(chart.peakViewers).toBe(617_052);
      // The header reads the 7d window: the same 24 hours, and the week's
      // peak is still the week's.
      const header = summarizeGameSeries(windowOf(readings, until, 7 * DAY_MS));
      expect(header.peakViewers24h.total).toBe(617_052);
      expect(header.peakViewers).toBe(1_626_317);
    });

    it("does the same for an end between two slots", () => {
      // The end minus 24 hours is 7 minutes into slot 48: its reading is
      // older than that, and slot 49 is the first inside.
      const until = new Date(slot(96).getTime() + 7 * 60_000);
      const readings = everySlot(40, 96, { 48: 9_000, 49: 7_000 });
      const day = windowOf(readings, until, DAY_MS);
      expect(day.slots).toHaveLength(DAY_SLOTS);
      expect(day.slots[0]).toBe(slot(49).toISOString());
      expect(day.slots.at(-1)).toBe(slot(96).toISOString());
      const chart = summarizeGameSeries(day);
      expect(chart.peakViewers24h.total).toBe(7_000);
      expect(chart.peakViewers).toBe(7_000);
      const header = summarizeGameSeries(windowOf(readings, until, 7 * DAY_MS));
      expect(header.peakViewers24h.total).toBe(7_000);
      expect(header.peakViewers).toBe(9_000);
    });

    it("doesn't reach further back when the last slots have no value", () => {
      // Readings stop at slot 91 and are carried to 93; 94 to 96 are empty
      // and trimmed. Counted in slots, the last 48 would start at slot 46.
      const until = slot(96);
      const series = buildGameSeries({
        readings: everySlot(40, 91, { 47: 5_000, 60: 300 }),
        since: slot(0),
        until,
      });
      expect(series.slots.at(-1)).toBe(slot(93).toISOString());
      const summary = summarizeGameSeries(series);
      expect(summary.peakViewers24h.total).toBe(300);
      expect(summary.peakViewers24h.rows.map((row) => row.value)).toEqual([
        300,
      ]);
      expect(summary.peakViewers).toBe(5_000);
      expect(series.until).toBe(until.toISOString());
    });
  });

  it("says since when for a platform that starts more than a day in", () => {
    const summary = summarizeGameSeries(
      seriesOf({
        twitch: flat(100, DAY_SLOTS * 3),
        kick: [...flat(null, 10), ...flat(20, DAY_SLOTS * 3 - 10)],
        youtube: [...flat(null, DAY_SLOTS * 2), ...flat(60, DAY_SLOTS)],
      }),
    );
    expect(summary.avgViewers.rows.map((row) => row.since)).toEqual([
      null,
      null,
      slot(DAY_SLOTS * 2).toISOString(),
    ]);
  });
});

describe("windowSince", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  // The window's first slot: the one `since` falls in.
  const firstSlot = (since: Date) =>
    new Date(Math.floor(since.getTime() / SLOT_MS) * SLOT_MS).toISOString();

  it("starts a 24h window at the first slot after the end minus 24 hours", () => {
    const aligned = windowSince(new Date("2026-12-14T15:00:00Z"), DAY_MS);
    expect(aligned.toISOString()).toBe("2026-12-13T15:30:00.000Z");
    const unaligned = windowSince(new Date("2026-12-14T15:07:00Z"), DAY_MS);
    expect(unaligned.toISOString()).toBe("2026-12-13T15:37:00.000Z");
    expect(firstSlot(unaligned)).toBe("2026-12-13T15:30:00.000Z");
    expect(
      firstSlot(windowSince(new Date("2026-12-14T15:20:00Z"), DAY_MS)),
    ).toBe("2026-12-13T15:30:00.000Z");
  });

  it("starts the 7d and 30d windows one slot after the end minus the period", () => {
    for (const until of ["2026-12-14T15:00:00Z", "2026-12-14T15:07:00Z"]) {
      for (const days of [7, 30]) {
        expect(windowSince(new Date(until), days * DAY_MS).getTime()).toBe(
          Date.parse(until) - days * DAY_MS + SLOT_MS,
        );
      }
    }
  });

  // QA: a period's window held one half hour more than the period. The value
  // at `expired` must count nowhere; the first and last slots must count.
  const periods = [
    {
      name: "24h",
      days: 1,
      count: 48,
      expired: "2026-11-11T23:30:00.000Z",
      first: "2026-11-12T00:00:00.000Z",
      average: 127, // (700 + 800 + 46 * 100) / 48
    },
    {
      name: "7d",
      days: 7,
      count: 336,
      expired: "2026-11-05T23:30:00.000Z",
      first: "2026-11-06T00:00:00.000Z",
      average: 104, // (700 + 800 + 334 * 100) / 336
    },
    {
      name: "30d",
      days: 30,
      count: 1_440,
      expired: "2026-10-13T23:30:00.000Z",
      first: "2026-10-14T00:00:00.000Z",
      average: 101, // (700 + 800 + 1438 * 100) / 1440
    },
  ];
  const ends = ["2026-11-12T23:30:00.000Z", "2026-11-12T23:37:00.000Z"];
  const last = "2026-11-12T23:30:00.000Z";

  describe.each(periods)("a $name window", (period) => {
    it.each(ends)("holds exactly its period's slots, ending %s", (end) => {
      const until = new Date(end);
      const readings: SeriesReading[] = [];
      for (
        let time = Date.parse(period.expired) - 4 * SLOT_MS;
        time <= Date.parse(last);
        time += SLOT_MS
      ) {
        const iso = new Date(time).toISOString();
        readings.push({
          platform: "twitch",
          live: false,
          at: new Date(time),
          viewers:
            iso === period.expired
              ? 9_000_000
              : iso === period.first
                ? 700
                : iso === last
                  ? 800
                  : 100,
          channels: 1,
        });
      }

      const series = buildGameSeries({
        readings,
        since: windowSince(until, period.days * DAY_MS),
        until,
      });
      const summary = summarizeGameSeries(series);

      expect(series.slots).toHaveLength(period.count);
      expect(series.slots[0]).toBe(period.first);
      expect(series.slots.at(-1)).toBe(last);
      expect(series.viewers.twitch?.[0]).toBe(700);
      expect(series.viewers.twitch?.at(-1)).toBe(800);
      expect(summary.peakViewers).toBe(800);
      expect(summary.avgViewers.total).toBe(period.average);
    });

    it("leaves the expired slot of the per-minute file out", () => {
      const until = new Date(last);
      const fileSlot = (viewers: number): GameFileSlot => ({
        viewers,
        channels: 1,
        peak: viewers,
        liveMinutes: 30,
      });
      // The file alone, with no reading of ours: the two edges of the window
      // and the slot before it.
      const values: [string, number][] = [
        [period.expired, 9_000_000],
        [period.first, 700],
        [last, 800],
      ];
      const series = trimGameSeries(
        applyGameFile(
          buildGameGrid({
            readings: [],
            since: windowSince(until, period.days * DAY_MS),
            until,
          }),
          {
            platforms: {
              twitch: new Map(
                values.map(([iso, value]) => [
                  Date.parse(iso),
                  fileSlot(value),
                ]),
              ),
            },
            peakTotals: new Map(
              values.map(([iso, value]) => [Date.parse(iso), value]),
            ),
          },
        ),
      );
      const summary = summarizeGameSeries(series);

      expect(series.slots).toHaveLength(period.count);
      expect(series.slots[0]).toBe(period.first);
      expect(series.slots.at(-1)).toBe(last);
      expect(summary.peakViewers).toBe(800);
      expect(summary.avgViewers.total).toBe(750);
    });
  });
});

describe("the grid, the file, then the trim", () => {
  // Three whole UTC days, and the order the loader works in: the trim comes
  // after the file, so what only the file knows is not cut off.
  const DAY_SLOTS = 48;
  const loaded = (readings: SeriesReading[], file: GameFileSlots) =>
    trimGameSeries(
      applyGameFile(
        buildGameGrid({
          readings,
          since: slot(0),
          until: slot(3 * DAY_SLOTS - 1),
        }),
        file,
      ),
    );
  const secondDay = Array.from({ length: DAY_SLOTS }, (_, i) =>
    slot(DAY_SLOTS + i),
  );
  const fileSlot = (viewers: number, peak: number): GameFileSlot => ({
    viewers,
    channels: 8,
    peak,
    liveMinutes: 30,
  });
  const noFile = { platforms: {}, peakTotals: new Map<number, number>() };

  it("keeps a day that is in the per-minute file only", () => {
    const series = loaded([], {
      platforms: {
        twitch: new Map(
          secondDay.map((start) => [start.getTime(), fileSlot(100, 300)]),
        ),
      },
      peakTotals: new Map(secondDay.map((start) => [start.getTime(), 300])),
    });
    expect(series.slots).toEqual(secondDay.map((start) => start.toISOString()));
    expect(series.viewers).toEqual({ twitch: secondDay.map(() => 100) });
    expect(series.channels).toEqual({ twitch: secondDay.map(() => 8) });
    expect(series.peaks?.twitch).toEqual(secondDay.map(() => 300));
    expect(series.peakTotals).toEqual(secondDay.map(() => 300));
    const summary = summarizeGameSeries(series);
    expect(summary.avgViewers.total).toBe(100);
    expect(summary.peakViewers).toBe(300);
  });

  it("keeps a quiet day that is in the daily file only", () => {
    const series = loaded([], {
      ...noFile,
      days: {
        kick: new Map([[secondDay[0]!.getTime(), { watched: 600, live: 60 }]]),
      },
    });
    expect(series.slots).toEqual(secondDay.map((start) => start.toISOString()));
    expect(series.dayTotals).toEqual({
      kick: { "2026-11-21": { watched: 600, live: 60 } },
    });
    expect(series.viewers).toEqual({});
    expect(summarizeGameSeries(series).avgViewers.total).toBe(10);
    expect(summarizeGameSeries(series).avgViewers.rows).toEqual([
      { platform: "kick", value: 10, since: null },
    ]);
  });

  it("is empty when neither the readings nor the file have anything", () => {
    const series = loaded([], noFile);
    expect(series.slots).toEqual([]);
    expect(series.viewers).toEqual({});
    expect(series.channels).toEqual({});
    expect(summarizeGameSeries(series)).toEqual({
      avgViewers: { rows: [], total: 0 },
      avgChannels: { rows: [], total: 0 },
      peakViewers24h: { rows: [], total: 0 },
      peakViewers: 0,
    });
  });

  it("keeps the file's slots before the first and after the last reading", () => {
    // Twitch is read in slots 10 to 20 (and carried to 22); the per-minute
    // file has Kick in slot 5 and in slot 30 only.
    const readings = Array.from({ length: 11 }, (_, i) =>
      reading("twitch", false, 10 + i, 90),
    );
    const series = loaded(readings, {
      platforms: {
        kick: new Map([
          [slot(5).getTime(), fileSlot(40, 70)],
          [slot(30).getTime(), fileSlot(20, 25)],
        ]),
      },
      peakTotals: new Map([
        [slot(5).getTime(), 70],
        [slot(30).getTime(), 25],
      ]),
    });
    expect(series.slots[0]).toBe(slot(5).toISOString());
    expect(series.slots.at(-1)).toBe(slot(30).toISOString());
    expect(series.viewers.kick?.[0]).toBe(40);
    expect(series.viewers.kick?.at(-1)).toBe(20);
    expect(series.peaks?.kick?.[0]).toBe(70);
    expect(series.viewers.twitch?.[5]).toBe(90);
    expect(series.viewers.twitch?.[0]).toBeNull();
  });

  it("trims to the readings as before when the file has nothing", () => {
    const readings = [
      reading("twitch", false, 3, 90),
      reading("twitch", false, 7, 80),
    ];
    const input = { readings, since: slot(0), until: slot(3 * DAY_SLOTS - 1) };
    expect(loaded(readings, noFile)).toEqual(buildGameSeries(input));
    expect(buildGameGrid(input).slots).toHaveLength(3 * DAY_SLOTS);
    // The last reading is carried for two slots.
    expect(buildGameSeries(input).slots).toEqual(
      [3, 4, 5, 6, 7, 8, 9].map((i) => slot(i).toISOString()),
    );
  });
});

describe("outage days", () => {
  // Two UTC days of 4 slots each, to keep the fixtures readable.
  const slots = [
    "2026-11-17T00:00:00.000Z",
    "2026-11-17T06:00:00.000Z",
    "2026-11-17T12:00:00.000Z",
    "2026-11-17T18:00:00.000Z",
    "2026-11-18T00:00:00.000Z",
    "2026-11-18T06:00:00.000Z",
    "2026-11-18T12:00:00.000Z",
    "2026-11-18T18:00:00.000Z",
  ];
  const series: GameSeries = {
    slots,
    viewers: {
      twitch: [100, 110, 120, 130, 140, null, null, null],
      kick: [10, 10, 10, 10, null, null, null, 30],
    },
    channels: { twitch: [5, 5, 5, 5, 6, null, null, null] },
  };
  const daily = new Map([
    [dailyAverageKey("twitch", "2026-11-18"), 90],
    [dailyAverageKey("kick", "2026-11-18"), 20],
    [dailyAverageKey("youtube", "2026-11-18"), 50],
  ]);

  it("finds the days most Twitch slots are empty", () => {
    expect(outageDays(series)).toEqual(["2026-11-18"]);
  });

  it("ignores one missed run", () => {
    expect(
      outageDays({
        ...series,
        viewers: { twitch: [100, 110, 120, 130, 140, null, 150, 160] },
      }),
    ).toEqual([]);
  });

  it("sets the empty viewer slots to the day's average and keeps readings", () => {
    const filled = fillOutageDays(series, ["2026-11-18"], daily);
    expect(filled.viewers.twitch).toEqual([
      100, 110, 120, 130, 140, 90, 90, 90,
    ]);
    expect(filled.viewers.kick).toEqual([10, 10, 10, 10, 20, 20, 20, 30]);
    expect(filled.estimated).toEqual({
      twitch: [[5, 7]],
      kick: [[4, 6]],
    });
  });

  it("leaves channels and platforms we weren't reading alone", () => {
    const filled = fillOutageDays(series, ["2026-11-18"], daily);
    expect(filled.channels).toEqual(series.channels);
    expect(filled.viewers.youtube).toBeUndefined();
  });

  it("returns the series as it was when the daily data has nothing", () => {
    expect(fillOutageDays(series, ["2026-11-18"], new Map())).toBe(series);
  });

  it("counts filled slots in the average but not in the peaks", () => {
    const filled = fillOutageDays(
      { ...series, viewers: { twitch: series.viewers.twitch! } },
      ["2026-11-18"],
      new Map([[dailyAverageKey("twitch", "2026-11-18"), 900]]),
    );
    const summary = summarizeGameSeries(filled);
    expect(summary.avgViewers.total).toBe(
      Math.round((100 + 110 + 120 + 130 + 140 + 900 * 3) / 8),
    );
    expect(summary.peakViewers).toBe(140);
    expect(summary.peakViewers24h.total).toBe(140);
  });

  it("keeps a reading in the peak when another platform's slot is filled", () => {
    const summary = summarizeGameSeries(
      fillOutageDays(series, ["2026-11-18"], daily),
    );
    // 140 on Twitch at a slot where Kick holds its daily average of 20.
    expect(summary.peakViewers).toBe(140);
  });
});

describe("columnTotals", () => {
  it("adds the platforms that have a value and stays empty when none has", () => {
    expect(
      columnTotals({ twitch: [1, null, null], kick: [2, 5, null] }, 3),
    ).toEqual([3, 5, null]);
  });
});

describe("slotTotals", () => {
  const at = (index: number) => slot(index);
  const row = (
    platform: SeriesPlatform,
    source: string,
    index: number,
    viewers: number,
    channels: number | null,
  ) => ({ platform, source, bucketStartedAt: at(index), viewers, channels });

  it("adds Kick and YouTube to Twitch", () => {
    expect(
      slotTotals({ viewers: 1_000, channels: 50 }, [
        row("kick", "streamhatchet_live", 2, 300, 20),
        row("youtube", "streamhatchet_live", 2, 200, 5),
      ]),
    ).toEqual({
      kickViewers: 300,
      kickChannels: 20,
      youtubeViewers: 200,
      youtubeChannels: 5,
      totalViewers: 1_500,
      totalChannels: 75,
    });
  });

  it("takes Stream Hatchet's reading over a newer one from the API", () => {
    const totals = slotTotals({ viewers: 250_000, channels: 4_962 }, [
      row("twitch", "streamhatchet_live", 1, 262_000, 12_300),
      row("kick", "streamhatchet_live", 1, 9_000, 330),
      row("kick", "kick_api", 2, 8_800, 100),
    ]);
    expect(totals.totalViewers).toBe(271_000);
    expect(totals.totalChannels).toBe(12_630);
    expect(totals.kickChannels).toBe(330);
  });

  it("is Twitch's own reading when nothing else was read", () => {
    expect(slotTotals({ viewers: 80, channels: 3 }, [])).toMatchObject({
      totalViewers: 80,
      totalChannels: 3,
    });
  });
});

describe("applyGameFile", () => {
  // Three slots; the file covers the first two for Twitch only.
  const series = {
    slots: [0, 1, 2].map((index) => slot(index).toISOString()),
    viewers: { twitch: [100, 100, 100], youtube: [10, 10, 10] },
    channels: { twitch: [5, 5, 5], youtube: [1, 1, 1] },
  };
  const fileSlot = (
    viewers: number,
    peak: number,
    liveMinutes = 30,
  ): GameFileSlot => ({
    viewers,
    channels: 8,
    peak,
    liveMinutes,
  });
  const file = {
    platforms: {
      twitch: new Map([
        [slot(0).getTime(), fileSlot(120.4, 300)],
        [slot(1).getTime(), fileSlot(80, 90)],
      ]),
    },
    peakTotals: new Map([
      [slot(0).getTime(), 300],
      [slot(1).getTime(), 90],
    ]),
  };
  // A day's peak in the daily file from one spelling of the game, with its
  // time or without.
  const timedPeak = (peak: number, at: number): DayPeaks => ({
    timed: [{ peak, at }],
    untimed: null,
  });
  const untimedPeak = (peak: number): DayPeaks => ({
    timed: [],
    untimed: peak,
  });

  it("takes the file's slots and keeps readings where it has none", () => {
    const applied = applyGameFile(series, file);
    expect(applied.viewers.twitch).toEqual([120, 80, 100]);
    expect(applied.channels.twitch).toEqual([8, 8, 5]);
    expect(applied.viewers.youtube).toEqual([10, 10, 10]);
    expect(applied.peaks?.twitch).toEqual([300, 90, null]);
    expect(applied.peakTotals).toEqual([300, 90, null]);
  });

  it("returns the series untouched when the file covers nothing", () => {
    const none = { platforms: {}, peakTotals: new Map<number, number>() };
    expect(applyGameFile(series, none)).toBe(series);
  });

  it("averages from the slot means, peaks from the highest minute", () => {
    const summary = summarizeGameSeries(applyGameFile(series, file));
    const twitch = summary.avgViewers.rows.find((r) => r.platform === "twitch");
    expect(twitch?.value).toBe(100);
    const peak = summary.peakViewers24h.rows.find(
      (r) => r.platform === "twitch",
    );
    expect(peak?.value).toBe(300);
    // The file's highest minute plus YouTube's reading for that slot.
    expect(summary.peakViewers).toBe(310);
  });

  it("averages viewers over the minutes live, as BI does", () => {
    // Live 10 of the first slot's 30 minutes at 300 viewers, then off.
    const partTime = {
      platforms: {
        twitch: new Map([
          [slot(0).getTime(), fileSlot(100, 300, 10)],
          [slot(1).getTime(), fileSlot(0, 0, 0)],
          [slot(2).getTime(), fileSlot(0, 0, 0)],
        ]),
      },
      peakTotals: new Map<number, number>(),
    };
    const summary = summarizeGameSeries(applyGameFile(series, partTime));
    const twitch = summary.avgViewers.rows.find((r) => r.platform === "twitch");
    expect(twitch?.value).toBe(300);
  });

  it("totals all platforms over the time live on any of them", () => {
    // Twitch live 10 minutes of slot 0, Kick 10 other minutes of it: together
    // 20 minutes live, not the two averages added up.
    const two = {
      platforms: {
        twitch: new Map([
          [slot(0).getTime(), fileSlot(100, 300, 10)],
          [slot(1).getTime(), fileSlot(0, 0, 0)],
          [slot(2).getTime(), fileSlot(0, 0, 0)],
        ]),
        kick: new Map([
          [slot(0).getTime(), fileSlot(50, 150, 10)],
          [slot(1).getTime(), fileSlot(0, 0, 0)],
          [slot(2).getTime(), fileSlot(0, 0, 0)],
        ]),
      },
      peakTotals: new Map<number, number>(),
      liveTotals: new Map([
        [slot(0).getTime(), 20],
        [slot(1).getTime(), 0],
        [slot(2).getTime(), 0],
      ]),
    };
    const base = { slots: series.slots, viewers: {}, channels: {} };
    const summary = summarizeGameSeries(applyGameFile(base, two));
    expect(summary.avgViewers.rows.map((r) => r.value)).toEqual([300, 150]);
    expect(summary.avgViewers.total).toBe(225);
  });

  describe("a slot the game was live in for part of it", () => {
    const sparse = (slots: [viewers: number, minutes: number][]) => ({
      platforms: {
        twitch: new Map(
          slots.map(([viewers, minutes], i) => [
            slot(i).getTime(),
            fileSlot((viewers * minutes) / 30, viewers, minutes),
          ]),
        ),
      },
      peakTotals: new Map(
        slots.map(([viewers], i) => [slot(i).getTime(), viewers]),
      ),
      liveTotals: new Map(
        slots.map(([, minutes], i) => [slot(i).getTime(), minutes]),
      ),
    });
    const empty = (count: number): GameSeries => ({
      slots: series.slots.slice(0, count),
      viewers: {},
      channels: {},
    });

    it("averages from the exact watch time, not the slot's rounded mean", () => {
      // 20 viewers for 16 of the 30 minutes: a mean of 10.67, shown as 11.
      // Counted from the 11, the average was 11 * 30 / 16 = 21, above the
      // peak of 20.
      const applied = applyGameFile(empty(1), sparse([[20, 16]]));
      expect(applied.viewers.twitch).toEqual([11]);
      expect(applied.viewerMinutes?.twitch?.[0]).toBeCloseTo(320, 6);
      const summary = summarizeGameSeries(applied);
      expect(summary.avgViewers.rows.map((row) => row.value)).toEqual([20]);
      expect(summary.avgViewers.total).toBe(20);
      expect(summary.peakViewers24h.rows.map((row) => row.value)).toEqual([20]);
      expect(summary.peakViewers).toBe(20);
    });

    it("stays at or under the peak over several such slots", () => {
      // 20 viewers for 16 and for 7 minutes, then 18 for 1 minute: means of
      // 10.67, 4.67 and 0.6, shown as 11, 5 and 1. From those the average
      // was 17 * 30 / 24 = 21; the watch time is 478 minutes over 24.
      const applied = applyGameFile(
        empty(3),
        sparse([
          [20, 16],
          [20, 7],
          [18, 1],
        ]),
      );
      expect(applied.viewers.twitch).toEqual([11, 5, 1]);
      const summary = summarizeGameSeries(applied);
      const exact = Math.round((20 * 16 + 20 * 7 + 18 * 1) / (16 + 7 + 1));
      expect(exact).toBe(20);
      expect(summary.avgViewers.rows.map((row) => row.value)).toEqual([exact]);
      expect(summary.avgViewers.total).toBe(exact);
      expect(summary.peakViewers).toBe(20);
      expect(summary.avgViewers.total).toBeLessThanOrEqual(summary.peakViewers);
    });

    it("leaves a reading's watch time as its value for the whole slot", () => {
      // The file covers the first slot; the second is a reading of 90.
      const applied = applyGameFile(
        { ...empty(2), viewers: { twitch: [50, 90] } },
        sparse([[20, 16]]),
      );
      expect(applied.viewerMinutes?.twitch?.[1]).toBeNull();
      const summary = summarizeGameSeries(applied);
      // 320 + 90 * 30 viewer-minutes over 16 + 30 minutes.
      expect(summary.avgViewers.rows.map((row) => row.value)).toEqual([
        Math.round((320 + 2700) / 46),
      ]);
    });
  });

  it("takes a quiet day's watch time and live minutes from the daily file", () => {
    // A whole UTC day with no per-minute data: 600 viewer-minutes over 60
    // live minutes, whatever the day's readings say.
    const dayStart = Date.parse("2026-11-26T00:00:00Z");
    const slots = Array.from({ length: 48 }, (_, i) =>
      new Date(dayStart + i * 30 * 60 * 1000).toISOString(),
    );
    const day = {
      slots,
      viewers: { kick: slots.map(() => 0) },
      channels: {},
    };
    const file = {
      platforms: {},
      peakTotals: new Map<number, number>(),
      days: { kick: new Map([[dayStart, { watched: 600, live: 60 }]]) },
    };
    const summary = summarizeGameSeries(applyGameFile(day, file));
    expect(summary.avgViewers.rows[0]?.value).toBe(10);
    expect(summary.avgViewers.total).toBe(10);
  });

  describe("a quiet day's peak", () => {
    // Dream Corps, QA 2026-12-14: a 7d average of 2 over a 7d peak of 1. A
    // week on Kick, live on its fourth day only: 120 viewer-minutes over 60
    // live minutes in the daily file, and one of our readings caught 1.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const quietDay = T0 + 3 * DAY_MS;
    const week: GameSeries = {
      slots: Array.from({ length: 7 * 48 }, (_, i) => slot(i).toISOString()),
      viewers: {
        kick: Array.from({ length: 7 * 48 }, (_, i) =>
          i === 3 * 48 + 10 ? 1 : 0,
        ),
      },
      channels: {},
    };
    const file = {
      platforms: {},
      peakTotals: new Map<number, number>(),
      days: { kick: new Map([[quietDay, { watched: 120, live: 60 }]]) },
    };
    const withoutPeaks = {
      avgViewers: {
        rows: [{ platform: "kick", value: 2, since: null }],
        total: 2,
      },
      avgChannels: { rows: [], total: 0 },
      peakViewers24h: {
        rows: [{ platform: "kick", value: 0, since: null }],
        total: 0,
      },
      peakViewers: 1,
    };

    it("is as before when the daily file gives no peak", () => {
      const applied = applyGameFile(week, file);
      expect("dayPeaks" in applied).toBe(false);
      expect(summarizeGameSeries(applied)).toEqual(withoutPeaks);
    });

    it("comes from the daily file, like the day's average", () => {
      const applied = applyGameFile(week, {
        ...file,
        dayPeaks: {
          // The second is a day with no totals from the daily file: its
          // slots have their own values, so its daily peak is not taken,
          // with its time or without.
          kick: new Map([
            [quietDay, untimedPeak(3)],
            [
              quietDay + DAY_MS,
              { ...timedPeak(50, quietDay + DAY_MS + 60_000), untimed: 50 },
            ],
          ]),
        },
      });
      const summary = summarizeGameSeries(applied);
      expect(summary.peakViewers).toBe(3);
      expect(applied.dayPeaks).toEqual({ kick: { "2026-11-23": 3 } });
      expect(applied.peaks).toEqual({});
      expect(summary.avgViewers.total).toBe(2);
      expect(summary.avgViewers.total).toBeLessThanOrEqual(summary.peakViewers);
      // Only the whole-window peak: the peak has no time and its day is not
      // in the last 24 hours, so everything else stays as it was.
      expect(summary).toEqual({ ...withoutPeaks, peakViewers: 3 });
    });
  });

  describe("a quiet day's peak and its time", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const at = (iso: string) => Date.parse(iso);
    // A reading of 0 in every slot from `from` on, and `seen` where given
    // (by the slot's ISO start).
    const quiet = (
      platform: SeriesPlatform,
      from: string,
      until: Date,
      seen: Record<string, number> = {},
    ) => {
      const readings: SeriesReading[] = [];
      for (let time = at(from); time <= until.getTime(); time += SLOT_MS) {
        readings.push({
          platform,
          live: false,
          at: new Date(time),
          viewers: seen[new Date(time).toISOString()] ?? 0,
          channels: 1,
        });
      }
      return readings;
    };
    // A period's series as the page and the route load it.
    const load = (readings: SeriesReading[], until: Date, periodMs: number) =>
      buildGameSeries({
        readings,
        since: windowSince(until, periodMs),
        until,
      });
    const noSlots = { platforms: {}, peakTotals: new Map<number, number>() };

    // Dream Corps on Twitch, 2026-12-09 (QA 2026-12-14): the daily file has
    // 137 viewer-minutes over 88 live minutes and a peak of 3 at 20:56; our
    // readings caught 1.
    const dec9 = at("2026-12-09T00:00:00Z");
    const dreamCorps = quiet(
      "twitch",
      "2026-12-03T00:00:00Z",
      new Date("2026-12-14T15:00:00Z"),
      { "2026-12-09T20:30:00.000Z": 1, "2026-12-09T21:00:00.000Z": 1 },
    );
    const days = { twitch: new Map([[dec9, { watched: 137, live: 88 }]]) };
    const peakAt = (time: number | null) => ({
      ...noSlots,
      days,
      dayPeaks: {
        twitch: new Map([
          [dec9, time === null ? untimedPeak(3) : timedPeak(3, time)],
        ]),
      },
    });
    const timed = peakAt(at("2026-12-09T20:56:00Z"));
    // The loader's order on a period's window: the grid, the file, the trim.
    const loaded = (
      readings: SeriesReading[],
      file: GameFileSlots,
      until: Date,
      periodMs: number,
    ) =>
      trimGameSeries(
        applyGameFile(
          buildGameGrid({
            readings,
            since: windowSince(until, periodMs),
            until,
          }),
          file,
        ),
      );

    it("is the week's peak, so the average is not above it", () => {
      const week = load(
        dreamCorps,
        new Date("2026-12-14T15:00:00Z"),
        7 * DAY_MS,
      );
      const before = summarizeGameSeries(
        applyGameFile(week, { ...noSlots, days }),
      );
      expect(before.avgViewers.rows.map((row) => row.value)).toEqual([2]);
      expect(before.peakViewers).toBe(1);

      const applied = applyGameFile(week, timed);
      // In its slot, and not with its whole day as well.
      expect(applied.dayPeaks).toBeUndefined();
      expect(
        applied.peaks?.twitch?.[week.slots.indexOf("2026-12-09T20:30:00.000Z")],
      ).toBe(3);
      const summary = summarizeGameSeries(applied);
      expect(summary.peakViewers).toBe(3);
      expect(summary.avgViewers).toEqual(before.avgViewers);
      expect(summary.avgViewers.total).toBe(2);
      expect(summary.avgViewers.total).toBeLessThanOrEqual(summary.peakViewers);
    });

    it("is not in the 24-hour peak when its slot is older than that", () => {
      const week = load(
        dreamCorps,
        new Date("2026-12-14T15:00:00Z"),
        7 * DAY_MS,
      );
      const summary = summarizeGameSeries(applyGameFile(week, timed));
      expect(summary.peakViewers24h).toEqual({
        rows: [{ platform: "twitch", value: 0, since: null }],
        total: 0,
      });
      expect(summary.peakViewers).toBe(3);
    });

    it("counts a peak without a time when the 24 hours are exactly its day", () => {
      // An end in the day's last slot: the 24h window is the UTC day.
      const until = new Date("2026-12-09T23:45:00Z");
      const untimed = peakAt(null);
      const day = load(dreamCorps, until, DAY_MS);
      expect(day.slots).toHaveLength(48);
      expect(day.slots[0]).toBe("2026-12-09T00:00:00.000Z");
      const chart = summarizeGameSeries(applyGameFile(day, untimed));
      expect(chart.peakViewers24h.rows.map((row) => row.value)).toEqual([3]);
      expect(chart.peakViewers24h.total).toBe(3);
      expect(chart.peakViewers).toBe(3);
      // The header's 7d window ends at the same moment: the same 24 hours.
      const header = summarizeGameSeries(
        applyGameFile(load(dreamCorps, until, 7 * DAY_MS), untimed),
      );
      expect(header.peakViewers24h.total).toBe(3);
      expect(header.peakViewers).toBe(3);
    });

    it("leaves a peak without a time out of 24 hours that cut its day", () => {
      const until = new Date("2026-12-10T15:00:00Z");
      const untimed = peakAt(null);
      const chart = summarizeGameSeries(
        applyGameFile(load(dreamCorps, until, DAY_MS), untimed),
      );
      expect(chart.peakViewers24h.total).toBe(1);
      expect(chart.peakViewers).toBe(1);
      const header = summarizeGameSeries(
        applyGameFile(load(dreamCorps, until, 7 * DAY_MS), untimed),
      );
      expect(header.peakViewers24h.total).toBe(1);
      expect(header.peakViewers).toBe(3);
    });

    it("counts in a 24h window by its slot, and not from the expired slot", () => {
      // The 24 hours start after 15:00 on the 9th. Twitch peaked at 15:10,
      // in the slot that expired; Kick at 20:56, inside.
      const until = new Date("2026-12-10T15:00:00Z");
      const readings = [
        ...quiet("twitch", "2026-12-03T00:00:00Z", until),
        ...quiet("kick", "2026-12-03T00:00:00Z", until),
      ];
      const file = {
        ...noSlots,
        days: {
          twitch: new Map([[dec9, { watched: 137, live: 88 }]]),
          kick: new Map([[dec9, { watched: 40, live: 30 }]]),
        },
        dayPeaks: {
          twitch: new Map([[dec9, timedPeak(9, at("2026-12-09T15:10:00Z"))]]),
          kick: new Map([[dec9, timedPeak(4, at("2026-12-09T20:56:00Z"))]]),
        },
      };
      const day = load(readings, until, DAY_MS);
      expect(day.slots[0]).toBe("2026-12-09T15:30:00.000Z");
      const chart = summarizeGameSeries(applyGameFile(day, file));
      expect(chart.peakViewers24h.rows.map((row) => row.value)).toEqual([0, 4]);
      expect(chart.peakViewers24h.total).toBe(4);
      expect(chart.peakViewers).toBe(4);
      const header = summarizeGameSeries(
        applyGameFile(load(readings, until, 7 * DAY_MS), file),
      );
      expect(header.peakViewers24h).toEqual(chart.peakViewers24h);
      expect(header.peakViewers).toBe(9);
    });

    it("adds the other platforms' readings to a peak, never another peak", () => {
      const until = new Date("2026-12-14T15:00:00Z");
      const from = "2026-12-03T00:00:00Z";
      const readings = [
        ...quiet("twitch", from, until, { "2026-12-09T20:30:00.000Z": 1 }),
        ...quiet("kick", from, until, { "2026-12-09T20:30:00.000Z": 2 }),
        ...quiet("youtube", from, until, {
          "2026-12-09T20:30:00.000Z": 5,
          "2026-12-10T10:00:00.000Z": 5,
        }),
      ];
      const week = load(readings, until, 7 * DAY_MS);
      const dec10 = dec9 + DAY_MS;
      const totals = { watched: 137, live: 88 };
      const twitchPeak = new Map([
        [dec9, timedPeak(30, at("2026-12-09T20:56:00Z"))],
      ]);
      // Kick peaks on another day: each moment is one peak plus readings.
      const apart = summarizeGameSeries(
        applyGameFile(week, {
          ...noSlots,
          days: {
            twitch: new Map([[dec9, totals]]),
            kick: new Map([[dec10, totals]]),
          },
          dayPeaks: {
            twitch: twitchPeak,
            kick: new Map([[dec10, timedPeak(20, at("2026-12-10T10:05:00Z"))]]),
          },
        }),
      );
      // 30 + Kick's 2 + YouTube's 5, over 20 + 0 + 5.
      expect(apart.peakViewers).toBe(37);
      // Kick peaks in Twitch's slot: 30 + 5 over 20 + 5, not 30 + 20.
      const together = summarizeGameSeries(
        applyGameFile(week, {
          ...noSlots,
          days: {
            twitch: new Map([[dec9, totals]]),
            kick: new Map([[dec9, totals]]),
          },
          dayPeaks: {
            twitch: twitchPeak,
            kick: new Map([[dec9, timedPeak(20, at("2026-12-09T20:40:00Z"))]]),
          },
        }),
      );
      expect(together.peakViewers).toBe(35);
    });

    it("keeps a reading that is above the daily file's peak", () => {
      const until = new Date("2026-12-14T15:00:00Z");
      const week = load(
        quiet("twitch", "2026-12-03T00:00:00Z", until, {
          "2026-12-09T20:30:00.000Z": 5,
        }),
        until,
        7 * DAY_MS,
      );
      expect(summarizeGameSeries(applyGameFile(week, timed)).peakViewers).toBe(
        5,
      );
    });

    describe("of a game with several spellings", () => {
      const spellings = (...timed: [peak: number, iso: string][]) => ({
        ...noSlots,
        days,
        dayPeaks: {
          twitch: new Map([
            [
              dec9,
              {
                timed: timed.map(([peak, iso]) => ({ peak, at: at(iso) })),
                untimed: null,
              },
            ],
          ]),
        },
      });
      const until = new Date("2026-12-10T15:00:00Z");

      it("counts the spelling that peaked inside the 24 hours, not the higher one before", () => {
        // The 24 hours start after 15:00 on the 9th: one spelling peaked at
        // 100 at 10:00, another at 60 at 20:56.
        const file = spellings(
          [100, "2026-12-09T10:00:00Z"],
          [60, "2026-12-09T20:56:00Z"],
        );
        // With no reading of ours at all, and with them.
        for (const readings of [[], dreamCorps]) {
          const chart = summarizeGameSeries(
            loaded(readings, file, until, DAY_MS),
          );
          expect(chart.peakViewers24h.total).toBe(60);
          expect(chart.peakViewers).toBe(60);
          const header = summarizeGameSeries(
            loaded(readings, file, until, 7 * DAY_MS),
          );
          expect(header.peakViewers24h.total).toBe(60);
          expect(header.peakViewers24h).toEqual(chart.peakViewers24h);
          expect(header.peakViewers).toBe(100);
        }
        const rows = summarizeGameSeries(
          loaded(dreamCorps, file, until, DAY_MS),
        ).peakViewers24h.rows;
        expect(rows).toEqual([{ platform: "twitch", value: 60, since: null }]);
      });

      it("counts the higher of two that peaked inside the 24 hours", () => {
        // In two slots, and then in one.
        for (const later of ["2026-12-09T22:10:00Z", "2026-12-09T20:35:00Z"]) {
          const file = spellings([60, "2026-12-09T20:56:00Z"], [45, later]);
          const chart = summarizeGameSeries(loaded([], file, until, DAY_MS));
          expect(chart.peakViewers24h.total).toBe(60);
          expect(chart.peakViewers24h.rows).toEqual([
            { platform: "twitch", value: 60, since: null },
          ]);
          expect(chart.peakViewers).toBe(60);
          const header = summarizeGameSeries(
            loaded([], file, until, 7 * DAY_MS),
          );
          expect(header.peakViewers24h.total).toBe(60);
          expect(header.peakViewers).toBe(60);
        }
      });

      it("counts a peak without a time on a whole day inside the 24 hours", () => {
        // An end in the day's last slot, and no reading of ours.
        const end = new Date("2026-12-09T23:45:00Z");
        const file = {
          ...noSlots,
          days,
          dayPeaks: { twitch: new Map([[dec9, untimedPeak(3)]]) },
        };
        const day = loaded([], file, end, DAY_MS);
        expect(day.slots).toHaveLength(48);
        expect(day.dayPeaks).toEqual({ twitch: { "2026-12-09": 3 } });
        const chart = summarizeGameSeries(day);
        expect(chart.peakViewers24h.total).toBe(3);
        expect(chart.peakViewers24h.rows).toEqual([
          { platform: "twitch", value: 3, since: null },
        ]);
        expect(chart.peakViewers).toBe(3);
        const header = summarizeGameSeries(loaded([], file, end, 7 * DAY_MS));
        expect(header.peakViewers24h.total).toBe(3);
        expect(header.peakViewers).toBe(3);
      });
    });
  });

  it("ignores a daily peak's time that is outside its own UTC day", () => {
    // Two whole days; the first day's peak is stamped on the second.
    const slots = Array.from({ length: 96 }, (_, i) => slot(i));
    const twoDays: GameSeries = {
      slots: slots.map((start) => start.toISOString()),
      viewers: { kick: slots.map(() => 0) },
      channels: {},
      until: slot(95).toISOString(),
    };
    const applied = applyGameFile(twoDays, {
      platforms: {},
      peakTotals: new Map(),
      days: { kick: new Map([[T0, { watched: 120, live: 60 }]]) },
      dayPeaks: {
        kick: new Map([[T0, timedPeak(30, slot(60).getTime())]]),
      },
    });
    expect(applied.peaks).toEqual({});
    expect(applied.dayPeaks).toEqual({ kick: { "2026-11-20": 30 } });
    const summary = summarizeGameSeries(applied);
    expect(summary.peakViewers24h.total).toBe(0);
    expect(summary.peakViewers).toBe(30);
  });

  it("leaves the daily file's peak out of a day the per-minute file covers", () => {
    // Twitch's whole day is in the per-minute file, with 300 as its highest
    // minute; the daily file says 500 for the same day, five minutes in, and
    // 700 from a spelling with no time.
    const slots = Array.from({ length: 48 }, (_, i) => slot(i));
    const day: GameSeries = {
      slots: slots.map((start) => start.toISOString()),
      viewers: { twitch: slots.map(() => 100) },
      channels: {},
    };
    const perMinute = {
      platforms: {
        twitch: new Map(
          slots.map((start) => [start.getTime(), fileSlot(100, 300)]),
        ),
      },
      peakTotals: new Map(slots.map((start) => [start.getTime(), 300])),
      days: { twitch: new Map([[T0, { watched: 600, live: 60 }]]) },
    };
    const before = applyGameFile(day, perMinute);
    const applied = applyGameFile(day, {
      ...perMinute,
      dayPeaks: {
        twitch: new Map([
          [T0, { ...timedPeak(500, T0 + 5 * 60_000), untimed: 700 }],
        ]),
      },
    });
    expect(applied).toEqual(before);
    expect(applied.peaks?.twitch?.[0]).toBe(300);
    expect("dayPeaks" in applied).toBe(false);
    expect(summarizeGameSeries(applied)).toEqual(summarizeGameSeries(before));
    expect(summarizeGameSeries(applied).peakViewers).toBe(300);
  });

  it("keeps a platform's reading next to the per-minute file's total", () => {
    // Twitch has the per-minute file; Kick's day is in the daily file only,
    // with a peak of 40 in the first slot. The window cuts the day.
    const withKick = {
      ...series,
      viewers: { ...series.viewers, kick: [7, 7, 7] },
    };
    const before = summarizeGameSeries(applyGameFile(withKick, file));
    // The file's highest minute plus YouTube's and Kick's readings.
    expect(before.peakViewers).toBe(317);
    const applied = applyGameFile(withKick, {
      ...file,
      days: { kick: new Map([[T0, { watched: 600, live: 60 }]]) },
      dayPeaks: {
        kick: new Map([[T0, timedPeak(40, T0 + 5 * 60_000)]]),
      },
    });
    expect(applied.dayTotals).toBeUndefined();
    expect(applied.dayPeaks).toBeUndefined();
    expect(applied.peaks?.kick).toEqual([40, null, null]);
    const summary = summarizeGameSeries(applied);
    expect(summary.peakViewers).toBe(317);
    expect(summary.peakViewers24h.rows.map((row) => row.value)).toEqual([
      300, 40, 10,
    ]);
    expect(summary.avgViewers).toEqual(before.avgViewers);
  });

  it("counts a reading with viewers as a whole slot and skips empty ones", () => {
    const summary = summarizeGameSeries({
      slots: series.slots,
      viewers: { kick: [400, 0, 200] },
      channels: {},
    });
    expect(summary.avgViewers.rows[0]?.value).toBe(300);
  });

  it("is zero for a platform never live in the window", () => {
    const summary = summarizeGameSeries({
      slots: series.slots,
      viewers: { kick: [0, 0, 0] },
      channels: {},
    });
    expect(summary.avgViewers.rows[0]?.value).toBe(0);
  });
});
