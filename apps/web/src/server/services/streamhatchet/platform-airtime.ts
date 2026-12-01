/**
 * A creator's 30-day airtime on one platform when they have several channels
 * live on it. Stream Hatchet's totals file (ShLiveMetric) has a row per
 * channel and one for the whole creator, nothing per platform, and adding the
 * channel rows counts the time two channels were live together twice (957
 * hours in a 720-hour window). The stream sessions say when each channel was
 * live, so the time is counted once here.
 *
 * Imported by workers/build-rankings.ts as well: no `@/` imports.
 */
import { Prisma, type PrismaClient } from "@twitchmetrics/database";

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 30;
/** How far before the window a stream can start and still touch it. */
const SESSION_LOOKBACK_DAYS = 60;

/** Session rows use both of YouTube's codes; the totals file only `yt`. */
const SESSION_PLATFORMS: Record<string, string[]> = {
  twitch: ["twitch"],
  kick: ["kick"],
  yt: ["yt", "ytg"],
};

/**
 * Between the longest channel and the sum of the channels: the sessions and
 * the totals file are two exports, and a stream missing from the sessions
 * must not take a creator below what one channel alone was live.
 * Exported for tests.
 */
export function clampMergedAirtime(
  mergedMinutes: number | null,
  longestChannelMinutes: number,
  sumMinutes: number,
): number {
  const ceiling = Math.min(sumMinutes, WINDOW_DAYS * 1440);
  if (mergedMinutes === null) return Math.max(longestChannelMinutes, 0);
  return Math.min(Math.max(mergedMinutes, longestChannelMinutes), ceiling);
}

/**
 * Airtime in minutes, by profile id, for the creators with two or more
 * channels live on `shPlatform` (Stream Hatchet's code) in the 30 days ending
 * on `date`. Creators with one channel are absent: their row is the answer.
 */
export async function loadMergedPlatformAirtime(
  db: PrismaClient,
  opts: { date: Date; shPlatform: string; creatorProfileIds?: string[] },
): Promise<Map<string, number>> {
  const start = new Date(opts.date.getTime() - (WINDOW_DAYS - 1) * DAY_MS);
  const end = new Date(opts.date.getTime() + DAY_MS);
  const lookback = new Date(start.getTime() - SESSION_LOOKBACK_DAYS * DAY_MS);
  const codes = SESSION_PLATFORMS[opts.shPlatform] ?? [opts.shPlatform];
  const only = opts.creatorProfileIds
    ? Prisma.sql`AND m."creatorProfileId" = ANY(${opts.creatorProfileIds}::uuid[])`
    : Prisma.empty;
  const rows = await db.$queryRaw<
    { id: string; total: number; longest: number; merged: number | null }[]
  >(Prisma.sql`
    WITH multi AS (
      SELECT m."creatorProfileId" AS id,
             SUM(m."airtimeMinutes30d")::float8 AS total,
             MAX(m."airtimeMinutes30d")::float8 AS longest,
             array_agg(m."platformUserId") AS users
      FROM "ShLiveMetric" m
      WHERE m.date = ${opts.date}::date AND m.level = 'channel'
        AND m.platform = ${opts.shPlatform}
        AND m."airtimeMinutes30d" > 0 ${only}
      GROUP BY 1
      HAVING count(*) > 1
    ),
    live AS (
      SELECT multi.id,
             range_agg(tsrange(
               GREATEST(f."streamBeginsAt", ${start}::timestamp),
               LEAST(f."streamEndsAt", ${end}::timestamp)
             )) AS spans
      FROM multi
      JOIN "StreamSessionFact" f
        ON f.platform = ANY(${codes}::text[])
       AND f."platformUserId" = ANY(multi.users)
      WHERE f."partitionDate" >= ${lookback}::date
        AND f."partitionDate" < ${end}::date
        AND f."streamEndsAt" > ${start}::timestamp
        AND f."streamBeginsAt" < ${end}::timestamp
        AND f."streamEndsAt" > f."streamBeginsAt"
      GROUP BY 1
    )
    SELECT multi.id::text AS id, multi.total, multi.longest,
           (SELECT SUM(EXTRACT(EPOCH FROM upper(span) - lower(span)) / 60)
            FROM unnest(live.spans) AS span)::float8 AS merged
    FROM multi LEFT JOIN live ON live.id = multi.id
  `);
  const airtime = new Map<string, number>();
  for (const row of rows) {
    airtime.set(
      row.id,
      Math.round(clampMergedAirtime(row.merged, row.longest, row.total)),
    );
  }
  return airtime;
}
