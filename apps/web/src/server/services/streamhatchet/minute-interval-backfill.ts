import { Prisma, type PrismaClient } from "@twitchmetrics/database";
import type { MinuteIntervals } from "./minute-intervals";
import type { LeaseTx } from "./run-lease";

/**
 * workers/streamhatchet-profile-game.ts --intervals-only: fills
 * ShChannelGameDaily.minuteIntervals on days already imported, from the same
 * files, without replacing the day. It sets that one column on rows that are
 * there, where the row's stored airtime is the file's; it inserts, deletes
 * and changes nothing else (no other column, table or the source marker).
 */

/** The day's source object, as the importer records it. */
export type SourceState = { status: string; etag: string | null } | null;

/**
 * Why the day cannot be filled in place, or null if it can: only a day
 * whose import completed from the very files there now (same fingerprint)
 * holds the rows those files describe.
 */
export function intervalsOnlyRefusal(
  existing: SourceState,
  etag: string,
): string | null {
  if (!existing) return "never imported";
  if (existing.status !== "completed") return `import ${existing.status}`;
  if (existing.etag !== etag) return "files changed since the import";
  return null;
}

/**
 * A text column as the importer stores it (the worker's text()): without
 * NUL (Postgres rejects it) or lone surrogates (they break the JSON
 * protocol), trimmed, cut to max; null when nothing is left.
 */
export function storedText(
  value: string | null | undefined,
  max: number,
): string | null {
  if (value == null) return null;
  const clean = value
    .replace(/\u0000/g, "")
    .toWellFormed()
    .trim();
  return clean ? clean.slice(0, max) : null;
}

/** A channel-game row of the file, its ranges null when not valid. */
export type FileRow = {
  userId: string;
  game: string | null;
  airtime: number;
  intervals: MinuteIntervals | null;
};

/** A stored row's key: platformUserId, gameName. */
export type StoredKey = { u: string; g: string };

/** The key the importer stores a file row under (gameName via storedText). */
export function storedKey(userId: string, game: string | null): StoredKey {
  return { u: userId, g: storedText(game, 300) ?? "" };
}

/** A key as one string, for sets and maps. */
export const storedKeyId = (key: StoredKey) => `${key.u}\u0000${key.g}`;

/**
 * One row to fill: its key as the importer stored it (platformUserId,
 * gameName), the file's airtime and the row's exact minute ranges. Short
 * names: a day's rows go to Postgres as one JSON parameter per chunk.
 */
export type IntervalRow = StoredKey & { a: number; i: MinuteIntervals };

const byKeyOrder = (a: StoredKey, b: StoredKey) =>
  a.u < b.u ? -1 : a.u > b.u ? 1 : a.g < b.g ? -1 : a.g > b.g ? 1 : 0;

/**
 * The file's rows keyed as the importer stores them (gameName through
 * storedText, as in the import), in key order (the order the day's rows sit
 * in the unique index):
 * - rows: the ones to fill; a key two or more rows share (valid or not) is
 *   left out whole, since the import kept only one of them and which one
 *   cannot be told;
 * - keys: every key of the file, once each, whatever its rows;
 * - duplicateKeys: keys left out for that.
 */
export function planIntervalRows(fileRows: FileRow[]): {
  rows: IntervalRow[];
  keys: StoredKey[];
  duplicateKeys: number;
} {
  const byKey = new Map<string, { key: StoredKey; rows: FileRow[] }>();
  for (const row of fileRows) {
    const key = storedKey(row.userId, row.game);
    const id = storedKeyId(key);
    const same = byKey.get(id);
    if (same) same.rows.push(row);
    else byKey.set(id, { key, rows: [row] });
  }
  const rows: IntervalRow[] = [];
  const keys: StoredKey[] = [];
  let duplicateKeys = 0;
  for (const { key, rows: same } of byKey.values()) {
    keys.push(key);
    const [only] = same;
    if (same.length > 1) duplicateKeys++;
    else if (only?.intervals) {
      rows.push({ ...key, a: only.airtime, i: only.intervals });
    }
  }
  rows.sort(byKeyOrder);
  keys.sort(byKeyOrder);
  return { rows, keys, duplicateKeys };
}

/** Rows per statement: one JSON parameter of a few hundred KB. */
export const INTERVAL_CHUNK = 5000;

export function chunked<T>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/**
 * The (platform, day) lock every write of the day takes first in its
 * transaction (the full import and this), so two never mix.
 */
export function dayLockSql(platform: string, date: string): Prisma.Sql {
  return Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sh-profile-game:${platform}:${date}`}, 0))`;
}

/** What a chunk found: rows sent, stored rows matched, and by outcome. */
export type IntervalCounts = {
  /** Rows sent. */
  sent: number;
  /** Of those, the ones a stored row has (the rest: no row for the key). */
  matched: number;
  /** Matched, but the stored airtime is not the file's: left as it is. */
  airtimeMismatch: number;
  /** Matched with the same airtime and already these ranges. */
  unchanged: number;
  /** Set (or, on a dry run, would be). */
  updated: number;
};

/** The chunk as rows (r) and the stored rows they match (m), read only. */
function matchedRowsSql(
  platform: string,
  date: string,
  rows: IntervalRow[],
): Prisma.Sql {
  return Prisma.sql`r AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
        AS r(u text, g text, a integer, i jsonb)
    ),
    m AS (
      SELECT t."airtimeMinutes" = r.a AS same_airtime,
             t."minuteIntervals" IS NOT DISTINCT FROM r.i AS same_value
      FROM r JOIN "ShChannelGameDaily" AS t
        ON t.platform = ${platform} AND t.date = ${date}::date
       AND t."platformUserId" = r.u AND t."gameName" = r.g
    )`;
}

const COUNTS = Prisma.sql`(SELECT count(*) FROM r)::int AS sent,
       (SELECT count(*) FROM m)::int AS matched,
       (SELECT count(*) FROM m WHERE NOT same_airtime)::int AS "airtimeMismatch",
       (SELECT count(*) FROM m WHERE same_airtime AND same_value)::int AS unchanged`;

/**
 * Sets minuteIntervals on the chunk's stored rows whose airtime is the
 * file's and whose ranges differ; nothing else. Counts as of before it
 * (a data-modifying WITH: the SELECT sees the rows as they were).
 */
export function intervalUpdateSql(
  platform: string,
  date: string,
  rows: IntervalRow[],
): Prisma.Sql {
  return Prisma.sql`WITH ${matchedRowsSql(platform, date, rows)},
    up AS (
      UPDATE "ShChannelGameDaily" AS t SET "minuteIntervals" = r.i
      FROM r
      WHERE t.platform = ${platform} AND t.date = ${date}::date
        AND t."platformUserId" = r.u AND t."gameName" = r.g
        AND t."airtimeMinutes" = r.a
        AND t."minuteIntervals" IS DISTINCT FROM r.i
      RETURNING 1
    )
    SELECT ${COUNTS},
       (SELECT count(*) FROM up)::int AS updated`;
}

/** The dry run's: the same counts, read only. */
export function intervalCountSql(
  platform: string,
  date: string,
  rows: IntervalRow[],
): Prisma.Sql {
  return Prisma.sql`WITH ${matchedRowsSql(platform, date, rows)}
    SELECT ${COUNTS},
       (SELECT count(*) FROM m WHERE same_airtime AND NOT same_value)::int AS updated`;
}

/** How many of the keys no stored row of the day has; read only. */
export function keysWithoutRowSql(
  platform: string,
  date: string,
  keys: StoredKey[],
): Prisma.Sql {
  return Prisma.sql`SELECT count(*)::int AS missing
    FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS k(u text, g text)
    WHERE NOT EXISTS (
      SELECT 1 FROM "ShChannelGameDaily" AS t
      WHERE t.platform = ${platform} AND t.date = ${date}::date
        AND t."platformUserId" = k.u AND t."gameName" = k.g
    )`;
}

/**
 * The file's keys with no stored row (channels linked after the import),
 * all of them whatever their rows; chunk by chunk, read only.
 */
export async function countKeysWithoutRow(
  db: Pick<PrismaClient, "$queryRaw">,
  platform: string,
  date: string,
  keys: StoredKey[],
  chunkSize = INTERVAL_CHUNK,
): Promise<number> {
  let missing = 0;
  for (const chunk of chunked(keys, chunkSize)) {
    const [row] = await db.$queryRaw<{ missing: number }[]>(
      keysWithoutRowSql(platform, date, chunk),
    );
    if (!row) throw new Error("Stored keys count returned nothing");
    missing += Number(row.missing);
  }
  return missing;
}

function addCounts(total: IntervalCounts, more: IntervalCounts | undefined) {
  if (!more) throw new Error("Minute ranges statement returned no counts");
  for (const key of Object.keys(total) as (keyof IntervalCounts)[]) {
    total[key] += Number(more[key]);
  }
}

const noCounts = (): IntervalCounts => ({
  sent: 0,
  matched: 0,
  airtimeMismatch: 0,
  unchanged: 0,
  updated: 0,
});

/**
 * Inside the day's transaction (runDayTransaction: fenced by the run lease,
 * which runs first): the day's lock, then the rows chunk by chunk.
 */
export async function applyIntervalUpdates(
  tx: Pick<LeaseTx, "$executeRaw" | "$queryRaw">,
  platform: string,
  date: string,
  rows: IntervalRow[],
  chunkSize = INTERVAL_CHUNK,
): Promise<IntervalCounts> {
  await tx.$executeRaw(dayLockSql(platform, date));
  const total = noCounts();
  for (const chunk of chunked(rows, chunkSize)) {
    const [counts] = await tx.$queryRaw<IntervalCounts[]>(
      intervalUpdateSql(platform, date, chunk),
    );
    addCounts(total, counts);
  }
  return total;
}

/** Dry run: what applyIntervalUpdates would do, reading only. */
export async function countIntervalUpdates(
  db: Pick<PrismaClient, "$queryRaw">,
  platform: string,
  date: string,
  rows: IntervalRow[],
  chunkSize = INTERVAL_CHUNK,
): Promise<IntervalCounts> {
  const total = noCounts();
  for (const chunk of chunked(rows, chunkSize)) {
    const [counts] = await db.$queryRaw<IntervalCounts[]>(
      intervalCountSql(platform, date, chunk),
    );
    addCounts(total, counts);
  }
  return total;
}
