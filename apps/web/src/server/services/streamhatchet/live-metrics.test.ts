import { describe, expect, it } from "vitest";
import { creatorTotalsFromRows } from "./live-metrics";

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
