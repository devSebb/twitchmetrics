import { describe, expect, it } from "vitest";
import { creatorTotalsFromRows, platformTotalsFromRows } from "./live-metrics";

const date = new Date("2026-11-28T00:00:00.000Z");
const row = (
  level: string,
  platform: string,
  airtimeMinutes: number,
  peakViewers = 0,
  usable = true,
) => ({
  level,
  platform,
  usable,
  airtimeMinutes,
  hoursWatched: airtimeMinutes * 10,
  avgViewers: 600,
  peakViewers,
});

describe("creatorTotalsFromRows", () => {
  it("takes the creator row and the platforms live in the window", () => {
    // xQc, 30 days to 2026-11-26: a simulcast, so airtime is not the sum.
    const totals = creatorTotalsFromRows(
      [
        row("creator", "", 15_522, 134_348),
        row("channel", "twitch", 15_492, 105_106),
        row("channel", "kick", 15_492, 36_428),
        row("channel", "yt", 1_464, 2_305),
        row("channel", "yt", 0),
      ],
      date,
    );
    expect(totals).toMatchObject({
      date,
      airtimeMinutes: 15_522,
      peakViewers: 134_348,
      platforms: ["kick", "twitch", "youtube"],
    });
  });

  it("gives nothing without a creator row", () => {
    expect(
      creatorTotalsFromRows([row("channel", "twitch", 500, 90)], date),
    ).toBeNull();
  });

  it("gives nothing when the contact is another set of channels in the window", () => {
    expect(
      creatorTotalsFromRows(
        [row("creator", "", 900, 5_000, false), row("channel", "twitch", 500)],
        date,
      ),
    ).toBeNull();
  });

  it("gives nothing when the creator was not live in the window", () => {
    expect(
      creatorTotalsFromRows(
        [row("creator", "", 0), row("channel", "twitch", 0)],
        date,
      ),
    ).toBeNull();
  });
});

describe("platformTotalsFromRows", () => {
  it("counts two channels of the platform together", () => {
    const totals = platformTotalsFromRows([
      { airtimeMinutes: 600, hoursWatched: 10_000, peakViewers: 3_000 },
      { airtimeMinutes: 400, hoursWatched: 5_000, peakViewers: 9_000 },
      { airtimeMinutes: 0, hoursWatched: 0, peakViewers: 0 },
    ]);
    expect(totals).toEqual({
      airtimeMinutes: 1_000,
      hoursWatched: 15_000,
      avgViewers: 900,
      peakViewers: 9_000,
    });
  });

  it("takes the airtime with the channels' overlap counted once", () => {
    // A main channel and a 24/7 rerun channel: 950 h of rows in a 720 h window.
    const totals = platformTotalsFromRows(
      [
        {
          airtimeMinutes: 13_800,
          hoursWatched: 4_000_000,
          peakViewers: 90_000,
        },
        { airtimeMinutes: 43_200, hoursWatched: 320_000, peakViewers: 2_000 },
      ],
      43_200,
    );
    expect(totals?.airtimeMinutes).toBe(43_200);
    expect(totals?.avgViewers).toBe(6_000);
    expect(totals?.peakViewers).toBe(90_000);
  });

  it("is null when no channel was live", () => {
    expect(
      platformTotalsFromRows([
        { airtimeMinutes: 0, hoursWatched: 0, peakViewers: 0 },
      ]),
    ).toBeNull();
    expect(platformTotalsFromRows([])).toBeNull();
  });
});
