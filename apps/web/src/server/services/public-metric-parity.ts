/**
 * The comparisons of workers/check-public-metrics.ts: two figures the public
 * pages show for the same thing go in, a verdict comes out.
 *
 * No database, no I/O and no imports: the worker reads this file before it
 * has checked its environment, and the tests run it without a database.
 *
 * A verdict is `ok` only when two values were compared and agree. With
 * nothing to compare it is `skipped` and says why, never `ok`.
 */

export type Status = "ok" | "fail" | "warn" | "skipped" | "error";
export type Verdict = { status: Status; detail: string };
export type Result = Verdict & { key: string };

const DAY_MS = 24 * 60 * 60 * 1000;
/** Disagreements named in a detail; the rest are counted. */
const LISTED = 3;

const ok = (detail: string): Verdict => ({ status: "ok", detail });
const fail = (detail: string): Verdict => ({ status: "fail", detail });
const warn = (detail: string): Verdict => ({ status: "warn", detail });
export const skipped = (reason: string): Verdict => ({
  status: "skipped",
  detail: reason,
});

/**
 * Text from the database (a channel id, a slug, an error) as one line that
 * is safe to print to the job log and the Markdown summary. The rules of
 * safeCell (streamhatchet/game-discovery.ts, which this file cannot
 * import), without its cut at 80 characters: a detail stays whole. And a
 * colon after a colon is escaped, so no line holds "::", which starts a
 * GitHub workflow command, as "##[" does.
 */
export function neutralize(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>|#]/g, "\\$&")
    .replace(/:(?=:)/g, ":\\");
}

const list = (items: string[]) =>
  items.length <= LISTED
    ? items.join(", ")
    : `${items.slice(0, LISTED).join(", ")} and ${items.length - LISTED} more`;

/**
 * The header's figures against the chart's for the same window, each as
 * [label, header, chart]. Both come out of summarizeGameSeries as rounded
 * whole numbers, so any difference is a real one.
 */
export function equalFigures(
  figures: [label: string, header: number, chart: number][],
): Verdict {
  if (figures.length === 0) return skipped("no figure to compare");
  const detail = figures
    .map(([label, header, chart]) =>
      header === chart
        ? `${label} ${header}`
        : `${label} header ${header}, chart ${chart}`,
    )
    .join("; ");
  return figures.every(([, header, chart]) => header === chart)
    ? ok(detail)
    : fail(detail);
}

/**
 * A window's peak against its average, as its chart prints them ("7d avg
 * 98.9K · peak 181K"). A window with slots filled from a day's average is
 * not compared: the peak leaves those slots out and the average counts
 * them. An average with no peak at all is reported, not failed.
 */
export function peakOverAverage(
  summary: { peakViewers: number; avgViewers: { total: number } },
  series: { estimated?: object },
): Verdict {
  const peak = summary.peakViewers;
  const average = summary.avgViewers.total;
  const detail = `peak ${peak}, average ${average}`;
  if (Object.keys(series.estimated ?? {}).length > 0) {
    return skipped(
      `${detail}: the window has slots filled with a day's average, which the peak leaves out`,
    );
  }
  if (peak === 0 && average === 0) return skipped("no viewers in the window");
  if (!(peak > 0)) return warn(`${detail}: an average without a peak`);
  return peak >= average ? ok(detail) : fail(detail);
}

type PerPlatform<T> = Partial<Record<string, T>>;

/**
 * Each day a series takes from the daily game file (the days in
 * `dayTotals`: no per-minute data): the day's average while live, divided
 * and rounded as summarizeGameSeries does, against the file's highest peak
 * of that day. The file's peaks are in two places: one without a time in
 * `dayPeaks`, one with its time in `peaks`, in the slot that holds it. Such
 * a slot has no live minutes; a slot with live minutes is the per-minute
 * file's and is not this day's. A day the file gives no peak for is not
 * compared: there is no peak to be below.
 */
export function dayPeaksOverAverages(series: {
  /** Slot starts (ISO), one per value of `peaks` and `liveMinutes`. */
  slots: string[];
  peaks?: PerPlatform<(number | null)[]>;
  liveMinutes?: PerPlatform<(number | null)[]>;
  dayPeaks?: PerPlatform<Record<string, number>>;
  dayTotals?: PerPlatform<Record<string, { watched: number; live: number }>>;
}): Verdict {
  let compared = 0;
  const below: string[] = [];
  for (const [platform, days] of Object.entries(series.dayTotals ?? {})) {
    const liveMinutes = series.liveMinutes?.[platform];
    for (const [day, totals] of Object.entries(days ?? {})) {
      const peaks: number[] = [];
      const untimed = series.dayPeaks?.[platform]?.[day];
      if (untimed !== undefined) peaks.push(untimed);
      series.peaks?.[platform]?.forEach((peak, index) => {
        if (
          peak != null &&
          liveMinutes?.[index] == null &&
          series.slots[index]?.slice(0, 10) === day
        ) {
          peaks.push(peak);
        }
      });
      if (peaks.length === 0) continue;
      compared++;
      const peak = Math.max(...peaks);
      const average =
        totals.live > 0 ? Math.round(totals.watched / totals.live) : 0;
      if (!(peak >= average)) {
        below.push(`${platform} ${day} peak ${peak}, average ${average}`);
      }
    }
  }
  if (compared === 0) {
    return skipped("no day from the daily game file with a peak in the window");
  }
  return below.length === 0
    ? ok(`${compared} day(s), each peak at or above its average`)
    : fail(
        `${below.length} of ${compared} day(s) with the average above the peak: ${list(below)}`,
      );
}

export type DayWindow = { firstDay: string; lastDay: string; days: number };

const describeWindow = (window: DayWindow) =>
  `${window.firstDay} to ${window.lastDay} (${window.days} days)`;

/**
 * Most Watched and Recent Streams cover the same whole days: the same
 * number of them, ending on `endDay` (all days as YYYY-MM-DD).
 */
export function sameWindow(
  mostWatched: DayWindow,
  recentStreams: DayWindow,
  endDay: string,
): Verdict {
  const same =
    mostWatched.days === recentStreams.days &&
    mostWatched.firstDay === recentStreams.firstDay &&
    mostWatched.lastDay === recentStreams.lastDay;
  if (!same) {
    return fail(
      `most watched ${describeWindow(mostWatched)}, recent streams ${describeWindow(recentStreams)}`,
    );
  }
  const span =
    (Date.parse(`${mostWatched.lastDay}T00:00:00Z`) -
      Date.parse(`${mostWatched.firstDay}T00:00:00Z`)) /
      DAY_MS +
    1;
  return mostWatched.lastDay === endDay && span === mostWatched.days
    ? ok(`both ${describeWindow(mostWatched)}`)
    : fail(
        `both ${describeWindow(mostWatched)}, expected ${mostWatched.days} whole days ending ${endDay}`,
      );
}

type Channel = { platform: string; platformUserId: string };
const channelKey = (channel: Channel) =>
  `${channel.platform}:${channel.platformUserId}`;

/**
 * A channel's one day in Recent Streams against its week in Most Watched.
 * Both are hours rounded the same way from minutes, and rounding keeps the
 * order, so a day above its week is a real difference at any size.
 */
export function dayWithinWeek(
  streams: (Channel & { day: string; hoursWatched: number })[],
  channels: (Channel & { hoursWatched: number })[],
): Verdict {
  const week = new Map(
    channels.map((channel) => [channelKey(channel), channel.hoursWatched]),
  );
  let compared = 0;
  const over: string[] = [];
  for (const stream of streams) {
    const hours = week.get(channelKey(stream));
    if (hours === undefined) continue;
    compared++;
    if (!(stream.hoursWatched <= hours)) {
      over.push(
        `${channelKey(stream)} ${stream.day} ${stream.hoursWatched} h, week ${hours} h`,
      );
    }
  }
  if (compared === 0) return skipped("no channel is in both lists");
  return over.length === 0
    ? ok(`${compared} stream day(s), none above its channel's week`)
    : fail(
        `${over.length} of ${compared} day(s) above the week: ${list(over)}`,
      );
}

/**
 * A channel's week in Most Watched against the sum of its days' minutes.
 * The minutes are whole numbers and add up exactly; `toHours` is the
 * service's own rounding, so the two must be equal.
 */
export function weekEqualsDays(
  channels: (Channel & { hoursWatched: number })[],
  days: (Channel & { minutesWatched: bigint })[],
  toHours: (minutes: bigint) => number,
): Verdict {
  if (channels.length === 0) {
    return skipped("no most watched channel in the window");
  }
  const minutes = new Map<string, bigint>();
  for (const day of days) {
    const key = channelKey(day);
    minutes.set(key, (minutes.get(key) ?? 0n) + day.minutesWatched);
  }
  const off = channels.flatMap((channel) => {
    const sum = minutes.get(channelKey(channel));
    const hours = sum === undefined ? null : toHours(sum);
    return hours === channel.hoursWatched
      ? []
      : [
          `${channelKey(channel)} week ${channel.hoursWatched} h, days ${hours === null ? "none" : `${hours} h`}`,
        ];
  });
  return off.length === 0
    ? ok(
        `${channels.length} channel(s), each week equal to the sum of its days`,
      )
    : fail(
        `${off.length} of ${channels.length} channel(s) differ: ${list(off)}`,
      );
}

export type SearchRow = {
  id: string;
  slug: string;
  mergedIntoId: string | null;
};

/**
 * Search results for a handle against the creator the handle resolves to:
 * that creator comes first. With `merged`, also: the first result is not a
 * merged duplicate, and no creator (a duplicate counts as the profile it was
 * merged into) is listed twice.
 */
export function searchVerdict(
  rows: SearchRow[],
  expected: { id: string; slug: string },
  merged: boolean,
): Verdict {
  const top = rows[0];
  if (!top) return fail(`no result, expected ${expected.slug}`);
  const problems: string[] = [];
  if (top.id !== expected.id) {
    problems.push(`top result ${top.slug}, expected ${expected.slug}`);
  }
  if (merged) {
    if (top.mergedIntoId !== null) {
      problems.push(`top result ${top.slug} is a merged duplicate`);
    }
    const creators = rows.map((row) => row.mergedIntoId ?? row.id);
    const twice = rows.filter(
      (_row, index) => creators.indexOf(creators[index]!) !== index,
    );
    if (twice.length > 0) {
      problems.push(
        `a creator is listed twice: ${list(twice.map((row) => row.slug))}`,
      );
    }
  }
  if (problems.length > 0) return fail(problems.join("; "));
  return ok(
    merged
      ? `top result ${top.slug}, ${rows.length} result(s), no creator twice`
      : `top result ${top.slug}`,
  );
}

/**
 * The Follower Growth chart's newest point against the header's count for
 * the platform (main channel plus the creator's other channels). Never a
 * failure: more than `tolerance` apart is reported. `otherKnown` is false
 * when the account has no figure for the other channels: the header then
 * shows the main channel alone, and the verdict says its scope is unknown.
 */
export function followerCoverage(
  headerCount: bigint,
  growthCount: bigint,
  tolerance: number,
  otherKnown: boolean,
): Verdict {
  const header = Number(headerCount);
  const growth = Number(growthCount);
  const detail = `Follower Growth ${growth}, header ${header}`;
  if (!(header > 0)) return skipped(`${detail}: no header count to compare`);
  const apart = Math.abs(growth - header) / header;
  if (apart <= tolerance) {
    return ok(
      otherKnown ? detail : `${detail} (the other channels' count is unknown)`,
    );
  }
  const gap = `${detail}, ${(apart * 100).toFixed(1)} % apart`;
  return warn(
    otherKnown
      ? gap
      : `${gap}; scope unknown: the header may leave out other channels of the creator that the chart includes`,
  );
}

/**
 * The newest published window of a ranking (`rankingDay`, its last day)
 * against the last complete day of the channel data, both YYYY-MM-DD: at
 * most `maxDaysBehind` behind it. No published window at all (null) is a
 * failure: the rankings page has nothing to show. `ranking` names it.
 */
export function rankingFreshness(
  rankingDay: string | null,
  dataDay: string,
  ranking: string,
  maxDaysBehind = 1,
): Verdict {
  if (rankingDay === null) return fail(`no published ranking for ${ranking}`);
  const behind = Math.round(
    (Date.parse(`${dataDay}T00:00:00Z`) -
      Date.parse(`${rankingDay}T00:00:00Z`)) /
      DAY_MS,
  );
  const detail = `${ranking} ends ${rankingDay}, channel data ${dataDay}`;
  if (!Number.isFinite(behind)) return fail(`${detail}: not a day`);
  return behind > maxDaysBehind
    ? fail(`${detail}: ${behind} days behind`)
    : ok(detail);
}

const LABEL: Record<Status, string> = {
  ok: "OK",
  fail: "FAIL",
  warn: "WARN",
  skipped: "SKIPPED",
  error: "ERROR",
};

/**
 * The report as plain text (stdout) and as Markdown (the GitHub job
 * summary). Keys and details are printed through neutralize. `failed` when
 * a check failed or threw, and when no check reached a comparison (none is
 * `ok` or `warn`, or nothing ran): a run that compared nothing has not
 * passed. A skipped check alone is not a failure.
 */
export function formatReport(
  title: string,
  results: Result[],
): { text: string; markdown: string; failed: boolean } {
  const count = (status: Status) =>
    results.filter((result) => result.status === status).length;
  const broken = count("fail") + count("error") > 0;
  const compared = count("ok") + count("warn") > 0;
  const outcome = broken
    ? "FAILED"
    : compared
      ? "Passed"
      : "NOT PASSED: nothing was checked";
  const summary = `${results.length} checks: ${(Object.keys(LABEL) as Status[])
    .map((status) => `${count(status)} ${status}`)
    .join(", ")}. ${outcome}.`;
  const lines = results.map((result) => ({
    label: LABEL[result.status],
    key: neutralize(result.key),
    detail: neutralize(result.detail),
  }));
  return {
    failed: broken || !compared,
    text: [
      title,
      ...lines.map(
        (line) => `${line.label.padEnd(8)}${line.key}: ${line.detail}`,
      ),
      summary,
    ].join("\n"),
    markdown: [
      `## ${title}`,
      "",
      ...lines.map((line) => `- ${line.label} ${line.key}: ${line.detail}`),
      "",
      summary,
    ].join("\n"),
  };
}
