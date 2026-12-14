import { describe, expect, it } from "vitest";
import {
  dayPeaksOverAverages,
  dayWithinWeek,
  equalFigures,
  followerCoverage,
  formatReport,
  neutralize,
  peakOverAverage,
  rankingFreshness,
  sameWindow,
  searchVerdict,
  skipped,
  weekEqualsDays,
  type Result,
} from "./public-metric-parity";

const toHours = (minutes: bigint) => Math.round(Number(minutes) / 60);
const channel = (platformUserId: string, hoursWatched: number) => ({
  platform: "twitch",
  platformUserId,
  hoursWatched,
});

describe("equalFigures", () => {
  it("passes equal figures and fails any difference, however small", () => {
    expect(equalFigures([["avg viewers", 98_900, 98_900]])).toEqual({
      status: "ok",
      detail: "avg viewers 98900",
    });
    // CS2, 2026-12-14: the header's 24-hour peak against the 24h chart's.
    expect(
      equalFigures([
        ["avg viewers", 5, 5],
        ["peak viewers", 617_052, 1_626_317],
      ]),
    ).toEqual({
      status: "fail",
      detail: "avg viewers 5; peak viewers header 617052, chart 1626317",
    });
    expect(equalFigures([["avg viewers", 100, 101]]).status).toBe("fail");
  });

  it("never passes without a comparison", () => {
    expect(equalFigures([]).status).toBe("skipped");
    expect(equalFigures([["avg viewers", NaN, NaN]]).status).toBe("fail");
  });
});

describe("peakOverAverage", () => {
  const summary = (peakViewers: number, total: number) => ({
    peakViewers,
    avgViewers: { total },
  });

  it("passes a peak at or above the average", () => {
    expect(peakOverAverage(summary(181_000, 98_900), {}).status).toBe("ok");
    expect(peakOverAverage(summary(98_900, 98_900), {}).status).toBe("ok");
    expect(
      peakOverAverage(summary(98_900, 98_900), { estimated: {} }).status,
    ).toBe("ok");
  });

  it("fails an average above its peak", () => {
    // Dream Corps, 2026-12-14: 7d average 2, peak 1.
    expect(peakOverAverage(summary(1, 2), {})).toEqual({
      status: "fail",
      detail: "peak 1, average 2",
    });
  });

  it("does not compare a window with estimated slots or without viewers", () => {
    expect(
      peakOverAverage(summary(1, 2), { estimated: { twitch: [[0, 47]] } })
        .status,
    ).toBe("skipped");
    expect(peakOverAverage(summary(0, 0), {}).status).toBe("skipped");
  });

  it("reports an average with no peak without failing", () => {
    expect(peakOverAverage(summary(0, 12), {}).status).toBe("warn");
  });
});

describe("dayPeaksOverAverages", () => {
  const DAY = "2026-12-12";
  /** The 48 slot starts of a UTC day. */
  const slotsOf = (day: string) =>
    Array.from({ length: 48 }, (_, slot) =>
      new Date(
        Date.parse(`${day}T00:00:00Z`) + slot * 30 * 60_000,
      ).toISOString(),
    );
  /** One value per slot: null but for the given indexes. */
  const column = (slots: string[], values: Record<number, number>) =>
    slots.map((_, index) => values[index] ?? null);
  const slots = slotsOf(DAY);
  /** 2,880 viewer-minutes over a whole live day: an average of 2. */
  const averageOf2 = { twitch: { [DAY]: { watched: 2_880, live: 1_440 } } };

  it("compares a day whose only peak has a time: above the average passes", () => {
    expect(
      dayPeaksOverAverages({
        slots,
        peaks: { twitch: column(slots, { 20: 5 }) },
        dayTotals: averageOf2,
      }),
    ).toEqual({
      status: "ok",
      detail: "1 day(s), each peak at or above its average",
    });
    // No liveMinutes column at all, or a null in the slot: the same.
    expect(
      dayPeaksOverAverages({
        slots,
        peaks: { twitch: column(slots, { 20: 2 }) },
        liveMinutes: { twitch: column(slots, {}) },
        dayTotals: averageOf2,
      }).status,
    ).toBe("ok");
  });

  it("fails a day whose only peak has a time and is below the average", () => {
    expect(
      dayPeaksOverAverages({
        slots,
        peaks: { twitch: column(slots, { 20: 1 }) },
        dayTotals: averageOf2,
      }),
    ).toEqual({
      status: "fail",
      detail:
        "1 of 1 day(s) with the average above the peak: twitch 2026-12-12 peak 1, average 2",
    });
  });

  it("takes the highest of a day's peaks, with a time or without", () => {
    // The timed one carries the day although the untimed one is below.
    expect(
      dayPeaksOverAverages({
        slots,
        peaks: { twitch: column(slots, { 3: 1, 20: 7 }) },
        dayPeaks: { twitch: { [DAY]: 1 } },
        dayTotals: averageOf2,
      }).status,
    ).toBe("ok");
    // And the reverse.
    expect(
      dayPeaksOverAverages({
        slots,
        peaks: { twitch: column(slots, { 3: 1, 20: 1 }) },
        dayPeaks: { twitch: { [DAY]: 7 } },
        dayTotals: averageOf2,
      }).status,
    ).toBe("ok");
    // All of them below: the highest is the one reported.
    expect(
      dayPeaksOverAverages({
        slots,
        peaks: { twitch: column(slots, { 3: 1 }) },
        dayPeaks: { twitch: { [DAY]: 0 } },
        dayTotals: { twitch: { [DAY]: { watched: 4_320, live: 1_440 } } },
      }).detail,
    ).toContain("twitch 2026-12-12 peak 1, average 3");
  });

  it("divides a day's watch time by its live time, as the page does", () => {
    // 100 viewer-minutes over 40 live minutes: 2.5, shown as 3. Never live: 0.
    const verdict = (peak: number, live: number) =>
      dayPeaksOverAverages({
        slots,
        dayPeaks: { kick: { [DAY]: peak } },
        dayTotals: { kick: { [DAY]: { watched: 100, live } } },
      }).status;
    expect(verdict(3, 40)).toBe("ok");
    expect(verdict(2, 40)).toBe("fail");
    expect(verdict(0, 0)).toBe("ok");
  });

  it("does not invent a peak for a day the file gives none for", () => {
    // Not a zero peak and not a failure: the day is not compared.
    expect(dayPeaksOverAverages({ slots, dayTotals: averageOf2 })).toEqual({
      status: "skipped",
      detail: "no day from the daily game file with a peak in the window",
    });
    expect(dayPeaksOverAverages({ slots: [] }).status).toBe("skipped");
    // Next to a day that has one, it is not counted either.
    expect(
      dayPeaksOverAverages({
        slots,
        dayPeaks: { kick: { [DAY]: 9 } },
        dayTotals: {
          ...averageOf2,
          kick: { [DAY]: { watched: 2_880, live: 1_440 } },
        },
      }).detail,
    ).toBe("1 day(s), each peak at or above its average");
  });

  it("leaves out a slot of the per-minute file, however high its peak", () => {
    const perMinute = {
      slots,
      peaks: { twitch: column(slots, { 20: 900 }) },
      liveMinutes: { twitch: column(slots, { 20: 30 }) },
      dayTotals: averageOf2,
    };
    expect(dayPeaksOverAverages(perMinute).status).toBe("skipped");
    const verdict = dayPeaksOverAverages({
      ...perMinute,
      dayPeaks: { twitch: { [DAY]: 1 } },
    });
    expect(verdict.status).toBe("fail");
    expect(verdict.detail).toContain("peak 1, average 2");
  });

  it("leaves out a timed peak of another UTC day", () => {
    const twoDays = [...slotsOf("2026-12-11"), ...slots];
    const dayBefore = {
      slots: twoDays,
      // 23:30 the day before, half an hour from this day.
      peaks: { twitch: column(twoDays, { 47: 900 }) },
      dayTotals: averageOf2,
    };
    expect(dayPeaksOverAverages(dayBefore).status).toBe("skipped");
    expect(
      dayPeaksOverAverages({
        ...dayBefore,
        dayPeaks: { twitch: { [DAY]: 1 } },
      }).status,
    ).toBe("fail");
    // Another platform's peak on the day is not this platform's.
    expect(
      dayPeaksOverAverages({
        slots,
        peaks: { kick: column(slots, { 20: 900 }) },
        dayTotals: averageOf2,
      }).status,
    ).toBe("skipped");
  });

  it("does not compare a day that has a peak and no totals", () => {
    expect(
      dayPeaksOverAverages({
        slots,
        peaks: { twitch: column(slots, { 20: 1 }) },
        dayPeaks: { twitch: { [DAY]: 1 } },
      }).status,
    ).toBe("skipped");
    expect(
      dayPeaksOverAverages({
        slots,
        dayPeaks: { twitch: { [DAY]: 1, "2026-12-13": 0 } },
        dayTotals: averageOf2,
      }).detail,
    ).toContain("1 of 1 day(s)");
  });
});

describe("sameWindow", () => {
  const week = { firstDay: "2026-12-07", lastDay: "2026-12-13", days: 7 };

  it("passes the same 7 whole days ending on the data day", () => {
    expect(sameWindow(week, { ...week }, "2026-12-13")).toEqual({
      status: "ok",
      detail: "both 2026-12-07 to 2026-12-13 (7 days)",
    });
  });

  it("fails when the two cards cover different days", () => {
    expect(
      sameWindow(week, { ...week, lastDay: "2026-12-12" }, "2026-12-13").status,
    ).toBe("fail");
    expect(
      sameWindow(week, { ...week, firstDay: "2026-12-06" }, "2026-12-13")
        .status,
    ).toBe("fail");
    expect(sameWindow(week, { ...week, days: 14 }, "2026-12-13").status).toBe(
      "fail",
    );
  });

  it("fails a shared window that is not the whole days asked for", () => {
    expect(sameWindow(week, { ...week }, "2026-12-14").status).toBe("fail");
    const short = { ...week, firstDay: "2026-12-08" };
    expect(sameWindow(short, { ...short }, "2026-12-13").status).toBe("fail");
  });
});

describe("dayWithinWeek", () => {
  const stream = (platformUserId: string, hoursWatched: number) => ({
    ...channel(platformUserId, hoursWatched),
    day: "2026-12-12",
  });

  it("passes days at or below their channel's week", () => {
    expect(
      dayWithinWeek(
        [stream("a", 40), stream("a", 100), stream("other", 900)],
        [channel("a", 100)],
      ),
    ).toEqual({
      status: "ok",
      detail: "2 stream day(s), none above its channel's week",
    });
  });

  it("fails a day with more hours than the week holding it", () => {
    // Fortnite, TypicalGamer, 2026-12: the day read from another table.
    const verdict = dayWithinWeek([stream("a", 101)], [channel("a", 100)]);
    expect(verdict.status).toBe("fail");
    expect(verdict.detail).toContain("twitch:a 2026-12-12 101 h, week 100 h");
  });

  it("keeps platforms apart and is skipped with no shared channel", () => {
    expect(
      dayWithinWeek(
        [{ ...stream("a", 500), platform: "kick" }],
        [channel("a", 100)],
      ).status,
    ).toBe("skipped");
    expect(dayWithinWeek([], [channel("a", 100)]).status).toBe("skipped");
  });
});

describe("weekEqualsDays", () => {
  const day = (platformUserId: string, minutesWatched: bigint) => ({
    platform: "twitch",
    platformUserId,
    minutesWatched,
  });

  it("passes a week equal to the rounded sum of its days", () => {
    // 3 x 50 minutes: 150 minutes are 3 hours, each day alone rounds to 1.
    expect(
      weekEqualsDays(
        [channel("a", 3)],
        [day("a", 50n), day("a", 50n), day("a", 50n), day("b", 6_000n)],
        toHours,
      ).status,
    ).toBe("ok");
  });

  it("fails a week that is not the sum of its days", () => {
    const verdict = weekEqualsDays(
      [channel("a", 3), channel("b", 100)],
      [day("a", 50n), day("a", 50n), day("b", 6_000n)],
      toHours,
    );
    expect(verdict.status).toBe("fail");
    expect(verdict.detail).toContain("1 of 2 channel(s)");
    expect(verdict.detail).toContain("twitch:a week 3 h, days 2 h");
  });

  it("fails a channel with no day at all, and is skipped with no channel", () => {
    expect(weekEqualsDays([channel("a", 3)], [], toHours).detail).toContain(
      "days none",
    );
    expect(weekEqualsDays([channel("a", 3)], [], toHours).status).toBe("fail");
    expect(weekEqualsDays([], [day("a", 50n)], toHours).status).toBe("skipped");
  });
});

describe("searchVerdict", () => {
  const row = (id: string, mergedIntoId: string | null = null) => ({
    id,
    slug: `slug-${id}`,
    mergedIntoId,
  });
  const asmongold = { id: "1", slug: "asmongold" };

  it("passes when the handle's creator comes first", () => {
    expect(searchVerdict([row("1"), row("2")], asmongold, false).status).toBe(
      "ok",
    );
    expect(searchVerdict([row("1"), row("2")], asmongold, true).status).toBe(
      "ok",
    );
  });

  it("fails another creator first, or no result", () => {
    expect(searchVerdict([row("2"), row("1")], asmongold, false)).toEqual({
      status: "fail",
      detail: "top result slug-2, expected asmongold",
    });
    expect(searchVerdict([], asmongold, false).status).toBe("fail");
  });

  it("fails a merged duplicate first or a creator listed twice", () => {
    expect(
      searchVerdict([row("9", "1"), row("2")], asmongold, true).detail,
    ).toContain("is a merged duplicate");
    const twice = searchVerdict([row("1"), row("9", "1")], asmongold, true);
    expect(twice.status).toBe("fail");
    expect(twice.detail).toContain("a creator is listed twice: slug-9");
    expect(
      searchVerdict([row("1"), row("2"), row("2")], asmongold, true).status,
    ).toBe("fail");
  });

  it("checks duplicates only when asked", () => {
    expect(
      searchVerdict([row("1"), row("9", "1")], asmongold, false).status,
    ).toBe("ok");
  });
});

describe("followerCoverage", () => {
  const UNKNOWN_OK = "(the other channels' count is unknown)";
  const UNKNOWN_SCOPE = "scope unknown";

  it("passes a chart within the tolerance of the header", () => {
    expect(followerCoverage(1_000n, 1_050n, 0.05, true)).toEqual({
      status: "ok",
      detail: "Follower Growth 1050, header 1000",
    });
    expect(followerCoverage(1_000n, 950n, 0.05, true).status).toBe("ok");
  });

  it("says so when it passes without a count for the other channels", () => {
    const verdict = followerCoverage(1_000n, 1_050n, 0.05, false);
    expect(verdict.status).toBe("ok");
    expect(verdict.detail).toBe(
      `Follower Growth 1050, header 1000 ${UNKNOWN_OK}`,
    );
  });

  it("reports a chart that misses channels the header counts", () => {
    // Codie Sanchez, 2026-12-03: header 3.1M, chart 2.3M.
    expect(followerCoverage(3_100_000n, 2_300_000n, 0.05, true)).toEqual({
      status: "warn",
      detail: "Follower Growth 2300000, header 3100000, 25.8 % apart",
    });
  });

  it("reports a gap as of unknown scope without the other channels' count", () => {
    // IShowSpeed: the chart read 12,035,167 with a merged copy's channel
    // added to the main one's 6.1M (creator-channel-eligibility.ts).
    const verdict = followerCoverage(6_113_518n, 12_035_167n, 0.05, false);
    expect(verdict.status).toBe("warn");
    expect(verdict.detail).toContain("96.9 % apart");
    expect(verdict.detail).toContain(UNKNOWN_SCOPE);
    expect(
      followerCoverage(6_113_518n, 12_035_167n, 0.05, true).detail,
    ).not.toContain(UNKNOWN_SCOPE);
  });

  it("is skipped without a header count", () => {
    expect(followerCoverage(0n, 500n, 0.05, true).status).toBe("skipped");
    expect(followerCoverage(0n, 500n, 0.05, false).status).toBe("skipped");
  });

  it("never fails", () => {
    for (const header of [0n, 1n, 1_000n, 3_100_000n]) {
      for (const growth of [0n, 1n, 1_000n, 9_999_999n]) {
        for (const otherKnown of [true, false]) {
          expect(
            followerCoverage(header, growth, 0.05, otherKnown).status,
          ).not.toBe("fail");
        }
      }
    }
  });
});

describe("rankingFreshness", () => {
  const RANKING = "all-platforms most-watched league-of-legends, 30 days";

  it("fails when no ranking is published, and names it", () => {
    expect(rankingFreshness(null, "2026-12-13", RANKING)).toEqual({
      status: "fail",
      detail:
        "no published ranking for all-platforms most-watched league-of-legends, 30 days",
    });
  });

  it("passes a ranking on the data day or one day behind it", () => {
    expect(rankingFreshness("2026-12-13", "2026-12-13", RANKING)).toEqual({
      status: "ok",
      detail: `${RANKING} ends 2026-12-13, channel data 2026-12-13`,
    });
    expect(rankingFreshness("2026-12-12", "2026-12-13", RANKING).status).toBe(
      "ok",
    );
    expect(rankingFreshness("2026-02-28", "2026-03-01", RANKING).status).toBe(
      "ok",
    );
    // Ahead of the data is not behind it.
    expect(rankingFreshness("2026-12-13", "2026-12-10", RANKING).status).toBe(
      "ok",
    );
  });

  it("fails a ranking two or more days behind", () => {
    expect(rankingFreshness("2026-12-11", "2026-12-13", RANKING)).toEqual({
      status: "fail",
      detail: `${RANKING} ends 2026-12-11, channel data 2026-12-13: 2 days behind`,
    });
    expect(rankingFreshness("2026-11-13", "2026-12-13", RANKING).status).toBe(
      "fail",
    );
  });

  it("fails a day it cannot read instead of passing it", () => {
    expect(rankingFreshness("not-a-day", "2026-12-13", RANKING).status).toBe(
      "fail",
    );
    expect(rankingFreshness("2026-12-13", "", RANKING).status).toBe("fail");
  });
});

describe("neutralize", () => {
  it("takes the start of a workflow command out of a value", () => {
    expect(neutralize("##[error] x")).toBe("\\#\\#\\[error\\] x");
    expect(neutralize("twitch::abc")).toBe("twitch:\\:abc");
    expect(neutralize("a:b::c")).toBe("a:b:\\:c");
    expect(neutralize("::error::boom")).toBe(":\\:error:\\:boom");
    expect(neutralize(":::")).toBe(":\\:\\:");
  });

  it("keeps a single colon and plain text as they are", () => {
    expect(neutralize("twitch:12345")).toBe("twitch:12345");
    expect(neutralize("peak 1, average 2 (7 days)")).toBe(
      "peak 1, average 2 (7 days)",
    );
  });

  it("escapes Markdown", () => {
    expect(neutralize("*")).toBe("\\*");
    expect(neutralize("_")).toBe("\\_");
    expect(neutralize("|")).toBe("\\|");
    expect(neutralize("`")).toBe("\\`");
    expect(neutralize("\\")).toBe("\\\\");
    expect(neutralize("<script>")).toBe("\\<script\\>");
    expect(neutralize("[x](y)")).toBe("\\[x\\](y)");
    expect(neutralize("**a_b** | `c`")).toBe("\\*\\*a\\_b\\*\\* \\| \\`c\\`");
  });

  it("makes one line of it: no line break or control character stays", () => {
    expect(neutralize("  a\nb\r\n\tc\u0000d\u200Be\u2028f\u2029g  ")).toBe(
      "a b c d e f g",
    );
    expect(neutralize("x\n::set-output name=a::b")).toBe(
      "x :\\:set-output name=a:\\:b",
    );
  });

  it("does not cut a long value", () => {
    expect(neutralize("a".repeat(500))).toBe("a".repeat(500));
  });
});

describe("formatReport", () => {
  const results: Result[] = [
    { key: "header_chart:fortnite", status: "ok", detail: "avg viewers 5" },
    { key: "game:dream-corps", ...skipped("the slug does not resolve") },
    { key: "follower_coverage:twitch:rubius", status: "warn", detail: "off" },
  ];
  const skippedOnly: Result[] = [
    { key: "game:fortnite", ...skipped("the slug does not resolve") },
    { key: "creator:rubius", ...skipped("the handle does not resolve") },
  ];
  const summaryOf = (list: Result[]) =>
    formatReport("t", list).text.split("\n").at(-1) ?? "";

  it("prints a header, one line per check and a summary", () => {
    const report = formatReport(
      "Public metrics check, run 2026-12-14",
      results,
    );
    expect(report.failed).toBe(false);
    expect(report.text.split("\n")).toEqual([
      "Public metrics check, run 2026-12-14",
      "OK      header\\_chart:fortnite: avg viewers 5",
      "SKIPPED game:dream-corps: the slug does not resolve",
      "WARN    follower\\_coverage:twitch:rubius: off",
      "3 checks: 1 ok, 0 fail, 1 warn, 1 skipped, 0 error. Passed.",
    ]);
    expect(report.markdown.split("\n")).toEqual([
      "## Public metrics check, run 2026-12-14",
      "",
      "- OK header\\_chart:fortnite: avg viewers 5",
      "- SKIPPED game:dream-corps: the slug does not resolve",
      "- WARN follower\\_coverage:twitch:rubius: off",
      "",
      "3 checks: 1 ok, 0 fail, 1 warn, 1 skipped, 0 error. Passed.",
    ]);
  });

  it("prints no workflow command or markup from a key or a detail", () => {
    const report = formatReport("t", [
      {
        key: "week_vs_channel_days:x\n::warning::y",
        status: "fail",
        detail: "##[error] twitch:a\n::set-output name=x::<b>1</b> week 3 h",
      },
      { key: "search_top1:rubius", status: "ok", detail: "top result a|b" },
    ]);
    for (const output of [report.text, report.markdown]) {
      // The title, the two checks, the summary (and the summary's blanks).
      expect(output.split("\n").filter(Boolean)).toHaveLength(4);
      expect(output).not.toContain("##[");
      expect(output).not.toContain("::");
      expect(output).not.toContain("<b>");
      expect(output).toContain("\\#\\#\\[error\\] twitch:a :\\:set-output");
      expect(output).toContain("top result a\\|b");
    }
    for (const line of report.text.split("\n")) {
      expect(line.trimStart().startsWith("::")).toBe(false);
      expect(line.trimStart().startsWith("##[")).toBe(false);
    }
  });

  it("does not pass a run in which every check was skipped", () => {
    const report = formatReport("t", skippedOnly);
    expect(report.failed).toBe(true);
    expect(summaryOf(skippedOnly)).toBe(
      "2 checks: 0 ok, 0 fail, 0 warn, 2 skipped, 0 error. NOT PASSED: nothing was checked.",
    );
    expect(report.text).not.toContain("Passed");
    expect(report.markdown).not.toContain("Passed");
  });

  it("passes with one comparison among skipped checks", () => {
    const list: Result[] = [
      ...skippedOnly,
      { key: "rankings_fresh", status: "ok", detail: "d" },
    ];
    expect(formatReport("t", list).failed).toBe(false);
    expect(summaryOf(list)).toContain("1 ok, 0 fail, 0 warn, 2 skipped");
    expect(summaryOf(list)).toContain("Passed.");
  });

  it("passes with warnings alone, and counts them", () => {
    const list: Result[] = [
      ...skippedOnly,
      { key: "follower_coverage:twitch:rubius", status: "warn", detail: "d" },
    ];
    expect(formatReport("t", list).failed).toBe(false);
    expect(summaryOf(list)).toBe(
      "3 checks: 0 ok, 0 fail, 1 warn, 2 skipped, 0 error. Passed.",
    );
  });

  it("fails on a failed check and on one that threw", () => {
    for (const status of ["fail", "error"] as const) {
      for (const others of [results, skippedOnly, []]) {
        const list: Result[] = [...others, { key: "k", status, detail: "d" }];
        expect(formatReport("t", list).failed).toBe(true);
        expect(summaryOf(list)).toContain("FAILED.");
        expect(summaryOf(list)).not.toContain("Passed");
      }
    }
  });

  it("fails when nothing ran", () => {
    expect(formatReport("t", []).failed).toBe(true);
    expect(summaryOf([])).toBe(
      "0 checks: 0 ok, 0 fail, 0 warn, 0 skipped, 0 error. NOT PASSED: nothing was checked.",
    );
  });
});
