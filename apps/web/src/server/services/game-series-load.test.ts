import { describe, expect, it } from "vitest";
import { groupDailyRows } from "./game-series-load";

/**
 * The daily game file's rows, one per spelling of the game, as the series
 * takes them (applyGameFile): per platform and UTC day the totals, and every
 * spelling's peak with its time where the file has it.
 */

describe("groupDailyRows", () => {
  const date = new Date("2026-12-09T00:00:00Z");
  const at = new Date("2026-12-09T20:56:00Z");
  const row = (
    platform: string,
    peak: number | null,
    peakAt: Date | null,
    day = date,
  ) => ({ platform, date: day, watched: 100, live: 60, peak, at: peakAt });

  it("maps Stream Hatchet's platform codes and leaves unknown ones out", () => {
    const { days, dayPeaks } = groupDailyRows([
      row("twitch", 3, at),
      row("kick", 4, at),
      row("yt", 5, at),
      row("ytg", 6, at),
      row("facebook", 7, at),
    ]);
    expect(Object.keys(days).sort()).toEqual(["kick", "twitch", "youtube"]);
    expect(Object.keys(dayPeaks).sort()).toEqual(["kick", "twitch", "youtube"]);
    expect(dayPeaks.twitch?.get(date.getTime())?.timed[0]?.peak).toBe(3);
    expect(dayPeaks.kick?.get(date.getTime())?.timed[0]?.peak).toBe(4);
    expect(dayPeaks.youtube?.get(date.getTime())?.timed).toEqual([
      { peak: 5, at: at.getTime() },
    ]);
  });

  it("adds up the spellings' watch time and live minutes, a day at most", () => {
    const { days } = groupDailyRows([
      { ...row("twitch", null, null), watched: 137.5, live: 88 },
      { ...row("twitch", null, null), watched: 62.5, live: 30 },
      { ...row("kick", null, null), watched: 9_000, live: 1_000 },
      { ...row("kick", null, null), watched: 8_000, live: 900 },
    ]);
    expect(days.twitch?.get(date.getTime())).toEqual({
      watched: 200,
      live: 118,
    });
    expect(days.kick?.get(date.getTime())).toEqual({
      watched: 17_000,
      live: 1_440,
    });
  });

  it("keeps every spelling's peak that has a time, not only the highest", () => {
    // One spelling peaked at 100 in the morning, another at 60 in the
    // evening: which of them is in a window is decided on the slots.
    const morning = new Date("2026-12-09T10:00:00Z");
    const { dayPeaks } = groupDailyRows([
      row("twitch", 100, morning),
      row("twitch", 60, at),
    ]);
    expect(dayPeaks.twitch?.get(date.getTime())).toEqual({
      timed: [
        { peak: 100, at: Date.UTC(2026, 11, 9, 10, 0) },
        { peak: 60, at: Date.UTC(2026, 11, 9, 20, 56) },
      ],
      untimed: null,
    });
  });

  it("takes the highest peak of the spellings without a time", () => {
    const { dayPeaks } = groupDailyRows([
      row("twitch", 3, null),
      row("twitch", 8, null),
      row("twitch", 5, at),
      row("twitch", null, at),
      row("kick", null, null),
    ]);
    expect(dayPeaks.twitch?.get(date.getTime())).toEqual({
      timed: [{ peak: 5, at: at.getTime() }],
      untimed: 8,
    });
    // A day with no peak in the file has totals and no peak entry.
    expect(dayPeaks.kick).toBeUndefined();
  });

  it("keys a platform's days by their UTC start", () => {
    const next = new Date("2026-12-10T00:00:00Z");
    const { days, dayPeaks } = groupDailyRows([
      row("twitch", 3, at),
      row("twitch", 8, null, next),
    ]);
    const keys = [Date.UTC(2026, 11, 9), Date.UTC(2026, 11, 10)];
    expect([...days.twitch!.keys()]).toEqual(keys);
    expect([...dayPeaks.twitch!.keys()]).toEqual(keys);
  });

  it("leaves out the days to skip, asked by Stream Hatchet's code and day", () => {
    const next = new Date("2026-12-10T00:00:00Z");
    const asked = new Set<string>();
    const { days, dayPeaks } = groupDailyRows(
      [
        row("twitch", 3, at),
        row("twitch", 8, null, next),
        row("yt", 5, at),
        row("kick", 4, at),
      ],
      (platform, dayStart) => {
        asked.add(`${platform} ${dayStart}`);
        return platform !== "kick" && dayStart === date.getTime();
      },
    );
    expect([...days.twitch!.keys()]).toEqual([next.getTime()]);
    expect([...dayPeaks.twitch!.keys()]).toEqual([next.getTime()]);
    expect(days.youtube).toBeUndefined();
    expect(dayPeaks.youtube).toBeUndefined();
    expect(days.kick?.get(date.getTime())).toEqual({ watched: 100, live: 60 });
    expect(dayPeaks.kick?.get(date.getTime())).toEqual({
      timed: [{ peak: 4, at: at.getTime() }],
      untimed: null,
    });
    expect([...asked].sort()).toEqual(
      [
        `twitch ${date.getTime()}`,
        `twitch ${next.getTime()}`,
        `yt ${date.getTime()}`,
        `kick ${date.getTime()}`,
      ].sort(),
    );
  });

  it("is empty for no rows", () => {
    expect(groupDailyRows([])).toEqual({ days: {}, dayPeaks: {} });
  });
});
