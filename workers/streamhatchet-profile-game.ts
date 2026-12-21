/**
 * Stream Hatchet's own daily aggregates.
 *
 *   s3://streamhatchet-aggregations/channels/{twitch_helix,yt,kick}/profile_game/day/year=YYYY/month=MM/day=DD/
 *     one row per channel per game per UTC day, with the viewers minute by
 *     minute. Twitch: ~30 Parquet files. YouTube, Kick: one CSV.
 *   s3://streamhatchet-aggregations/games/{twitch,yt,kick}/viewership/year=YYYY/month=MM/day=DD/YYYY-MM-DD.csv
 *     one row per game: viewers and live channels minute by minute.
 *
 * The sessions file (streamhatchet-ingest.ts) leaves out most small channels,
 * so game totals built from it ran 10-25 % under Stream Hatchet BI, and a
 * game's peak was its biggest channel's peak. These files are what BI itself
 * shows (Stream Hatchet review, 2026-11-25; access 2026-11-26).
 *
 * Written to their own tables (ShChannelGameDaily, ShChannelDaily,
 * ShGameDaily, ShGameMinuteSeries). Channel rows are kept only for channels
 * we hold a profile for; game totals come from the game file and so count
 * every channel.
 *
 * DuckDB reads the day straight from S3 and does the arithmetic; Node only
 * writes the result. A (platform, day) is imported once; it is imported
 * again when Stream Hatchet replaces a file (the ETags change).
 *
 * The files land at about 00:30 UTC (channels) and 03:10 UTC (games) for the
 * day just ended. A day whose files are not both there is skipped and picked
 * up by the next run.
 *
 * Dry run by default: prints the day's totals and writes nothing.
 *
 * One writing run at a time (--write): the daily job (sh-daily-sessions.yml)
 * and any manual run take the same lease, an IngestionRun row of jobType
 * "streamhatchet-profile-game" (services/streamhatchet/run-lease.ts). A run
 * that starts while another holds it writes nothing and exits 1 ("Another
 * run of the importer is writing", with who holds it and until when): start
 * it again once that run has finished. A run that died holds it until it
 * expires (2 h after its last renewal). A manual backfill is any --write run
 * of this file from an up-to-date checkout (older code takes no lease):
 *   npx tsx --env-file=apps/web/.env.local workers/streamhatchet-profile-game.ts \
 *     --days 30 --force --write --series-days 45
 *
 * A day is written in one transaction of at most 60 minutes. A database
 * hiccup is retried (each retry logged as "DB retry"), but a day's
 * transaction only if it failed within 2 minutes: a longer one that fails
 * fails the day, and the next run picks it up. "Day written" gives the
 * attempts and the time of each step.
 *
 * --intervals-only fills ShChannelGameDaily.minuteIntervals on days already
 * imported, without replacing them: only on days whose import completed from
 * the files there now (others: "needs a full --force re-import"), only on
 * stored rows whose airtime is the file's, and nothing else. Dry run unless
 * --write; not with --force. Per day it logs the rows matched, updated,
 * unchanged, skipped (airtime differs), invalid, and the file's rows with no
 * stored row (channels linked after the import).
 *
 * --missing-rows-only adds, to days already imported, the ShChannelGameDaily
 * and ShChannelDaily rows they lack: channels linked to a profile after the
 * day was imported (the import keeps only channels we hold then). Same day
 * rules as --intervals-only; the rows are built by the full import's own
 * code, in one transaction per day, and only keys with no stored row are
 * inserted. Nothing is updated or deleted; ShGameDaily (built from the game
 * file, so already counting every channel), the series and the source
 * marker are left alone. A key two file rows share is skipped. Dry run
 * unless --write; not with --force or --intervals-only. Per day it logs the
 * keys missing, rows inserted, duplicates, conflicts, attempts and timings.
 *
 * Usage:
 *   npx tsx --env-file=apps/web/.env.local workers/streamhatchet-profile-game.ts --date 2026-11-24
 *   npx tsx --env-file=apps/web/.env.local workers/streamhatchet-profile-game.ts --days 3 --write
 *   npx tsx --env-file=apps/web/.env.local workers/streamhatchet-profile-game.ts \
 *     --platform twitch --start-date 2026-08-28 --end-date 2026-11-25 --write
 *   npx tsx --env-file=apps/web/.env.local workers/streamhatchet-profile-game.ts \
 *     --days 30 --intervals-only --write
 *   npx tsx --env-file=apps/web/.env.local workers/streamhatchet-profile-game.ts \
 *     --days 30 --missing-rows-only --write
 *
 * Flags:
 *   --platform twitch|kick|yt|all   default all
 *   --date D | --start-date A --end-date B | --days N (N days ending yesterday UTC, default 3)
 *   --write              store the day (otherwise dry run)
 *   --force              import again although the files have not changed
 *   --intervals-only     only fill minuteIntervals on imported days (see above)
 *   --missing-rows-only  only add the channel rows imported days lack (see above)
 *   --series-days N      keep the per-minute game series only for days within
 *                        N days of today (default 30)
 *   --profile P          AWS CLI profile (default streamhatchet-readonly;
 *                        "" = credentials from the environment, as on GitHub)
 *   --work-dir DIR       scratch directory (default: a new one under the OS temp dir)
 */

import { PrismaClient, type Prisma } from "@prisma/client";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalProfileId } from "../apps/web/src/server/services/identity/canonical-profile";
import {
  channelDayRow,
  channelGameMinuteIntervals,
  channelGameRow,
  epoch,
  newMinuteIntervalCounts,
  type ChannelDayLine,
  type ChannelGameLine,
  type MinuteIntervalCounts,
} from "../apps/web/src/server/services/streamhatchet/profile-game-rows";
import {
  channelDaySql,
  channelSource,
  type ShPlatform,
} from "../apps/web/src/server/services/streamhatchet/profile-game-channels";
import {
  insertJsonLines,
  readLines,
} from "../apps/web/src/server/services/streamhatchet/json-lines";
import {
  acquireLease,
  LeaseLost,
  type Lease,
} from "../apps/web/src/server/services/streamhatchet/run-lease";
import {
  describeError,
  recordDayFailure,
  runDayTransaction,
  withRetry as withDbRetry,
} from "../apps/web/src/server/services/streamhatchet/db-retry";
import {
  applyIntervalUpdates,
  countIntervalUpdates,
  countKeysWithoutRow,
  dayLockSql,
  intervalsOnlyRefusal,
  planIntervalRows,
  storedText,
  type FileRow,
  type IntervalCounts,
} from "../apps/web/src/server/services/streamhatchet/minute-interval-backfill";
import {
  applyMissingRows,
  conflictingModes,
  findAbsentKeys,
  planMissingRows,
} from "../apps/web/src/server/services/streamhatchet/missing-rows-backfill";

const prisma = new PrismaClient();
const args = process.argv.slice(2);

const BUCKET = "streamhatchet-aggregations";
const DATASET = "profile_game";
const ALL_PLATFORMS: ShPlatform[] = ["twitch", "kick", "yt"];
/** Folder of the channel files, per platform. */
const CHANNEL_FOLDER: Record<ShPlatform, string> = {
  twitch: "twitch_helix",
  kick: "kick",
  yt: "yt",
};
/** PlatformAccount.platform for each Stream Hatchet platform name. */
const OUR_PLATFORM: Record<ShPlatform, "twitch" | "kick" | "youtube"> = {
  twitch: "twitch",
  kick: "kick",
  yt: "youtube",
};
/** A game keeps its per-minute series when it averaged this many viewers. */
const SERIES_MIN_MINUTES_WATCHED = 10 * 1440;
const INSERT_BATCH = 2000;

function argValue(name: string): string | undefined {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
}

function log(message: string, data?: Record<string, unknown>) {
  console.log(
    `[${new Date().toISOString()}] [sh-profile-game] ${message}${
      data ? ` ${JSON.stringify(data)}` : ""
    }`,
  );
}

const write = args.includes("--write");
const force = args.includes("--force");
const intervalsOnly = args.includes("--intervals-only");
const missingRowsOnly = args.includes("--missing-rows-only");
const awsProfile = argValue("--profile") ?? "streamhatchet-readonly";
const workDirArg = argValue("--work-dir");
/** Scratch root: --work-dir, else a new private directory for this run. */
const workDir = workDirArg ?? mkdtempSync(join(tmpdir(), "sh-profile-game-"));
/** Removes the default scratch root on any way out; a --work-dir is kept. */
function removeOwnWorkDir() {
  if (!workDirArg) rmSync(workDir, { recursive: true, force: true });
}
const seriesDays = Number.parseInt(argValue("--series-days") ?? "30", 10);

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDay(value: string, flag: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new Error(`${flag} must be YYYY-MM-DD, got "${value}"`);
  return new Date(`${value}T00:00:00Z`);
}

function resolveDates(): string[] {
  const single = argValue("--date");
  if (single) return [isoDay(parseDay(single, "--date"))];
  const start = argValue("--start-date");
  const end = argValue("--end-date");
  const yesterday = new Date();
  yesterday.setUTCHours(0, 0, 0, 0);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  let from: Date;
  let to: Date;
  if (start || end) {
    if (!start || !end)
      throw new Error("--start-date and --end-date go together");
    from = parseDay(start, "--start-date");
    to = parseDay(end, "--end-date");
  } else {
    const days = Math.max(1, Number.parseInt(argValue("--days") ?? "3", 10));
    to = yesterday;
    from = new Date(to);
    from.setUTCDate(from.getUTCDate() - (days - 1));
  }
  const dates: string[] = [];
  for (const d = new Date(from); d <= to; d.setUTCDate(d.getUTCDate() + 1))
    dates.push(isoDay(d));
  return dates;
}

function resolvePlatforms(): ShPlatform[] {
  const value = argValue("--platform") ?? "all";
  if (value === "all") return ALL_PLATFORMS;
  if (!ALL_PLATFORMS.includes(value as ShPlatform))
    throw new Error(`--platform must be twitch, kick, yt or all`);
  return [value as ShPlatform];
}

// ─── S3 ──────────────────────────────────────────────────────────────────────

function awsEnv(): NodeJS.ProcessEnv {
  return awsProfile ? { ...process.env, AWS_PROFILE: awsProfile } : process.env;
}

type S3Object = { key: string; etag: string; size: number };

function listObjects(prefix: string): S3Object[] {
  const out = execFileSync(
    "aws",
    [
      "s3api",
      "list-objects-v2",
      "--bucket",
      BUCKET,
      "--prefix",
      prefix,
      "--query",
      "Contents[].{key:Key,etag:ETag,size:Size}",
      "--output",
      "json",
    ],
    { encoding: "utf8", env: awsEnv(), maxBuffer: 16 * 1024 * 1024 },
  ).trim();
  const parsed = out && out !== "null" ? (JSON.parse(out) as S3Object[]) : [];
  return parsed.filter((o) => o.size > 0);
}

function dayPath(date: string): string {
  const [y, m, d] = date.split("-");
  return `year=${y}/month=${m}/day=${d}/`;
}

const channelPrefix = (platform: ShPlatform, date: string) =>
  `channels/${CHANNEL_FOLDER[platform]}/profile_game/day/${dayPath(date)}`;
const gamePrefix = (platform: ShPlatform, date: string) =>
  `games/${platform}/viewership/${dayPath(date)}`;

// ─── Our accounts ────────────────────────────────────────────────────────────

/**
 * user_id,creator_profile_id of every account we hold on the platform, into
 * this invocation's own directory: another run rewriting a shared file could
 * leave this one reading part of the list.
 */
async function exportAccounts(
  platform: ShPlatform,
  runDir: string,
): Promise<string> {
  const path = `${runDir}/accounts-${platform}.csv`;
  const lines = ["user_id,creator_profile_id"];
  let cursor: string | null = null;
  for (;;) {
    const rows: {
      id: string;
      platformUserId: string;
      creatorProfile: { id: string; mergedIntoId: string | null };
    }[] = await prisma.platformAccount.findMany({
      where: { platform: OUR_PLATFORM[platform] },
      select: {
        id: true,
        platformUserId: true,
        creatorProfile: { select: { id: true, mergedIntoId: true } },
      },
      orderBy: { id: "asc" },
      take: 50_000,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (rows.length === 0) break;
    for (const r of rows) {
      const uid = /[",\n]/.test(r.platformUserId)
        ? `"${r.platformUserId.replace(/"/g, '""')}"`
        : r.platformUserId;
      lines.push(`${uid},${canonicalProfileId(r.creatorProfile)}`);
    }
    cursor = rows[rows.length - 1]!.id;
    if (rows.length < 50_000) break;
  }
  writeFileSync(path, lines.join("\n"));
  log("Exported our accounts", { platform, accounts: lines.length - 1 });
  return path;
}

// ─── DuckDB ──────────────────────────────────────────────────────────────────

function duckdb(sql: string): string {
  return execFileSync("duckdb", ["-noheader", "-list", "-c", sql], {
    encoding: "utf8",
    env: awsEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
}

type DayTotals = {
  rows: number;
  channels: number;
  minutesWatched: number;
  heldRows: number;
  heldChannels: number;
  heldMinutesWatched: number;
  /** Our rows whose viewership is not a list of [epoch, viewers] pairs. */
  heldMalformedViewership: number;
  games: number;
  gameMinutesWatched: number;
};

/** Reads the day from S3 and leaves cg/cd/gd/gs .json (one row per line) in dir. */
function buildDay(
  platform: ShPlatform,
  date: string,
  accountsPath: string,
  dir: string,
  withSeries: boolean,
): DayTotals {
  const dayStart = Date.parse(`${date}T00:00:00Z`) / 1000;
  const gameFile = `s3://${BUCKET}/${gamePrefix(platform, date)}${date}.csv`;
  const sql = `
    INSTALL httpfs; LOAD httpfs; SET s3_region='us-east-1';
    CREATE SECRET (TYPE s3, PROVIDER credential_chain${
      awsProfile ? `, PROFILE '${awsProfile}'` : ""
    });
    SET preserve_insertion_order=false;
    SET temp_directory='${dir}/duck-tmp';

    CREATE TEMP TABLE acc AS
      SELECT user_id, any_value(creator_profile_id) AS creator_profile_id
      FROM read_csv('${accountsPath}', header=true, all_varchar=true) GROUP BY 1;
    CREATE TEMP TABLE raw AS ${channelSource(
      platform,
      `s3://${BUCKET}/${channelPrefix(platform, date)}*`,
    )};

    -- every channel counts for a game's channel count and genres
    CREATE TEMP TABLE game_meta AS
      SELECT COALESCE(game, '') AS game, count(DISTINCT user_id) AS channel_count,
             list_distinct(flatten(list(game_genres))) AS genres
      FROM raw GROUP BY 1;

    ${channelDaySql(platform, dayStart, dir)}

    -- the game file
    CREATE TEMP TABLE gf AS
      SELECT COALESCE(game, '') AS game, CAST(game_id AS VARCHAR) AS game_id,
             CAST(viewership AS BIGINT[][]) AS v, CAST(channelship AS BIGINT[][]) AS c
      FROM read_csv('${gameFile}', header=true,
        types={'game':'VARCHAR','game_id':'VARCHAR','viewership':'VARCHAR','channelship':'VARCHAR'});
    CREATE TEMP TABLE gv AS
      SELECT game, p[1] AS ts, sum(p[2]) AS v FROM (SELECT game, unnest(v) AS p FROM gf) GROUP BY 1, 2;
    CREATE TEMP TABLE gc AS
      SELECT game, p[1] AS ts, sum(p[2]) AS c FROM (SELECT game, unnest(c) AS p FROM gf) GROUP BY 1, 2;
    CREATE TEMP TABLE gm AS
      SELECT COALESCE(gv.game, gc.game) AS game, COALESCE(gv.ts, gc.ts) AS ts,
             COALESCE(gv.v, 0) AS v, COALESCE(gc.c, 0) AS c
      FROM gv FULL JOIN gc ON gv.game = gc.game AND gv.ts = gc.ts;
    CREATE TEMP TABLE gd AS
      SELECT gm.game, (SELECT any_value(game_id) FROM gf WHERE gf.game = gm.game) AS game_id,
             sum(v) AS mw, count(*) AS minutes_live, max(v) AS peak, arg_max(ts, v) AS peak_ts,
             sum(c) AS airtime, max(c) AS peak_channels
      FROM gm GROUP BY gm.game;
    COPY (
      SELECT gd.*, game_meta.channel_count, COALESCE(game_meta.genres, CAST([] AS VARCHAR[])) AS genres
      FROM gd LEFT JOIN game_meta USING (game)
    ) TO '${dir}/gd.json' (FORMAT json);
    ${
      withSeries
        ? `COPY (
      SELECT game,
             list(CAST((ts - ${dayStart}) / 60 AS INTEGER) ORDER BY ts) AS minutes,
             list(v ORDER BY ts) AS viewers, list(c ORDER BY ts) AS channels
      FROM gm WHERE game IN (SELECT game FROM gd WHERE mw >= ${SERIES_MIN_MINUTES_WATCHED})
      GROUP BY game
    ) TO '${dir}/gs.json' (FORMAT json);`
        : ""
    }

    SELECT json_object(
      'rows', (SELECT count(*) FROM raw),
      'channels', (SELECT count(DISTINCT user_id) FROM raw),
      'minutesWatched', (SELECT COALESCE(sum(game_minutes_watched), 0) FROM raw),
      'heldRows', (SELECT count(*) FROM held),
      'heldChannels', (SELECT count(DISTINCT user_id) FROM held),
      'heldMinutesWatched', (SELECT COALESCE(sum(game_minutes_watched), 0) FROM held),
      'heldMalformedViewership', (SELECT count(*) FROM held WHERE NOT samples_ok),
      'games', (SELECT count(*) FROM gd),
      'gameMinutesWatched', (SELECT COALESCE(sum(mw), 0) FROM gd)
    );`;
  const out = duckdb(sql).trim().split("\n");
  return JSON.parse(out[out.length - 1]!) as DayTotals;
}

// ─── Writing ─────────────────────────────────────────────────────────────────

/** A short database step, tried again after a hiccup; every retry is logged. */
function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return withDbRetry(() => fn(), { label, log });
}

/**
 * Streams a scratch file into a table in batches. Inside the day's
 * transaction: a failed batch fails the day, as a statement cannot be
 * retried in an aborted transaction. A missing file fails it too.
 */
function insertFile<Row, Data>(
  path: string,
  map: (row: Row) => Data,
  insert: (data: Data[]) => Promise<{ count: number }>,
): Promise<number> {
  return insertJsonLines(path, map, insert, INSERT_BATCH);
}

// Shared with --intervals-only, which matches rows by the stored game name.
const text = storedText;

/** Dry run: how the day's rows would get their minute ranges. */
async function countMinuteIntervals(
  dir: string,
): Promise<MinuteIntervalCounts> {
  const counts = newMinuteIntervalCounts();
  for await (const line of readLines(`${dir}/cg.json`)) {
    channelGameMinuteIntervals(JSON.parse(line) as ChannelGameLine, counts);
  }
  return counts;
}

/**
 * The day as one transaction fenced by the run lease, within DAY_TX (60 min):
 * until it commits, readers see the day as it was, and a failure leaves it
 * so. Tried again only after a quick failure (runDayTransaction).
 */
function writeDay(
  held: Lease,
  platform: ShPlatform,
  date: string,
  dir: string,
  withSeries: boolean,
) {
  return runDayTransaction(
    held,
    "Day write",
    (tx) => writeDayIn(tx, platform, date, dir, withSeries),
    { log },
  );
}

/** Milliseconds since the last lap (or since it was made). */
function lapClock(): () => number {
  let mark = Date.now();
  return () => {
    const now = Date.now();
    const ms = now - mark;
    mark = now;
    return ms;
  };
}

async function writeDayIn(
  tx: Prisma.TransactionClient,
  platform: ShPlatform,
  date: string,
  dir: string,
  withSeries: boolean,
) {
  const lap = lapClock();
  const day = new Date(`${date}T00:00:00Z`);
  const where = { platform, date: day };
  // One writer per (platform, day), behind the run lease (see main): should
  // two writes ever meet, they wait for each other instead of mixing rows
  // (the later one's would be dropped as duplicates). Released at commit or
  // rollback.
  await tx.$executeRaw(dayLockSql(platform, date));
  const lockMs = lap();
  // The day is replaced whole.
  await tx.shChannelGameDaily.deleteMany({ where });
  await tx.shChannelDaily.deleteMany({ where });
  await tx.shGameDaily.deleteMany({ where });
  // The per-minute series is built only for recent days (--series-days):
  // an older day imported again keeps the series it has.
  if (withSeries) await tx.shGameMinuteSeries.deleteMany({ where });
  const deletesMs = lap();

  const minuteIntervals = newMinuteIntervalCounts();
  const channelGames = await insertFile(
    `${dir}/cg.json`,
    (r: ChannelGameLine) => channelGameRow(platform, day, r, minuteIntervals),
    (data) => tx.shChannelGameDaily.createMany({ data, skipDuplicates: true }),
  );
  const cgMs = lap();

  const channels = await insertFile(
    `${dir}/cd.json`,
    (r: ChannelDayLine) => channelDayRow(platform, day, r),
    (data) => tx.shChannelDaily.createMany({ data, skipDuplicates: true }),
  );
  const cdMs = lap();

  const games = await insertFile(
    `${dir}/gd.json`,
    (r: {
      game: string;
      game_id: string | null;
      mw: number;
      minutes_live: number;
      peak: number | null;
      peak_ts: number | null;
      airtime: number;
      peak_channels: number | null;
      channel_count: number | null;
      genres: string[] | null;
    }): Prisma.ShGameDailyCreateManyInput => ({
      platform,
      date: day,
      gameName: text(r.game, 300) ?? "",
      shGameId: r.game_id,
      minutesWatched: BigInt(r.mw),
      minutesLive: Number(r.minutes_live),
      peakViewers: r.peak == null ? null : Number(r.peak),
      peakViewersAt: epoch(r.peak_ts),
      airtimeMinutes: BigInt(r.airtime),
      peakChannels: r.peak_channels == null ? null : Number(r.peak_channels),
      channelCount: r.channel_count == null ? null : Number(r.channel_count),
      genres: (r.genres ?? []).filter(Boolean),
    }),
    (data) => tx.shGameDaily.createMany({ data, skipDuplicates: true }),
  );
  const gdMs = lap();

  const series = withSeries
    ? await insertFile(
        `${dir}/gs.json`,
        (r: {
          game: string;
          minutes: number[];
          viewers: number[];
          channels: number[];
        }): Prisma.ShGameMinuteSeriesCreateManyInput => {
          // Dense from the first minute with data; a gap is 0.
          const start = r.minutes[0] ?? 0;
          const length = (r.minutes[r.minutes.length - 1] ?? start) - start + 1;
          const viewers = new Array<number>(length).fill(0);
          const channelsLive = new Array<number>(length).fill(0);
          r.minutes.forEach((minute, i) => {
            viewers[minute - start] = Number(r.viewers[i] ?? 0);
            channelsLive[minute - start] = Number(r.channels[i] ?? 0);
          });
          return {
            platform,
            date: day,
            gameName: text(r.game, 300) ?? "",
            startMinute: start,
            viewers,
            channels: channelsLive,
          };
        },
        (data) =>
          tx.shGameMinuteSeries.createMany({ data, skipDuplicates: true }),
      )
    : 0;
  const gsMs = lap();

  return {
    written: { channelGames, channels, games, series, minuteIntervals },
    ms: {
      lock: lockMs,
      deletes: deletesMs,
      cg: cgMs,
      cd: cdMs,
      gd: gdMs,
      gs: gsMs,
    },
  };
}

// ─── One (platform, day) ─────────────────────────────────────────────────────

type DayFiles = {
  channelFiles: S3Object[];
  gameFiles: S3Object[];
  /** One fingerprint for the day: any replaced file changes it. */
  etag: string;
  size: number;
};

/** The day's files and fingerprint, or null (logged) when not all there. */
function listDayFiles(platform: ShPlatform, date: string): DayFiles | null {
  const channelFiles = listObjects(channelPrefix(platform, date));
  const gameFiles = listObjects(gamePrefix(platform, date));
  if (channelFiles.length === 0 || gameFiles.length === 0) {
    log("Files not there yet, skipping", {
      platform,
      date,
      channelFiles: channelFiles.length,
      gameFiles: gameFiles.length,
    });
    return null;
  }
  const etag = createHash("sha1")
    .update(
      [...channelFiles, ...gameFiles]
        .map((o) => `${o.key}:${o.etag}`)
        .sort()
        .join("|"),
    )
    .digest("hex");
  const size = [...channelFiles, ...gameFiles].reduce((n, o) => n + o.size, 0);
  return { channelFiles, gameFiles, etag, size };
}

async function importDay(
  platform: ShPlatform,
  date: string,
  accountsPath: string,
): Promise<"imported" | "skipped" | "missing" | "dry-run"> {
  const files = listDayFiles(platform, date);
  if (!files) return "missing";
  const { channelFiles, gameFiles, etag, size } = files;
  const key = channelPrefix(platform, date);
  const existing = await prisma.streamHatchetSourceObject.findUnique({
    where: { bucket_key: { bucket: BUCKET, key } },
    select: { status: true, etag: true },
  });
  if (!force && existing?.status === "completed" && existing.etag === etag) {
    log("Already imported, files unchanged", { platform, date });
    return "skipped";
  }

  // Its own scratch directory: a file another run left can never be read.
  const dir = mkdtempSync(`${workDir}/${platform}-${date}-`);
  // The scratch files go on every way out: written, dry run or failed.
  try {
    const ageDays = (Date.now() - Date.parse(`${date}T00:00:00Z`)) / 86_400_000;
    const withSeries = ageDays <= seriesDays;
    const started = Date.now();
    const totals = buildDay(platform, date, accountsPath, dir, withSeries);
    log("Day read", {
      platform,
      date,
      files: channelFiles.length + gameFiles.length,
      megabytes: Math.round(size / 1e6),
      seconds: Math.round((Date.now() - started) / 1000),
      replacing: existing?.status === "completed",
      ...totals,
      hoursWatched: Math.round(totals.minutesWatched / 60),
      heldShare:
        totals.minutesWatched > 0
          ? Number(
              (totals.heldMinutesWatched / totals.minutesWatched).toFixed(4),
            )
          : null,
    });
    if (!write) {
      log("Channel-game minute ranges (dry run)", {
        platform,
        date,
        ...(await countMinuteIntervals(dir)),
      });
      return "dry-run";
    }

    // Still the only importer running (the run lease, see main). Every
    // write below is a transaction fenced by it (held.transaction): a run
    // whose lease expired or was taken over writes nothing more.
    const held = lease;
    if (!held) throw new Error("Writing without the run lease");
    await held.renew();
    const day = new Date(`${date}T00:00:00Z`);
    const sourceObject = await withRetry("Source marker running", () =>
      held.transaction((tx) =>
        tx.streamHatchetSourceObject.upsert({
          where: { bucket_key: { bucket: BUCKET, key } },
          update: {
            etag,
            size: BigInt(size),
            status: "running",
            lastImportedAt: null,
            errorSummary: null,
          },
          create: {
            bucket: BUCKET,
            key,
            etag,
            size: BigInt(size),
            dataset: DATASET,
            platform,
            partitionDate: day,
            status: "running",
          },
          select: { id: true },
        }),
      ),
    );
    try {
      const {
        result: { written, ms },
        attempts,
        commitMs,
        totalMs,
      } = await writeDay(held, platform, date, dir, withSeries);
      await withRetry("Source marker completed", () =>
        held.transaction((tx) =>
          tx.streamHatchetSourceObject.update({
            where: { id: sourceObject.id },
            data: {
              status: "completed",
              rowCount: totals.rows,
              importedRows: written.channelGames,
              skippedRows: totals.rows - totals.heldRows,
              lastImportedAt: new Date(),
              metadata: { ...totals, written, files: channelFiles.length },
            },
          }),
        ),
      );
      log("Day written", {
        platform,
        date,
        ...written,
        attempts,
        ms: { ...ms, commit: commitMs, total: totalMs },
      });
    } catch (err) {
      await recordDayFailure(held, sourceObject.id, err);
      throw err;
    }
    return "imported";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * For --intervals-only and --missing-rows-only: the day's files, when its
 * import completed from these very files (same fingerprint); otherwise why
 * not, logged: "missing" (files not there) or "needs-full-import".
 */
async function importedUnchangedDay(
  platform: ShPlatform,
  date: string,
): Promise<DayFiles | "missing" | "needs-full-import"> {
  const files = listDayFiles(platform, date);
  if (!files) return "missing";
  const existing = await prisma.streamHatchetSourceObject.findUnique({
    where: {
      bucket_key: { bucket: BUCKET, key: channelPrefix(platform, date) },
    },
    select: { status: true, etag: true },
  });
  const refusal = intervalsOnlyRefusal(existing, files.etag);
  if (refusal) {
    log(
      "Files changed or not imported; needs a full --force re-import, skipping",
      { platform, date, reason: refusal },
    );
    return "needs-full-import";
  }
  return files;
}

/** After the read: whether it read the files the import used (logged if not). */
function filesUnchanged(
  platform: ShPlatform,
  date: string,
  files: DayFiles,
): boolean {
  if (listDayFiles(platform, date)?.etag === files.etag) return true;
  log("Files changed while reading; needs a full --force re-import, skipping", {
    platform,
    date,
  });
  return false;
}

/**
 * --intervals-only: fills ShChannelGameDaily.minuteIntervals on a day
 * already imported from the files there now, without replacing the day
 * (minute-interval-backfill.ts). Sets that column only, on stored rows whose
 * airtime is the file's; a day whose files changed, or that is not
 * completed, needs a full --force re-import and is left alone.
 */
async function fillMinuteIntervals(
  platform: ShPlatform,
  date: string,
  accountsPath: string,
): Promise<
  "intervals-written" | "intervals-dry-run" | "needs-full-import" | "missing"
> {
  const files = await importedUnchangedDay(platform, date);
  if (typeof files === "string") return files;

  const dir = mkdtempSync(`${workDir}/${platform}-${date}-`);
  try {
    const started = Date.now();
    // The import's own read: same validation, same accounts join.
    const totals = buildDay(platform, date, accountsPath, dir, false);
    const checks = newMinuteIntervalCounts();
    // Every row, valid or not: a key two rows share is left alone, and a
    // key with no stored row is counted, whatever its ranges.
    const fileRows: FileRow[] = [];
    let channelGames = 0;
    for await (const line of readLines(`${dir}/cg.json`)) {
      const r = JSON.parse(line) as ChannelGameLine;
      channelGames++;
      fileRows.push({
        userId: r.user_id,
        game: r.game,
        airtime: Number(r.airtime),
        intervals: channelGameMinuteIntervals(r, checks),
      });
    }
    if (!filesUnchanged(platform, date, files)) return "needs-full-import";
    const { rows, keys, duplicateKeys } = planIntervalRows(fileRows);
    // Read only, before any write: the file's keys with no stored row.
    const keysWithoutRow = await countKeysWithoutRow(
      prisma,
      platform,
      date,
      keys,
    );
    const readMs = Date.now() - started;
    const report = (counts: IntervalCounts) => ({
      platform,
      date,
      channelGames,
      heldRows: totals.heldRows,
      matched: counts.matched,
      updated: counts.updated,
      unchanged: counts.unchanged,
      skippedAirtimeMismatch: counts.airtimeMismatch,
      invalid: checks.empty + checks.malformed + checks["airtime-mismatch"],
      invalidByReason: {
        empty: checks.empty,
        malformed: checks.malformed,
        "airtime-mismatch": checks["airtime-mismatch"],
      },
      duplicateKeys,
      // The file's keys (every row: valid, invalid or duplicate) with no
      // stored row: channels linked after the day was imported.
      s3RowsWithoutDbRow: keysWithoutRow,
    });

    if (!write) {
      const counts = await countIntervalUpdates(prisma, platform, date, rows);
      log("Minute ranges (intervals-only dry run, nothing written)", {
        ...report(counts),
        ms: { read: readMs, total: Date.now() - started },
      });
      return "intervals-dry-run";
    }

    // Behind the run lease, like any write (see main).
    const held = lease;
    if (!held) throw new Error("Writing without the run lease");
    await held.renew();
    const outcome = await runDayTransaction(
      held,
      "Minute ranges write",
      (tx) => applyIntervalUpdates(tx, platform, date, rows),
      { log },
    );
    log("Minute ranges written", {
      ...report(outcome.result),
      attempts: outcome.attempts,
      ms: {
        read: readMs,
        update: outcome.totalMs - outcome.commitMs,
        commit: outcome.commitMs,
        total: Date.now() - started,
      },
    });
    return "intervals-written";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * --missing-rows-only: adds the ShChannelGameDaily and ShChannelDaily rows a
 * day already imported lacks (channels linked after the import), built as
 * the full import builds them (missing-rows-backfill.ts). Inserts only;
 * the day's other rows, ShGameDaily, the series and the source marker stay
 * as they are. A day whose files changed, or that is not completed, needs a
 * full --force re-import and is left alone.
 */
async function addMissingRows(
  platform: ShPlatform,
  date: string,
  accountsPath: string,
): Promise<
  | "missing-rows-written"
  | "missing-rows-dry-run"
  | "needs-full-import"
  | "missing"
> {
  const files = await importedUnchangedDay(platform, date);
  if (typeof files === "string") return files;

  const dir = mkdtempSync(`${workDir}/${platform}-${date}-`);
  try {
    const started = Date.now();
    // The import's own read: same validation, same accounts join.
    const totals = buildDay(platform, date, accountsPath, dir, false);
    const plan = await planMissingRows(dir);
    if (!filesUnchanged(platform, date, files)) return "needs-full-import";
    const readMs = Date.now() - started;
    const about = {
      platform,
      date,
      heldRows: totals.heldRows,
      heldChannels: totals.heldChannels,
      channelGames: plan.channelGames,
      channelDays: plan.channelDays,
      duplicateKeys: plan.duplicateKeys,
      duplicateChannels: plan.duplicateChannels,
    };

    if (!write) {
      const absent = await findAbsentKeys(prisma, platform, date, plan);
      log("Missing rows (dry run, nothing written)", {
        ...about,
        missingChannelGames: absent.channelGames.size,
        missingChannels: absent.channels.size,
        ms: { read: readMs, total: Date.now() - started },
      });
      return "missing-rows-dry-run";
    }

    // Behind the run lease, like any write (see main).
    const held = lease;
    if (!held) throw new Error("Writing without the run lease");
    await held.renew();
    const outcome = await runDayTransaction(
      held,
      "Missing rows write",
      (tx) => applyMissingRows(tx, platform, date, dir, plan),
      { log },
    );
    const { ms, ...result } = outcome.result;
    log("Missing rows written", {
      ...about,
      ...result,
      attempts: outcome.attempts,
      ms: {
        read: readMs,
        ...ms,
        commit: outcome.commitMs,
        total: Date.now() - started,
      },
    });
    return "missing-rows-written";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One writing run at a time, wherever it was started (run-lease.ts). */
let lease: Lease | null = null;

async function main() {
  if (intervalsOnly && force) {
    throw new Error(
      "--intervals-only and --force go apart: --intervals-only fills days already imported from unchanged files; a changed day needs a full --force re-import",
    );
  }
  const modes = conflictingModes({ force, intervalsOnly, missingRowsOnly });
  if (modes) throw new Error(modes);
  const dates = resolveDates();
  const platforms = resolvePlatforms();
  if (write) {
    const got = await acquireLease(
      prisma,
      {
        jobType: "streamhatchet-profile-game",
        domain: "platform",
        scope: "profile-game",
        platform: platforms.join(","),
      },
      log,
    );
    if ("heldBy" in got) {
      log(
        "Another run of the importer is writing (the daily job or a manual run): nothing done. Run again once it has finished, or after its lease expires.",
        { ...got.heldBy },
      );
      removeOwnWorkDir();
      await prisma.$disconnect();
      process.exit(1);
    }
    lease = got;
  }
  mkdirSync(workDir, { recursive: true });
  log("Starting", {
    write,
    force,
    intervalsOnly,
    missingRowsOnly,
    platforms,
    from: dates[0],
    to: dates[dates.length - 1],
    days: dates.length,
  });
  const counts: Record<string, number> = {};
  let failures = 0;
  // This invocation's own directory for the account lists.
  const runDir = mkdtempSync(`${workDir}/run-`);
  try {
    for (const platform of platforms) {
      const accountsPath = await exportAccounts(platform, runDir);
      // Newest first: the site needs recent days before old ones.
      for (const date of [...dates].reverse()) {
        try {
          const result = intervalsOnly
            ? await fillMinuteIntervals(platform, date, accountsPath)
            : missingRowsOnly
              ? await addMissingRows(platform, date, accountsPath)
              : await importDay(platform, date, accountsPath);
          counts[result] = (counts[result] ?? 0) + 1;
        } catch (err) {
          if (err instanceof LeaseLost) throw err;
          failures++;
          log("Day failed", {
            platform,
            date,
            error: describeError(err, 2000).message,
          });
        }
      }
    }
  } finally {
    rmSync(runDir, { recursive: true, force: true });
    removeOwnWorkDir();
  }
  await lease?.release(
    failures > 0 ? "failed" : "completed",
    failures > 0 ? `${failures} day(s) failed` : undefined,
  );
  log("Done", { ...counts, failures });
  await prisma.$disconnect();
  if (failures > 0) process.exit(1);
}

main().catch(async (err) => {
  const error = describeError(err, 2000).message;
  log("Fatal", { error });
  removeOwnWorkDir();
  await lease?.release("failed", error).catch(() => undefined);
  await prisma.$disconnect();
  process.exit(1);
});
