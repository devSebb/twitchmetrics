/**
 * Fills ShChannelDaily.startFollowers for the Twitch days already imported.
 *
 * WHY. Stream Hatchet BI's "New Followers - Twitch - <channel>" for a day is
 * end_followers - start_followers of the channel's row in
 * channels/twitch_helix/profile_game/day/, 0 when either is null. That
 * matched BI on 14 of 14 day values and 6 of 6 30-day totals (QA 2026-12-05:
 * emiru 17,344, rubius 222,474, hasanabi 57,166, summit1g 5,519,
 * pokimane -984, caedrel247 3,676). The importer
 * (streamhatchet-profile-game.ts) kept end_followers as "followers" and
 * dropped start_followers; it stores it from 2026-12-06 on, and this fills
 * the days before.
 *
 * HOW. Per day, newest first: our rows of the day that still lack the value
 * (platformUserId, followers) go to DuckDB, which reads start_followers and
 * end_followers from the day's Parquet files on S3 (equal on every game row
 * of a channel's day) and keeps the channels with a start_followers. The
 * result is written in chunks with one
 *   UPDATE ... FROM unnest(ids, values)
 * per chunk, on the (platform, date, platformUserId) unique index, touching
 * only rows whose value changes. "updatedAt" is left alone: nothing new
 * about the day's viewing, and no reader should treat the rows as changed.
 *
 * Resumable: a day already in the log is skipped (--redo to read it again),
 * and a day read again only updates rows still without the value. Stops
 * before writing between 05:15 and 09:00 UTC (the daily import runs then);
 * run it again afterwards to go on.
 *
 * Dry run by default: reads S3 and the database, logs the counts, writes
 * nothing.
 *
 * Usage:
 *   npx tsx --env-file=apps/web/.env.local workers/sh-start-followers-backfill.ts --date 2026-12-05
 *   npx tsx --env-file=apps/web/.env.local workers/sh-start-followers-backfill.ts --write
 *   npx tsx --env-file=apps/web/.env.local workers/sh-start-followers-backfill.ts \
 *     --start-date 2026-08-21 --end-date 2026-12-05 --write
 *
 * Flags:
 *   --date D | --start-date A --end-date B   default: every Twitch day held
 *   --write          update (otherwise dry run)
 *   --redo           read days the log already has again
 *   --any-time       write between 05:15 and 09:00 UTC too (one day right
 *                    after its import: ~90K rows, ~2 minutes)
 *   --chunk N        rows per UPDATE (default 5000)
 *   --pause-ms N     pause between UPDATEs (default 300)
 *   --log FILE       JSON lines, one per day (default
 *                    ../twitchmetrics-backups/start-followers-2026-12-06/backfill-log.jsonl)
 *   --profile P      AWS CLI profile (default streamhatchet-readonly)
 *   --work-dir DIR   scratch directory (default /tmp/sh-start-followers)
 */

import { PrismaClient } from "@prisma/client";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

const args = process.argv.slice(2);
function argValue(name: string): string | undefined {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
}

const WRITE = args.includes("--write");
const REDO = args.includes("--redo");
const ANY_TIME = args.includes("--any-time");
const CHUNK = Number.parseInt(argValue("--chunk") ?? "5000", 10) || 5000;
const PAUSE_MS = Number.parseInt(argValue("--pause-ms") ?? "300", 10);
const AWS_PROFILE = argValue("--profile") ?? "streamhatchet-readonly";
const WORK_DIR = resolve(argValue("--work-dir") ?? "/tmp/sh-start-followers");
const LOG_FILE = resolve(
  argValue("--log") ??
    `${process.cwd()}/../twitchmetrics-backups/start-followers-2026-12-06/backfill-log.jsonl`,
);
const BUCKET = "streamhatchet-aggregations";
const DB_MAX_RETRIES = 5;
/** The daily import (sh-daily, 05:30 UTC) and its follow-up steps. */
const QUIET_FROM_MINUTE = 5 * 60 + 15;
const QUIET_TO_MINUTE = 9 * 60;

// One connection on the direct URL: a long series of small writes, no pool.
const directUrl = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
const prisma = directUrl
  ? new PrismaClient({
      datasources: {
        db: {
          url: `${directUrl}${directUrl.includes("?") ? "&" : "?"}connection_limit=1`,
        },
      },
    })
  : new PrismaClient();

function log(message: string, data?: Record<string, unknown>) {
  console.log(
    `[${new Date().toISOString()}] [sh-start-followers] ${message}${
      data ? ` ${JSON.stringify(data)}` : ""
    }`,
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function inQuietWindow(now = new Date()): boolean {
  if (ANY_TIME) return false;
  const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
  return minute >= QUIET_FROM_MINUTE && minute < QUIET_TO_MINUTE;
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= DB_MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const message = err instanceof Error ? err.message : String(err);
      const retryable =
        /timed out|timeout|connection|ECONNRESET|Closed|terminat|P1001|P1017|P2024/i.test(
          message,
        );
      if (!retryable || attempt === DB_MAX_RETRIES) throw err;
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
  throw lastErr;
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDay(value: string, flag: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new Error(`${flag} must be YYYY-MM-DD, got "${value}"`);
  return new Date(`${value}T00:00:00Z`);
}

async function resolveDates(): Promise<string[]> {
  const single = argValue("--date");
  if (single) return [isoDay(parseDay(single, "--date"))];
  const start = argValue("--start-date");
  const end = argValue("--end-date");
  let from: Date;
  let to: Date;
  if (start || end) {
    if (!start || !end)
      throw new Error("--start-date and --end-date go together");
    from = parseDay(start, "--start-date");
    to = parseDay(end, "--end-date");
  } else {
    // Every Twitch day held. Dates bounded so the planner stays on the
    // (platform, date, ...) indexes.
    const [range] = await prisma.$queryRaw<
      { first: Date | null; last: Date | null }[]
    >`
      SELECT min(date) AS first, max(date) AS last FROM "ShChannelDaily"
      WHERE platform = 'twitch' AND date >= DATE '2020-01-01'
        AND date <= (now() AT TIME ZONE 'UTC')::date`;
    if (!range?.first || !range.last) return [];
    from = range.first;
    to = range.last;
  }
  const dates: string[] = [];
  for (const d = new Date(from); d <= to; d.setUTCDate(d.getUTCDate() + 1))
    dates.push(isoDay(d));
  return dates;
}

function doneDays(): Set<string> {
  if (!existsSync(LOG_FILE)) return new Set();
  const done = new Set<string>();
  for (const line of readFileSync(LOG_FILE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as { date: string; status: string };
    if (entry.status === "written") done.add(entry.date);
  }
  return done;
}

type FileCounts = {
  fileRows: number;
  fileChannels: number;
  fileChannelsWithStart: number;
  /** Our rows of the day that still lacked the value. */
  pending: number;
  /** Of those, with a start_followers in the file. */
  matched: number;
  /** Matched rows whose end_followers differs from our followers. */
  endDiffers: number;
};

/** Reads the day from S3; leaves uid,start rows to write in `${dir}/start.csv`. */
function extractDay(date: string, idsPath: string, dir: string): FileCounts {
  const [y, m, d] = date.split("-");
  const glob = `s3://${BUCKET}/channels/twitch_helix/profile_game/day/year=${y}/month=${m}/day=${d}/*`;
  const sql = `
    INSTALL httpfs; LOAD httpfs; SET s3_region='us-east-1';
    CREATE SECRET (TYPE s3, PROVIDER credential_chain${
      AWS_PROFILE ? `, PROFILE '${AWS_PROFILE}'` : ""
    });
    SET preserve_insertion_order=false;
    SET temp_directory='${dir}/duck-tmp';
    CREATE TEMP TABLE ours AS
      SELECT uid, TRY_CAST(followers AS BIGINT) AS followers
      FROM read_csv('${idsPath}', header=true, all_varchar=true);
    CREATE TEMP TABLE f AS
      SELECT CAST(user_id AS VARCHAR) AS uid,
             CAST(start_followers AS BIGINT) AS sf,
             CAST(end_followers AS BIGINT) AS ef
      FROM read_parquet('${glob}');
    CREATE TEMP TABLE fc AS
      SELECT uid, max(sf) AS sf, max(ef) AS ef FROM f GROUP BY uid;
    CREATE TEMP TABLE hit AS
      SELECT ours.uid, fc.sf, fc.ef, ours.followers
      FROM ours JOIN fc USING (uid) WHERE fc.sf IS NOT NULL;
    COPY (SELECT uid, sf FROM hit ORDER BY uid) TO '${dir}/start.csv' (HEADER, DELIMITER ',');
    SELECT json_object(
      'fileRows', (SELECT count(*) FROM f),
      'fileChannels', (SELECT count(*) FROM fc),
      'fileChannelsWithStart', (SELECT count(*) FROM fc WHERE sf IS NOT NULL),
      'pending', (SELECT count(*) FROM ours),
      'matched', (SELECT count(*) FROM hit),
      'endDiffers', (SELECT count(*) FROM hit
                     WHERE ef IS NOT NULL AND followers IS NOT NULL AND ef <> followers)
    );`;
  const out = execFileSync("duckdb", ["-noheader", "-list", "-c", sql], {
    encoding: "utf8",
    cwd: dir,
    env: AWS_PROFILE ? { ...process.env, AWS_PROFILE } : process.env,
    maxBuffer: 64 * 1024 * 1024,
  })
    .trim()
    .split("\n");
  return JSON.parse(out[out.length - 1]!) as FileCounts;
}

async function dayCounts(date: string) {
  const [row] = await withRetry(
    () =>
      prisma.$queryRaw<
        { rows: bigint; with_start: bigint; nf: bigint | null }[]
      >`
      SELECT count(*) AS rows, count("startFollowers") AS with_start,
             sum(followers - "startFollowers")::bigint AS nf
      FROM "ShChannelDaily"
      WHERE platform = 'twitch' AND date = ${date}::date`,
  );
  return {
    rows: Number(row?.rows ?? 0),
    withStart: Number(row?.with_start ?? 0),
    // Σ (followers - startFollowers) over rows with both: the day's New
    // Followers over every channel we hold, a checksum for the log.
    newFollowers: row?.nf == null ? 0 : Number(row.nf),
  };
}

type Outcome = "written" | "dry-run" | "nothing" | "quiet";

async function backfillDay(date: string): Promise<Outcome> {
  const dir = `${WORK_DIR}/${date}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  try {
    const before = await dayCounts(date);
    const pending = await withRetry(
      () =>
        prisma.$queryRaw<{ uid: string; followers: bigint | null }[]>`
        SELECT "platformUserId" AS uid, followers FROM "ShChannelDaily"
        WHERE platform = 'twitch' AND date = ${date}::date
          AND "startFollowers" IS NULL`,
    );
    const idsPath = `${dir}/ours.csv`;
    writeFileSync(
      idsPath,
      [
        "uid,followers",
        ...pending.map(
          (r) =>
            `${/[",\n]/.test(r.uid) ? `"${r.uid.replace(/"/g, '""')}"` : r.uid},${
              r.followers ?? ""
            }`,
        ),
      ].join("\n"),
    );
    const counts = extractDay(date, idsPath, dir);
    const toWrite = readFileSync(`${dir}/start.csv`, "utf8")
      .split("\n")
      .slice(1)
      .filter((line) => line.trim())
      .map((line) => {
        const i = line.lastIndexOf(",");
        let uid = line.slice(0, i);
        if (uid.startsWith('"')) uid = uid.slice(1, -1).replace(/""/g, '"');
        return { uid, sf: line.slice(i + 1) };
      });

    const entry: Record<string, unknown> = {
      date,
      ...counts,
      rowsBefore: before.rows,
      withStartBefore: before.withStart,
      readSeconds: Math.round((Date.now() - started) / 1000),
    };
    if (!WRITE || toWrite.length === 0) {
      entry.status = WRITE ? "written" : "dry-run";
      entry.updated = 0;
      if (WRITE) {
        entry.withStartAfter = before.withStart;
        entry.newFollowersAll = before.newFollowers;
        appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`);
      }
      log(WRITE ? "Nothing to write" : "Dry run", entry);
      return WRITE ? "nothing" : "dry-run";
    }

    let updated = 0;
    for (let i = 0; i < toWrite.length; i += CHUNK) {
      if (inQuietWindow()) {
        entry.status = "partial";
        entry.updated = updated;
        appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`);
        log("Daily import window (05:15-09:00 UTC): stopping", entry);
        return "quiet";
      }
      const chunk = toWrite.slice(i, i + CHUNK);
      updated += await withRetry(() =>
        prisma.$executeRawUnsafe(
          `UPDATE "ShChannelDaily" AS d SET "startFollowers" = s.sf
           FROM unnest($1::text[], $2::text[]::bigint[]) AS s(uid, sf)
           WHERE d.platform = 'twitch' AND d.date = $3::date
             AND d."platformUserId" = s.uid
             AND d."startFollowers" IS DISTINCT FROM s.sf`,
          chunk.map((r) => r.uid),
          chunk.map((r) => r.sf),
          date,
        ),
      );
      if (PAUSE_MS > 0) await sleep(PAUSE_MS);
    }
    const after = await dayCounts(date);
    entry.status = "written";
    entry.updated = updated;
    entry.withStartAfter = after.withStart;
    entry.newFollowersAll = after.newFollowers;
    entry.seconds = Math.round((Date.now() - started) / 1000);
    appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`);
    log("Day written", entry);
    return "written";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  mkdirSync(WORK_DIR, { recursive: true });
  mkdirSync(dirname(LOG_FILE), { recursive: true });
  const dates = (await resolveDates()).reverse(); // newest first
  const done = REDO ? new Set<string>() : doneDays();
  const todo = dates.filter((d) => !done.has(d));
  log("Starting", {
    write: WRITE,
    days: dates.length,
    alreadyDone: dates.length - todo.length,
    from: dates[dates.length - 1],
    to: dates[0],
    log: LOG_FILE,
  });
  const counts: Record<string, number> = {};
  let failures = 0;
  for (const date of todo) {
    if (WRITE && inQuietWindow()) {
      log("Daily import window (05:15-09:00 UTC): stopping before", { date });
      counts.quiet = (counts.quiet ?? 0) + 1;
      break;
    }
    try {
      const outcome = await backfillDay(date);
      counts[outcome] = (counts[outcome] ?? 0) + 1;
      if (outcome === "quiet") break;
    } catch (err) {
      failures++;
      log("Day failed", {
        date,
        error: (err instanceof Error ? err.message : String(err)).slice(
          0,
          2000,
        ),
      });
    }
  }
  log("Done", { ...counts, failures });
  await prisma.$disconnect();
  if (failures > 0) process.exit(1);
}

main().catch(async (err) => {
  log("Fatal", { error: err instanceof Error ? err.message : String(err) });
  await prisma.$disconnect();
  process.exit(1);
});
