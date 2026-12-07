import { describe, expect, it } from "vitest";
import {
  creatorWindow,
  YoutubeConcurrentCorrector,
  youtubeChannelWindow,
  type LiveMetricRow,
} from "./youtube-concurrent";

// Figures from the 2026-12-05 file, ShChannelDaily and Stream Hatchet BI
// (read 2026-12-06), windows ending 2026-12-05.

function row(
  level: "channel" | "creator",
  contactId: number,
  platform: string,
  platformUserId: string,
  w: Partial<Record<"7d" | "30d" | "90d", [number, number, number, number]>>,
): LiveMetricRow {
  const out: Record<string, unknown> = {
    level,
    contactId,
    platform,
    platformUserId,
  };
  for (const win of ["7d", "30d", "90d"] as const) {
    const [airtime, hours, avg, peak] = w[win] ?? [0, 0, 0, 0];
    out[`airtimeMinutes${win}`] = airtime;
    out[`hoursWatched${win}`] = hours;
    out[`avgViewers${win}`] = avg;
    out[`peakViewers${win}`] = peak;
  }
  return out as LiveMetricRow;
}

describe("youtubeChannelWindow", () => {
  it("adds up concurrent streams: tay 30 days = BI 7,082 / 30.7K", () => {
    const fixed = youtubeChannelWindow(
      {
        airtimeMinutes: 716,
        hoursWatched: 57855.07,
        avgViewers: 4848,
        peakViewers: 20500,
      },
      { hoursWatched: 84510, peakViewers: 30709 },
    );
    expect(fixed).not.toBeNull();
    expect(Math.round(fixed!.avgViewers)).toBe(7082);
    expect(fixed!.peakViewers).toBe(30709);
    expect(fixed!.airtimeMinutes).toBe(716);
  });

  it("keeps the file where the series agrees (alarabiya 30 days)", () => {
    expect(
      youtubeChannelWindow(
        {
          airtimeMinutes: 43200,
          hoursWatched: 16872754.68,
          avgViewers: 23434,
          peakViewers: 48044,
        },
        { hoursWatched: 16872755, peakViewers: 48044 },
      ),
    ).toBeNull();
  });

  it("keeps the file's hours on a small overlap but takes the series' peak (luzu-tv 7 days)", () => {
    const file = {
      airtimeMinutes: 4224,
      hoursWatched: 5771280,
      avgViewers: 81978,
      peakViewers: 232725,
    };
    const fixed = youtubeChannelWindow(file, {
      hoursWatched: 5808372,
      peakViewers: 335254,
    });
    expect(fixed).toEqual({ ...file, peakViewers: 335254 });
  });

  it("keeps the file where hours and peak agree", () => {
    expect(
      youtubeChannelWindow(
        {
          airtimeMinutes: 6000,
          hoursWatched: 8432854.7,
          avgViewers: 84000,
          peakViewers: 148723,
        },
        { hoursWatched: 8438145, peakViewers: 148723 },
      ),
    ).toBeNull();
  });

  it("keeps the file where the series is lower (a day missing)", () => {
    expect(
      youtubeChannelWindow(
        {
          airtimeMinutes: 200,
          hoursWatched: 1538.77,
          avgViewers: 461,
          peakViewers: 953,
        },
        { hoursWatched: 632, peakViewers: 953 },
      ),
    ).toBeNull();
  });

  it("needs airtime in the file's window", () => {
    expect(
      youtubeChannelWindow(
        { airtimeMinutes: 0, hoursWatched: 0, avgViewers: 0, peakViewers: 0 },
        { hoursWatched: 50, peakViewers: 10 },
      ),
    ).toBeNull();
  });
});

describe("creatorWindow", () => {
  it("adds the YouTube gain to the creator row (lofigirl 7 days = BI 28.7K)", () => {
    const fixed = creatorWindow(
      {
        airtimeMinutes: 10080,
        hoursWatched: 2066845,
        avgViewers: 12303,
        peakViewers: 21191,
      },
      { extraHours: 4782059 - 2023246.88, peakViewers: 43220 },
    );
    expect(Math.round(fixed!.hoursWatched)).toBe(4825657);
    expect(Math.round(fixed!.avgViewers)).toBe(28724);
    expect(fixed!.peakViewers).toBe(43220);
  });

  it("keeps a higher all-platform file peak (kaicenat 30 days: 253K = BI)", () => {
    const file = {
      airtimeMinutes: 13003,
      hoursWatched: 16200000,
      avgViewers: 74750,
      peakViewers: 253000,
    };
    expect(
      creatorWindow(file, { extraHours: 0, peakViewers: 183646 }),
    ).toBeNull();
  });

  it("raises only the peak when no hours were added (luzu-tv 7 days)", () => {
    const file = {
      airtimeMinutes: 4361,
      hoursWatched: 5837797,
      avgViewers: 80318,
      peakViewers: 235193,
    };
    expect(creatorWindow(file, { extraHours: 0, peakViewers: 335254 })).toEqual(
      {
        ...file,
        peakViewers: 335254,
      },
    );
  });
});

describe("YoutubeConcurrentCorrector", () => {
  const series = new Map([
    [
      "UCSJ4gkVC6NrvII8umztf0Ow",
      {
        "7d": { hoursWatched: 4782059, peakViewers: 43220 },
        "30d": { hoursWatched: 19314470, peakViewers: 43220 },
        "90d": { hoursWatched: 56310955, peakViewers: 43220 },
      },
    ],
    [
      "UCahpxixMCwoANAftn6IxkTg",
      { "30d": { hoursWatched: 16872755, peakViewers: 48044 } },
    ],
  ]);
  const lofiYt = row("channel", 128034081, "yt", "UCSJ4gkVC6NrvII8umztf0Ow", {
    "7d": [10080, 2023246.88, 12043, 20924],
    "30d": [43200, 8730312.13, 12125, 22453],
    "90d": [129600, 26682111.33, 12353, 22849],
  });
  const lofiTwitch = row("channel", 128034081, "twitch", "487510275", {
    "30d": [43196, 191554, 266, 5280],
  });
  const lofiCreator = row("creator", 128034081, "", "", {
    "7d": [10080, 2066845, 12303, 21191],
    "30d": [43200, 8921866, 12391, 22789],
    "90d": [129600, 27243226, 12613, 24018],
  });
  const alarabiya = row("creator", 74588737, "", "", {
    "30d": [43200, 16872755, 23434, 48044],
  });

  it("corrects lofigirl's YouTube row and creator row to BI, leaves the rest", () => {
    const c = new YoutubeConcurrentCorrector(series);
    for (const r of [lofiYt, lofiTwitch, lofiCreator, alarabiya])
      c.addChannel(r);

    const creator = c.apply(lofiCreator);
    // BI: 28.7K / 27.1K / 26.3K average, 43.5K peak (Twitch adds ~280 to it).
    expect(Math.round(creator.avgViewers7d)).toBe(28724);
    expect(Math.round(creator.avgViewers30d)).toBe(27092);
    expect(Math.round(creator.avgViewers90d)).toBe(26330);
    expect(creator.peakViewers30d).toBe(43220);
    expect(creator.airtimeMinutes30d).toBe(43200);

    const yt = c.apply(lofiYt);
    expect(yt.hoursWatched30d).toBe(19314470);
    expect(Math.round(yt.avgViewers30d)).toBe(26826);
    expect(c.apply(lofiTwitch)).toBe(lofiTwitch);
    expect(c.apply(alarabiya)).toBe(alarabiya);
    expect(c.stats.channelWindows).toEqual({ "7d": 1, "30d": 1, "90d": 1 });
    expect(c.stats.hourWindows).toEqual({ "7d": 1, "30d": 1, "90d": 1 });
    expect(c.stats.creatorWindows).toEqual({ "7d": 1, "30d": 1, "90d": 1 });
  });

  it("does nothing without series", () => {
    const c = new YoutubeConcurrentCorrector(new Map());
    c.addChannel(lofiYt);
    expect(c.apply(lofiCreator)).toBe(lofiCreator);
    expect(c.apply(lofiYt)).toBe(lofiYt);
  });
});
