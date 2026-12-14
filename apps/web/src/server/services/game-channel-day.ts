import { Prisma, type PrismaClient } from "@twitchmetrics/database";
import type { Platform } from "@twitchmetrics/database";
import { internalPlatformForStreamHatchet } from "@/server/services/streamhatchet-identity";
import { streamHatchetNamesForGame } from "@/server/services/streamhatchet/game-names";
import { completeDayWindow } from "@/server/services/streaming-stats";

/**
 * A game's channels day by day, for the game page's Most Watched Channels
 * (game-most-watched.ts, the week) and Recent Streams
 * (game-recent-streams.ts, each day). Both cards are built from the rows
 * selected here, so a channel's week is the sum of its days.
 *
 * They used to read two tables: the week from ShChannelGameDaily (Stream
 * Hatchet's own per-day file) and the days from ChannelGameDailyRollup (built
 * from the sessions file). Nothing ties the two together for the same
 * channel, game and day, and a day showed more hours than the week holding
 * it (reported 2026-12: Fortnite, TypicalGamer, Twitch).
 */

export const GAME_CHANNEL_DAYS = 7;
/** The codes ShChannelGameDaily holds (workers/streamhatchet-profile-game.ts). */
const SH_PLATFORMS = ["twitch", "kick", "yt"];
/**
 * Rows read per platform, day and name. The index on ShChannelGameDaily
 * is sorted by minutes watched within each (platform, date, gameName), so the
 * top rows of each day cost a short index read; summing every row instead
 * took 5.5 s for Just Chatting. A channel in the week's top six is far inside
 * its day's top 200 (measured 2026-11-04: GTA V's top six is identical).
 */
export const ROWS_PER_READ = 200;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A channel's time on a game on one day, under Stream Hatchet's platform code. */
export type ChannelDayRow = {
  platform: string;
  date: Date;
  platformUserId: string;
  name: string;
  creatorProfileId: string | null;
  minutesWatched: bigint;
  airtimeMinutes: number;
  peakViewers: number | null;
};

/** A stored row: one spelling of the game. */
export type ChannelGameDayRow = ChannelDayRow & { gameName: string };

/** A channel's day on the game: its spellings and feeds added up. */
export type ChannelDay = Omit<ChannelDayRow, "platform"> & {
  platform: Platform;
};

export type GameRead = { platform: string; name: string };

export type ChannelDayLookup = GameRead & {
  date: Date;
  platformUserId: string;
};

/** The two reads of ShChannelGameDaily; tests answer them from a fixture. */
export type ChannelDayReader = {
  /** The `limit` most watched rows of every read on every day. */
  topRows(
    reads: GameRead[],
    days: Date[],
    limit: number,
  ): Promise<ChannelGameDayRow[]>;
  /** The rows with these keys, where they exist. */
  rowsByKey(lookups: ChannelDayLookup[]): Promise<ChannelGameDayRow[]>;
};

export function hoursWatched(minutesWatched: bigint): number {
  return Math.round(Number(minutesWatched) / 60);
}

/**
 * What to read for a game: every spelling under every platform code.
 * YouTube leaves out its video categories (names.youtube).
 */
export function gameReads(names: {
  all: string[];
  youtube: string[];
}): GameRead[] {
  return SH_PLATFORMS.flatMap((platform) =>
    (internalPlatformForStreamHatchet(platform) === "youtube"
      ? names.youtube
      : names.all
    ).map((name) => ({ platform, name })),
  );
}

/**
 * One row per channel and day under our platform. Stream Hatchet files
 * YouTube under two codes (yt, ytg) and a game under several spellings; one
 * channel's rows for a day are one stream day, so they add up.
 */
export function mergeChannelDays(rows: ChannelDayRow[]): ChannelDay[] {
  const byChannelDay = new Map<string, ChannelDay>();
  for (const row of rows) {
    const platform = internalPlatformForStreamHatchet(row.platform);
    if (!platform) continue;
    const key = `${row.date.toISOString()}:${platform}:${row.platformUserId}`;
    const existing = byChannelDay.get(key);
    if (!existing) {
      byChannelDay.set(key, {
        platform,
        date: row.date,
        platformUserId: row.platformUserId,
        name: row.name,
        creatorProfileId: row.creatorProfileId,
        minutesWatched: row.minutesWatched,
        airtimeMinutes: row.airtimeMinutes,
        peakViewers: row.peakViewers,
      });
      continue;
    }
    existing.minutesWatched += row.minutesWatched;
    existing.airtimeMinutes += row.airtimeMinutes;
    existing.creatorProfileId ??= row.creatorProfileId;
    if (row.peakViewers !== null) {
      existing.peakViewers = Math.max(
        existing.peakViewers ?? 0,
        row.peakViewers,
      );
    }
  }
  return [...byChannelDay.values()];
}

type FullRead = GameRead & {
  date: Date;
  internalPlatform: Platform;
  platformUserIds: Set<string>;
  lowest: bigint;
};

/**
 * The reads that came back with `limit` rows, and so may hold more. A read
 * that returned fewer returned every row it has.
 */
function fullReads(topRows: ChannelGameDayRow[], limit: number): FullRead[] {
  const reads = new Map<string, FullRead>();
  for (const row of topRows) {
    const internalPlatform = internalPlatformForStreamHatchet(row.platform);
    if (!internalPlatform) continue;
    const key = JSON.stringify([
      row.platform,
      row.gameName,
      row.date.getTime(),
    ]);
    const read = reads.get(key);
    if (!read) {
      reads.set(key, {
        platform: row.platform,
        name: row.gameName,
        date: row.date,
        internalPlatform,
        platformUserIds: new Set([row.platformUserId]),
        lowest: row.minutesWatched,
      });
      continue;
    }
    read.platformUserIds.add(row.platformUserId);
    if (row.minutesWatched < read.lowest) read.lowest = row.minutesWatched;
  }
  return [...reads.values()].filter(
    (read) => read.platformUserIds.size >= limit,
  );
}

/**
 * The rows the top reads may have cut: for every channel they returned, each
 * full read that came back without it. A channel in the top 200 on six days
 * and 250th on the seventh keeps that seventh day in its week.
 */
export function cutLookups(
  topRows: ChannelGameDayRow[],
  limit: number,
): ChannelDayLookup[] {
  const channels = new Map<Platform, Set<string>>();
  for (const row of topRows) {
    const platform = internalPlatformForStreamHatchet(row.platform);
    if (!platform) continue;
    const ids = channels.get(platform) ?? new Set<string>();
    ids.add(row.platformUserId);
    channels.set(platform, ids);
  }
  return fullReads(topRows, limit).flatMap((read) =>
    [...(channels.get(read.internalPlatform) ?? [])]
      .filter((platformUserId) => !read.platformUserIds.has(platformUserId))
      .map((platformUserId) => ({
        platform: read.platform,
        name: read.name,
        date: read.date,
        platformUserId,
      })),
  );
}

/**
 * The most minutes a channel that no top read returned can have on one
 * platform on one day: in every full read its row is at most that read's
 * lowest, and the other reads hold no row of it.
 */
export type UnseenCeiling = {
  platform: Platform;
  date: Date;
  minutesWatched: bigint;
};

export function unseenCeilings(
  topRows: ChannelGameDayRow[],
  limit: number,
): UnseenCeiling[] {
  const ceilings = new Map<string, UnseenCeiling>();
  for (const read of fullReads(topRows, limit)) {
    const key = `${read.internalPlatform}:${read.date.getTime()}`;
    const ceiling = ceilings.get(key);
    if (ceiling) ceiling.minutesWatched += read.lowest;
    else {
      ceilings.set(key, {
        platform: read.internalPlatform,
        date: read.date,
        minutesWatched: read.lowest,
      });
    }
  }
  return [...ceilings.values()];
}

/**
 * Whether a channel that no top read returned could still hold one of the
 * first `limit` places of `ranked` (most watched first) over the days of
 * `unseen`. False means the ranking is exact; true means it can't be proven
 * from the rows read, not that a channel is missing.
 */
export function unseenCouldRank(
  unseen: UnseenCeiling[],
  ranked: { minutesWatched: bigint }[],
  limit: number,
): boolean {
  const byPlatform = new Map<Platform, bigint>();
  for (const ceiling of unseen) {
    byPlatform.set(
      ceiling.platform,
      (byPlatform.get(ceiling.platform) ?? 0n) + ceiling.minutesWatched,
    );
  }
  const last = ranked[limit - 1];
  return [...byPlatform.values()].some(
    (most) => most > 0n && (!last || most >= last.minutesWatched),
  );
}

/**
 * Every row of the channels that reach a day's top `limit` under some
 * platform and spelling, plus what a channel outside them could have at
 * most. The first read finds the channels; the second fetches the rows
 * it cut, so their weeks and days are whole.
 */
export async function selectChannelDayRows(
  reader: ChannelDayReader,
  reads: GameRead[],
  days: Date[],
  limit: number = ROWS_PER_READ,
): Promise<{ rows: ChannelGameDayRow[]; unseen: UnseenCeiling[] }> {
  if (reads.length === 0) return { rows: [], unseen: [] };
  const top = await reader.topRows(reads, days, limit);
  const lookups = cutLookups(top, limit);
  const cut = lookups.length > 0 ? await reader.rowsByKey(lookups) : [];
  return { rows: [...top, ...cut], unseen: unseenCeilings(top, limit) };
}

const COLUMNS = Prisma.sql`platform, date, "platformUserId", "gameName",
  coalesce("displayName", "platformUserId") AS name, "creatorProfileId",
  "minutesWatched", "airtimeMinutes", "peakViewers"`;
const ROW = Prisma.sql`t.platform, t.date, t."platformUserId", t."gameName",
  t.name, t."creatorProfileId", t."minutesWatched", t."airtimeMinutes",
  t."peakViewers"`;

/**
 * A day as text for SQL. A Date parameter is a timestamp: cast to a date
 * it lands on the day before in a session west of UTC, and the second read
 * would then return rows the first already has.
 */
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

function prismaReader(prisma: PrismaClient): ChannelDayReader {
  return {
    // One short index read per (platform, name) and day: the index is sorted
    // by minutes watched within each.
    topRows: (reads, days, limit) =>
      prisma.$queryRaw<ChannelGameDayRow[]>(Prisma.sql`
        SELECT ${ROW}
        FROM unnest(
          ${reads.map((read) => read.platform)}::text[],
          ${reads.map((read) => read.name)}::text[]
        ) AS r(platform, name)
        CROSS JOIN unnest(${days.map(isoDay)}::text[]) AS d(day)
        CROSS JOIN LATERAL (
          SELECT ${COLUMNS}
          FROM "ShChannelGameDaily"
          WHERE platform = r.platform
            AND date = d.day::date
            AND "gameName" = r.name
          ORDER BY "minutesWatched" DESC
          LIMIT ${limit}
        ) AS t`),
    // One lookup on the unique key per row. LIMIT 1 keeps Postgres from
    // turning the lookups into a join over the whole day.
    rowsByKey: (lookups) =>
      prisma.$queryRaw<ChannelGameDayRow[]>(Prisma.sql`
        SELECT ${ROW}
        FROM unnest(
          ${lookups.map((lookup) => lookup.platform)}::text[],
          ${lookups.map((lookup) => isoDay(lookup.date))}::text[],
          ${lookups.map((lookup) => lookup.platformUserId)}::text[],
          ${lookups.map((lookup) => lookup.name)}::text[]
        ) AS k(platform, day, "platformUserId", name)
        CROSS JOIN LATERAL (
          SELECT ${COLUMNS}
          FROM "ShChannelGameDaily"
          WHERE platform = k.platform
            AND date = k.day::date
            AND "platformUserId" = k."platformUserId"
            AND "gameName" = k.name
          LIMIT 1
        ) AS t`),
  };
}

export type GameChannelDays = {
  channelDays: ChannelDay[];
  unseen: UnseenCeiling[];
  /** The whole UTC days covered, as ISO dates (inclusive). */
  firstDay: string;
  lastDay: string;
};

async function readGameChannelDays(
  prisma: PrismaClient,
  gameId: string,
  lastCompleteDay: Date,
): Promise<GameChannelDays> {
  const window = completeDayWindow(GAME_CHANNEL_DAYS, lastCompleteDay);
  const days: Date[] = [];
  for (
    let day = window.start.getTime();
    day < window.end.getTime();
    day += DAY_MS
  ) {
    days.push(new Date(day));
  }
  const names = await streamHatchetNamesForGame(prisma, gameId, window.start);
  const { rows, unseen } = await selectChannelDayRows(
    prismaReader(prisma),
    gameReads(names),
    days,
  );
  return {
    channelDays: mergeChannelDays(rows),
    unseen,
    firstDay: window.start.toISOString().slice(0, 10),
    lastDay: window.lastDay.toISOString().slice(0, 10),
  };
}

const pending = new WeakMap<object, Map<string, Promise<GameChannelDays>>>();

/**
 * A game's channel days over the last 7 complete days. The game page asks
 * twice in one render, once per card: while a read is running the second
 * call gets the same one, so both cards hold the same rows.
 */
export function loadGameChannelDays(
  prisma: PrismaClient,
  gameId: string,
  lastCompleteDay: Date,
): Promise<GameChannelDays> {
  const running =
    pending.get(prisma) ?? new Map<string, Promise<GameChannelDays>>();
  pending.set(prisma, running);
  const key = `${gameId}:${lastCompleteDay.getTime()}`;
  const shared = running.get(key);
  if (shared) return shared;
  const value = readGameChannelDays(prisma, gameId, lastCompleteDay).finally(
    () => running.delete(key),
  );
  running.set(key, value);
  return value;
}
