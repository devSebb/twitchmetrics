import { Prisma, type PrismaClient } from "@twitchmetrics/database";
import {
  applyGameFile,
  SLOT_MS,
  type DayPeaks,
  type DayTotals,
  type GameFileSlot,
  type GameFileSlots,
  dailyAverageKey,
  fillOutageDays,
  outageDays,
  readGameGrid,
  trimGameSeries,
  type GameSeries,
  type SeriesPlatform,
} from "@/server/services/game-viewer-series";
import { internalPlatformForStreamHatchet } from "@/server/services/streamhatchet-identity";
import { streamHatchetNamesForGame } from "@/server/services/streamhatchet/game-names";

const MINUTES_PER_DAY = 1440;

/**
 * A game's average viewers per platform on each of `days`, from Stream
 * Hatchet's daily totals: a day's minutes watched over its 1,440 minutes.
 * Keyed by dailyAverageKey. The game's spellings add up, and so do
 * YouTube's two codes (yt, ytg).
 */
async function loadDailyAverages(
  prisma: PrismaClient,
  gameId: string,
  days: string[],
): Promise<Map<string, number>> {
  const dates = days.map((day) => new Date(`${day}T00:00:00Z`));
  const names = await streamHatchetNamesForGame(prisma, gameId, dates[0]!);
  const averages = new Map<string, number>();
  if (names.all.length === 0) return averages;

  const rows = await prisma.$queryRaw<
    { platform: string; date: Date; minutesWatched: bigint }[]
  >(Prisma.sql`
    SELECT platform, date, sum("minutesWatched")::bigint AS "minutesWatched"
    FROM "GameDailyRollup"
    WHERE source = 'streamhatchet'
      AND date = ANY(${dates}::date[])
      AND (
        (platform IN ('twitch', 'kick') AND "gameName" = ANY(${names.all}::text[]))
        OR (platform IN ('yt', 'ytg') AND "gameName" = ANY(${names.youtube}::text[]))
      )
    GROUP BY platform, date
  `);
  for (const row of rows) {
    const platform = internalPlatformForStreamHatchet(row.platform);
    if (!platform) continue;
    const key = dailyAverageKey(
      platform as SeriesPlatform,
      row.date.toISOString().slice(0, 10),
    );
    averages.set(
      key,
      (averages.get(key) ?? 0) +
        Math.round(Number(row.minutesWatched) / MINUTES_PER_DAY),
    );
  }
  return averages;
}

/**
 * Platforms whose slots come from Stream Hatchet's per-minute game file
 * (ShGameMinuteSeries, workers/streamhatchet-profile-game.ts), by Stream
 * Hatchet's code. YouTube joined on 2026-11-30: its game file ran about 10 %
 * under its channel file until Stream Hatchet regenerated it (equal on all 90
 * days checked, 2026-11-27).
 */
const GAME_FILE_PLATFORMS: Record<string, SeriesPlatform> = {
  twitch: "twitch",
  kick: "kick",
  yt: "youtube",
};
const SLOT_MINUTES = SLOT_MS / 60_000;

/** One spelling of the game on one platform and UTC day (ShGameDaily). */
type DailyRow = {
  platform: string;
  date: Date;
  watched: number;
  live: number;
  peak: number | null;
  at: Date | null;
};

/**
 * The daily game file's rows per platform and UTC day (keyed by the day's
 * start in ms). Stream Hatchet's platform codes become ours; a platform
 * without a game file is left out, and so is a day `skip` says yes to (by
 * Stream Hatchet's code and the day's start in ms).
 *
 * `days`: the spellings' watch time added up, and their live minutes, a
 * day's 1,440 at most. `dayPeaks`: the spellings' peaks, not added up (they
 * peak at different minutes) and not reduced to the highest either: every
 * peak with its time stays, because the highest spelling can have peaked
 * outside a window a lower one peaked in (applyGameFile places each by its
 * time). Of the peaks without a time the highest stays. A day with no peak
 * has no entry.
 */
export function groupDailyRows(
  rows: DailyRow[],
  skip?: (platform: string, dayStart: number) => boolean,
): {
  days: Partial<Record<SeriesPlatform, Map<number, DayTotals>>>;
  dayPeaks: Partial<Record<SeriesPlatform, Map<number, DayPeaks>>>;
} {
  const days: Partial<Record<SeriesPlatform, Map<number, DayTotals>>> = {};
  const dayPeaks: Partial<Record<SeriesPlatform, Map<number, DayPeaks>>> = {};
  for (const row of rows) {
    const series = GAME_FILE_PLATFORMS[row.platform];
    const dayStart = row.date.getTime();
    if (!series || skip?.(row.platform, dayStart)) continue;
    const dayTotals = (days[series] ??= new Map());
    const totals = dayTotals.get(dayStart) ?? { watched: 0, live: 0 };
    dayTotals.set(dayStart, {
      watched: totals.watched + row.watched,
      live: Math.min(totals.live + row.live, MINUTES_PER_DAY),
    });
    if (row.peak === null) continue;
    const platformPeaks = (dayPeaks[series] ??= new Map());
    const peaks = platformPeaks.get(dayStart) ?? { timed: [], untimed: null };
    if (row.at) peaks.timed.push({ peak: row.peak, at: row.at.getTime() });
    else peaks.untimed = Math.max(peaks.untimed ?? 0, row.peak);
    platformPeaks.set(dayStart, peaks);
  }
  return { days, dayPeaks };
}

/**
 * The per-minute file's days inside the window, folded to 30-minute slots in
 * the database (a 30-day window is ~170,000 minute values per platform).
 * A game's spellings add up minute by minute. YouTube leaves out its video
 * categories (names.youtube).
 */
async function loadGameFileSlots(
  prisma: PrismaClient,
  input: { gameId: string; since: Date; until: Date },
): Promise<GameFileSlots> {
  const empty: GameFileSlots = {
    platforms: {},
    peakTotals: new Map(),
    liveTotals: new Map(),
    dayPeaks: {},
  };
  const from = new Date(input.since.toISOString().slice(0, 10));
  const names = await streamHatchetNamesForGame(prisma, input.gameId, from);
  if (names.all.length === 0) return empty;

  // Platform rows ('' = all platforms together, for the combined peak): the
  // highest minute of the slot and the minutes of it the game was live (a
  // minute with a channel counts, also at zero viewers: Stream Hatchet BI
  // divides by those), and for a platform its mean over the slot.
  const rows = await prisma.$queryRaw<
    {
      platform: string;
      date: Date;
      slot: number;
      viewers: number;
      channels: number;
      peak: number;
      live: number;
    }[]
  >(Prisma.sql`
    WITH per AS (
      SELECT s.platform, s.date, s."startMinute" + t.i - 1 AS minute,
             sum(t.v) AS v, sum(t.c) AS c
      FROM "ShGameMinuteSeries" s,
           unnest(s.viewers, s.channels) WITH ORDINALITY AS t(v, c, i)
      WHERE s.date BETWEEN ${from}::date AND ${input.until}::date
        AND (
          (s.platform IN ('twitch', 'kick') AND s."gameName" = ANY(${names.all}::text[]))
          OR (s.platform = 'yt' AND s."gameName" = ANY(${names.youtube}::text[]))
        )
      GROUP BY 1, 2, 3
    ),
    together AS (
      SELECT date, minute, sum(v) AS v, sum(c) AS c FROM per GROUP BY 1, 2
    )
    SELECT platform, date, (minute / ${SLOT_MINUTES}::int)::int AS slot,
           (sum(v) / ${SLOT_MINUTES}::float8)::float8 AS viewers,
           (sum(c) / ${SLOT_MINUTES}::float8)::float8 AS channels,
           max(v)::float8 AS peak,
           (count(*) FILTER (WHERE v > 0 OR c > 0))::int AS live
    FROM per GROUP BY 1, 2, 3
    UNION ALL
    SELECT '' AS platform, date, (minute / ${SLOT_MINUTES}::int)::int AS slot,
           0::float8, 0::float8, max(v)::float8,
           (count(*) FILTER (WHERE v > 0 OR c > 0))::int
    FROM together GROUP BY 2, 3
  `);
  // The daily game file has every game; the per-minute series only the days
  // a game averaged 10 viewers. A quiet day's watch time and live minutes
  // come from here, so the averages can leave its idle time out as well,
  // and so do its peaks. One row per spelling: they are grouped here
  // (groupDailyRows), because a spelling's peak counts by its own time.
  const dayList: Date[] = [];
  for (
    let day = from.getTime();
    day <= input.until.getTime();
    day += 24 * 60 * 60 * 1000
  ) {
    dayList.push(new Date(day));
  }
  const dailyRows = await prisma.$queryRaw<DailyRow[]>(Prisma.sql`
    SELECT platform, date, "minutesWatched"::float8 AS watched,
           "minutesLive" AS live, "peakViewers" AS peak,
           "peakViewersAt" AS "at"
    FROM "ShGameDaily"
    WHERE date = ANY(${dayList}::date[])
      AND (
        (platform IN ('twitch', 'kick') AND "gameName" = ANY(${names.all}::text[]))
        OR (platform = 'yt' AND "gameName" = ANY(${names.youtube}::text[]))
      )
  `);
  if (rows.length === 0 && dailyRows.length === 0) return empty;

  const platforms: Partial<Record<SeriesPlatform, Map<number, GameFileSlot>>> =
    {};
  const peakTotals = new Map<number, number>();
  const liveTotals = new Map<number, number>();
  const zero: GameFileSlot = {
    viewers: 0,
    channels: 0,
    peak: 0,
    liveMinutes: 0,
  };
  // A day a platform has in the file has all its slots: one the game was not
  // live in is zero.
  const filled = new Set<string>();
  const fillDay = (platform: string, dayStart: number) => {
    const key = `${platform} ${dayStart}`;
    if (filled.has(key)) return;
    filled.add(key);
    const series = GAME_FILE_PLATFORMS[platform];
    for (let slot = 0; slot < 1440 / SLOT_MINUTES; slot++) {
      const start = dayStart + slot * SLOT_MS;
      if (series) (platforms[series] ??= new Map()).set(start, zero);
      else {
        peakTotals.set(start, 0);
        liveTotals.set(start, 0);
      }
    }
  };
  for (const row of rows) {
    if (row.platform !== "" && !GAME_FILE_PLATFORMS[row.platform]) continue;
    fillDay(row.platform, row.date.getTime());
  }
  for (const row of rows) {
    const start = row.date.getTime() + row.slot * SLOT_MS;
    const series = GAME_FILE_PLATFORMS[row.platform];
    if (series) {
      platforms[series]!.set(start, {
        viewers: row.viewers,
        channels: row.channels,
        peak: row.peak,
        liveMinutes: row.live,
      });
    } else if (row.platform === "") {
      peakTotals.set(start, row.peak);
      liveTotals.set(start, row.live);
    }
  }
  // A day with a minute series is already in the slots, its totals and its
  // peaks: the daily file's must not change them.
  const { days, dayPeaks } = groupDailyRows(dailyRows, (platform, dayStart) =>
    filled.has(`${platform} ${dayStart}`),
  );
  return { platforms, peakTotals, liveTotals, days, dayPeaks };
}

const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

/**
 * The game page's series: Stream Hatchet's per-minute game file for the days
 * it covers (applyGameFile), our readings for the rest, and the days those
 * mostly failed filled from Stream Hatchet's daily data (fillOutageDays).
 * The daily data is read only when the window holds such a day.
 *
 * The file goes on the whole window's grid and the trim comes after it, so
 * a day or a slot only the file knows is kept (a game with no readings of
 * ours still has its file days). The outage days are looked for after the
 * trim: empty slots before the first value or after the last one are no
 * outage.
 */
export async function loadGameSeries(
  prisma: PrismaClient,
  input: { gameId: string; since: Date; until: Date },
): Promise<GameSeries> {
  const [grid, file] = await Promise.all([
    readGameGrid(prisma, input),
    loadGameFileSlots(prisma, input),
  ]);
  const series = trimGameSeries(applyGameFile(grid, file));
  const outage = outageDays(series);
  if (outage.length === 0) return series;
  // The day after too: the jobs came back a few slots into it.
  const days = [
    ...new Set(outage.flatMap((day) => [day, nextDay(day)])),
  ].sort();
  return fillOutageDays(
    series,
    days,
    await loadDailyAverages(prisma, input.gameId, days),
  );
}
