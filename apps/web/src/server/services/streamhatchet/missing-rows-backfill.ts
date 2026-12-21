import { Prisma, type PrismaClient } from "@twitchmetrics/database";
import { readLines } from "./json-lines";
import {
  chunked,
  dayLockSql,
  INTERVAL_CHUNK,
  storedKey,
  storedKeyId,
  type StoredKey,
} from "./minute-interval-backfill";
import type { ShPlatform } from "./profile-game-channels";
import {
  channelDayRow,
  channelGameRow,
  newMinuteIntervalCounts,
  type ChannelDayLine,
  type ChannelGameLine,
  type MinuteIntervalCounts,
} from "./profile-game-rows";
import type { LeaseTx } from "./run-lease";

/**
 * workers/streamhatchet-profile-game.ts --missing-rows-only: adds the
 * ShChannelGameDaily and ShChannelDaily rows a day already imported lacks
 * (channels linked to a profile after the import), from the same files and
 * with the full import's own builders (profile-game-rows.ts). It inserts
 * only rows whose stored key is not there; it updates and deletes nothing,
 * and touches no other table and not the source marker.
 */

/** The run modes that cannot go together, or null when they can. */
export function conflictingModes(flags: {
  force: boolean;
  intervalsOnly: boolean;
  missingRowsOnly: boolean;
}): string | null {
  const on = (
    [
      ["--force", flags.force],
      ["--intervals-only", flags.intervalsOnly],
      ["--missing-rows-only", flags.missingRowsOnly],
    ] as const
  )
    .filter(([, set]) => set)
    .map(([name]) => name);
  if (on.length < 2) return null;
  return `${on.join(" and ")} go apart: --intervals-only and --missing-rows-only work on days already imported from unchanged files; a changed day needs a full --force re-import`;
}

/** The day's keys as the files give them, each once. */
export type MissingRowsPlan = {
  /** cg.json lines. */
  channelGames: number;
  /** cd.json lines. */
  channelDays: number;
  /**
   * Channel-game keys as stored (storedKey), key order. A key two or more
   * lines share is left out whole, as --intervals-only does: which one the
   * import would have kept cannot be told.
   */
  channelGameKeys: StoredKey[];
  duplicateKeys: number;
  /** Channels (platformUserId), sorted; one that came twice is left out. */
  channels: string[];
  duplicateChannels: number;
};

/** Keys that came once, sorted by their id, and how many came more often. */
function once<K>(
  items: K[],
  id: (item: K) => string,
): { unique: K[]; duplicates: number } {
  const seen = new Map<string, { item: K; times: number }>();
  for (const item of items) {
    const key = id(item);
    const entry = seen.get(key);
    if (entry) entry.times++;
    else seen.set(key, { item, times: 1 });
  }
  const unique: [string, K][] = [];
  let duplicates = 0;
  for (const [key, { item, times }] of seen) {
    if (times > 1) duplicates++;
    else unique.push([key, item]);
  }
  unique.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { unique: unique.map(([, item]) => item), duplicates };
}

/** Reads the day's cg.json and cd.json (in dir) for their keys. */
export async function planMissingRows(dir: string): Promise<MissingRowsPlan> {
  const gameKeys: StoredKey[] = [];
  for await (const line of readLines(`${dir}/cg.json`)) {
    const r = JSON.parse(line) as ChannelGameLine;
    gameKeys.push(storedKey(r.user_id, r.game));
  }
  const users: string[] = [];
  for await (const line of readLines(`${dir}/cd.json`)) {
    users.push((JSON.parse(line) as ChannelDayLine).user_id);
  }
  const games = once(gameKeys, storedKeyId);
  const channels = once(users, (u) => u);
  return {
    channelGames: gameKeys.length,
    channelDays: users.length,
    channelGameKeys: games.unique,
    duplicateKeys: games.duplicates,
    channels: channels.unique,
    duplicateChannels: channels.duplicates,
  };
}

/** The keys of the chunk no ShChannelGameDaily row of the day has; read only. */
export function absentChannelGameKeysSql(
  platform: string,
  date: string,
  keys: StoredKey[],
): Prisma.Sql {
  return Prisma.sql`SELECT k.u, k.g
    FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS k(u text, g text)
    WHERE NOT EXISTS (
      SELECT 1 FROM "ShChannelGameDaily" AS t
      WHERE t.platform = ${platform} AND t.date = ${date}::date
        AND t."platformUserId" = k.u AND t."gameName" = k.g
    )`;
}

/** The channels of the chunk no ShChannelDaily row of the day has; read only. */
export function absentChannelsSql(
  platform: string,
  date: string,
  channels: string[],
): Prisma.Sql {
  return Prisma.sql`SELECT k.u
    FROM jsonb_array_elements_text(${JSON.stringify(channels)}::jsonb) AS k(u)
    WHERE NOT EXISTS (
      SELECT 1 FROM "ShChannelDaily" AS t
      WHERE t.platform = ${platform} AND t.date = ${date}::date
        AND t."platformUserId" = k.u
    )`;
}

/** The plan's keys with no stored row, as storedKeyId / platformUserId. */
export type AbsentKeys = { channelGames: Set<string>; channels: Set<string> };

/** Which of the plan's keys have no stored row; chunk by chunk, read only. */
export async function findAbsentKeys(
  db: Pick<PrismaClient, "$queryRaw">,
  platform: string,
  date: string,
  plan: Pick<MissingRowsPlan, "channelGameKeys" | "channels">,
  chunkSize = INTERVAL_CHUNK,
): Promise<AbsentKeys> {
  const channelGames = new Set<string>();
  for (const chunk of chunked(plan.channelGameKeys, chunkSize)) {
    const rows = await db.$queryRaw<StoredKey[]>(
      absentChannelGameKeysSql(platform, date, chunk),
    );
    for (const row of rows) channelGames.add(storedKeyId(row));
  }
  const channels = new Set<string>();
  for (const chunk of chunked(plan.channels, chunkSize)) {
    const rows = await db.$queryRaw<{ u: string }[]>(
      absentChannelsSql(platform, date, chunk),
    );
    for (const row of rows) channels.add(row.u);
  }
  return { channelGames, channels };
}

/** Rows per insert, as the full import. */
export const MISSING_ROWS_BATCH = 2000;

export type MissingRowsResult = {
  /** Keys with no stored row, found under the day's lock. */
  missingChannelGames: number;
  missingChannels: number;
  /** Rows inserted. */
  channelGamesInserted: number;
  channelsInserted: number;
  /** Rows sent but not inserted (a row with the key was there after all). */
  channelGameConflicts: number;
  channelConflicts: number;
  /** The inserted channel-game rows by how their minute ranges came out. */
  minuteIntervals: MinuteIntervalCounts;
  ms: { lock: number; find: number; cg: number; cd: number };
};

/** Streams path's lines; inserts those keep() takes, in batches. */
async function insertSome<Line, Data>(
  path: string,
  keep: (line: Line) => boolean,
  build: (line: Line) => Data,
  insert: (data: Data[]) => Promise<{ count: number }>,
  batchSize: number,
): Promise<{ sent: number; inserted: number }> {
  let batch: Data[] = [];
  let sent = 0;
  let inserted = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const data = batch;
    batch = [];
    sent += data.length;
    inserted += (await insert(data)).count;
  };
  for await (const text of readLines(path)) {
    const line = JSON.parse(text) as Line;
    if (!keep(line)) continue;
    batch.push(build(line));
    if (batch.length >= batchSize) await flush();
  }
  await flush();
  return { sent, inserted };
}

/**
 * Inside the day's transaction (runDayTransaction: fenced by the run lease,
 * which runs first): the day's lock, then which keys have no row, then
 * those rows from dir's cg.json and cd.json, built as the full import
 * builds them, inserted with ON CONFLICT DO NOTHING (skipDuplicates).
 */
export async function applyMissingRows(
  tx: Pick<
    LeaseTx,
    "$executeRaw" | "$queryRaw" | "shChannelGameDaily" | "shChannelDaily"
  >,
  platform: ShPlatform,
  date: string,
  dir: string,
  plan: Pick<MissingRowsPlan, "channelGameKeys" | "channels">,
  { chunkSize = INTERVAL_CHUNK, batchSize = MISSING_ROWS_BATCH } = {},
): Promise<MissingRowsResult> {
  let mark = Date.now();
  const lap = () => {
    const now = Date.now();
    const ms = now - mark;
    mark = now;
    return ms;
  };
  await tx.$executeRaw(dayLockSql(platform, date));
  const lockMs = lap();
  const absent = await findAbsentKeys(tx, platform, date, plan, chunkSize);
  const findMs = lap();

  const day = new Date(`${date}T00:00:00Z`);
  const minuteIntervals = newMinuteIntervalCounts();
  const cg = await insertSome(
    `${dir}/cg.json`,
    (r: ChannelGameLine) =>
      absent.channelGames.has(storedKeyId(storedKey(r.user_id, r.game))),
    (r) => channelGameRow(platform, day, r, minuteIntervals),
    (data) => tx.shChannelGameDaily.createMany({ data, skipDuplicates: true }),
    batchSize,
  );
  const cgMs = lap();
  const cd = await insertSome(
    `${dir}/cd.json`,
    (r: ChannelDayLine) => absent.channels.has(r.user_id),
    (r) => channelDayRow(platform, day, r),
    (data) => tx.shChannelDaily.createMany({ data, skipDuplicates: true }),
    batchSize,
  );
  const cdMs = lap();

  return {
    missingChannelGames: absent.channelGames.size,
    missingChannels: absent.channels.size,
    channelGamesInserted: cg.inserted,
    channelsInserted: cd.inserted,
    channelGameConflicts: cg.sent - cg.inserted,
    channelConflicts: cd.sent - cd.inserted,
    minuteIntervals,
    ms: { lock: lockMs, find: findMs, cg: cgMs, cd: cdMs },
  };
}
