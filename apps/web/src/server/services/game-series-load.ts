import { Prisma, type PrismaClient } from "@twitchmetrics/database";
import {
  applyGameFile,
  SLOT_MS,
  type GameFileSlot,
  type GameFileSlots,
  dailyAverageKey,
  fillOutageDays,
  getGameSeries,
  outageDays,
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
  // come from here, so the averages can leave its idle time out as well.
  const dayList: Date[] = [];
  for (
    let day = from.getTime();
    day <= input.until.getTime();
    day += 24 * 60 * 60 * 1000
  ) {
    dayList.push(new Date(day));
  }
  const dailyRows = await prisma.$queryRaw<
    { platform: string; date: Date; watched: number; live: number }[]
  >(Prisma.sql`
    SELECT platform, date, sum("minutesWatched")::float8 AS watched,
           LEAST(sum("minutesLive"), 1440)::int AS live
    FROM "ShGameDaily"
    WHERE date = ANY(${dayList}::date[])
      AND (
        (platform IN ('twitch', 'kick') AND "gameName" = ANY(${names.all}::text[]))
        OR (platform = 'yt' AND "gameName" = ANY(${names.youtube}::text[]))
      )
    GROUP BY 1, 2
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
  const days: Partial<
    Record<SeriesPlatform, Map<number, { watched: number; live: number }>>
  > = {};
  for (const row of dailyRows) {
    const series = GAME_FILE_PLATFORMS[row.platform];
    // A day with a minute series is already in the slots.
    if (!series || filled.has(`${row.platform} ${row.date.getTime()}`)) {
      continue;
    }
    (days[series] ??= new Map()).set(row.date.getTime(), {
      watched: row.watched,
      live: row.live,
    });
  }
  return { platforms, peakTotals, liveTotals, days };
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
 */
export async function loadGameSeries(
  prisma: PrismaClient,
  input: { gameId: string; since: Date; until: Date },
): Promise<GameSeries> {
  const [readings, file] = await Promise.all([
    getGameSeries(prisma, input),
    loadGameFileSlots(prisma, input),
  ]);
  const series = applyGameFile(readings, file);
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
