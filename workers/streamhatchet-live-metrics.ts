/**
 * Stream Hatchet's 7, 30 and 90-day streaming totals per creator.
 *
 *   s3://streamhatchet-aggregations/streaming-metrics-sq-index/live_metrics/date=YYYY-MM-DD/
 *     128 CSV files (~13 GB), three levels of rows per contact: each channel,
 *     each platform, and the creator across platforms. `_latest.txt` names the
 *     newest day; a day is complete once `_SUCCESS` is in its folder.
 *
 * The creator row is what Stream Hatchet BI shows for a creator: hours
 * watched added up, airtime counted once where platforms were live together
 * (global_airtime_minutes is the plain sum), average viewers over that
 * airtime, and the peak of the platforms' viewers at the same moment. We
 * cannot rebuild the last two from daily rows, so the site reads them from
 * here (Stream Hatchet review 2026-11-25; delivered 2026-11-27).
 *
 * Kept in ShLiveMetric, the newest day only:
 *   - a channel row for every Twitch, Kick and YouTube channel we hold that
 *     was live in the 90 days;
 *   - the creator row of every contact, on the profile that holds most of
 *     the contact's watch time: the figures Stream Hatchet BI shows for that
 *     creator, also where the contact groups other channels than the profile
 *     does (BI check 2026-11-30: a rule that hid those rows left 50 of 53
 *     such creators away from BI, while the row itself was within 3 % of BI
 *     on 40 of 46). The usable flags are always true.
 * Platform rows are not kept: nothing reads them yet.
 *
 * YouTube channels running several streams at once: the file counts them as
 * one, BI adds them up (2026-12-06: lofigirl 30-day average 12,391 in the
 * file, 27.1K in BI; tay, chloe-sims, tempodotco likewise). Their channel
 * rows and their contact's creator row take hours, average and peak from the
 * channel's per-minute series in ShChannelDaily instead, which equals BI
 * (youtube-concurrent.ts). That series is imported by the profile_game step
 * of the daily job, which can finish after this one starts (2026-12-06:
 * 08:39 vs 08:33 UTC), so the import waits for the day's YouTube profile
 * file (--youtube-wait-minutes) and keeps the file's figures if it never
 * comes.
 *
 * The day lands at about 07:35 UTC for the day before. Stream Hatchet keeps
 * 15 days; we keep one, since the daily files can rebuild any window.
 *
 * Dry run by default: prints the day's counts and writes nothing.
 *
 * Usage:
 *   npx tsx --env-file=apps/web/.env.local workers/streamhatchet-live-metrics.ts
 *   npx tsx --env-file=apps/web/.env.local workers/streamhatchet-live-metrics.ts --write
 *
 * Flags:
 *   --date D        the day to read (default: the one in _latest.txt)
 *   --write         store the day (otherwise dry run)
 *   --force         import again although the files have not changed
 *   --parts N       read only the first N files (dry runs)
 *   --profile P     AWS CLI profile (default streamhatchet-readonly;
 *                   "" = credentials from the environment, as on GitHub)
 *   --work-dir DIR  scratch directory (default /tmp/sh-live-metrics)
 *   --youtube-wait-minutes N  how long to wait for the day's YouTube
 *                   profile file import (default 45; dry runs do not wait)
 *   --no-youtube-series  keep the file's YouTube figures as they are
 */

import { PrismaClient, type Prisma } from "@prisma/client";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { canonicalProfileId } from "../apps/web/src/server/services/identity/canonical-profile";
import {
  LIVE_WINDOW_DAYS,
  YoutubeConcurrentCorrector,
  type ChannelSeries,
  type LiveMetricRow,
} from "../apps/web/src/server/services/streamhatchet/youtube-concurrent";

const prisma = new PrismaClient();
const args = process.argv.slice(2);

const BUCKET = "streamhatchet-aggregations";
const ROOT = "streaming-metrics-sq-index/live_metrics";
const DATASET = "live_metrics";
const INSERT_BATCH = 2000;
const DB_MAX_RETRIES = 5;
const WINDOWS = ["7d", "30d", "90d"] as const;
/** Stream Hatchet's profile types we show, as its platform codes. */
const PLATFORM_OF_TYPE = {
  TwitchProfile: "twitch",
  KickProfile: "kick",
  YoutubeProfile: "yt",
} as const;
const OUR_PLATFORM = { twitch: "twitch", kick: "kick", yt: "youtube" } as const;

function argValue(name: string): string | undefined {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
}

function log(message: string, data?: Record<string, unknown>) {
  console.log(
    `[${new Date().toISOString()}] [sh-live-metrics] ${message}${
      data ? ` ${JSON.stringify(data)}` : ""
    }`,
  );
}

const write = args.includes("--write");
const force = args.includes("--force");
const awsProfile = argValue("--profile") ?? "streamhatchet-readonly";
const workDir = argValue("--work-dir") ?? "/tmp/sh-live-metrics";
const partLimit = Number.parseInt(argValue("--parts") ?? "0", 10);
const youtubeSeries = !args.includes("--no-youtube-series");
const youtubeWaitMinutes = Number.parseInt(
  argValue("--youtube-wait-minutes") ?? "45",
  10,
);

function awsEnv(): NodeJS.ProcessEnv {
  return awsProfile ? { ...process.env, AWS_PROFILE: awsProfile } : process.env;
}

function aws(params: string[]): string {
  return execFileSync("aws", params, {
    encoding: "utf8",
    env: awsEnv(),
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

type S3Object = { key: string; etag: string; size: number };

function listObjects(prefix: string): S3Object[] {
  const out = aws([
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
  ]);
  return out && out !== "null" ? (JSON.parse(out) as S3Object[]) : [];
}

function latestDate(): string {
  const value = aws(["s3", "cp", `s3://${BUCKET}/${ROOT}/_latest.txt`, "-"]);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`_latest.txt does not hold a date: "${value}"`);
  }
  return value;
}

// ─── Our accounts ────────────────────────────────────────────────────────────

/** platform,user_id,creator_profile_id of every streaming account we hold. */
async function exportAccounts(): Promise<string> {
  const path = `${workDir}/accounts.csv`;
  const lines = ["platform,user_id,creator_profile_id"];
  for (const [shPlatform, platform] of Object.entries(OUR_PLATFORM)) {
    let cursor: string | null = null;
    for (;;) {
      const rows: {
        id: string;
        platformUserId: string;
        creatorProfile: { id: string; mergedIntoId: string | null };
      }[] = await prisma.platformAccount.findMany({
        where: { platform },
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
        lines.push(
          `${shPlatform},${uid},${canonicalProfileId(r.creatorProfile)}`,
        );
      }
      cursor = rows[rows.length - 1]!.id;
      if (rows.length < 50_000) break;
    }
  }
  writeFileSync(path, lines.join("\n"));
  log("Exported our accounts", { accounts: lines.length - 1 });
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
  liveRows: number;
  liveChannels: number;
  heldChannels: number;
  /** Profiles of ours with a channel live in the 90 days. */
  liveProfiles: number;
  creatorRows: number;
  creatorRows7d: number;
  creatorRows30d: number;
  creatorRows90d: number;
  heldHours30d: number;
  creatorRowHours30d: number;
};

const numbers = (alias: string) =>
  WINDOWS.map(
    (w) => `
      ${alias}.avg_viewers_${w} AS "avgViewers${w}",
      ${alias}.peak_viewers_${w} AS "peakViewers${w}",
      ${alias}.hours_watched_${w} AS "hoursWatched${w}",
      ${alias}.airtime_minutes_${w} AS "airtimeMinutes${w}",
      ${alias}.global_airtime_minutes_${w} AS "globalAirtimeMinutes${w}"`,
  ).join(",");

/**
 * Reads the day from S3 and writes the rows we keep to `${dir}/rows.jsonl`.
 *
 * Only rows live in the 90 days are read into memory (about 7 % of the
 * file).
 */
function buildDay(
  date: string,
  files: S3Object[],
  accountsPath: string,
  dir: string,
): DayTotals {
  const sources = files.map((o) => `'s3://${BUCKET}/${o.key}'`).join(", ");
  const typeCase = Object.entries(PLATFORM_OF_TYPE)
    .map(([type, platform]) => `WHEN '${type}' THEN '${platform}'`)
    .join(" ");
  const casts = WINDOWS.map(
    (w) => `
      COALESCE(TRY_CAST(avg_viewers_${w} AS DOUBLE), 0) AS avg_viewers_${w},
      COALESCE(TRY_CAST(peak_viewers_${w} AS BIGINT), 0) AS peak_viewers_${w},
      COALESCE(TRY_CAST(hours_watched_${w} AS DOUBLE), 0) AS hours_watched_${w},
      COALESCE(TRY_CAST(airtime_minutes_${w} AS BIGINT), 0) AS airtime_minutes_${w},
      COALESCE(TRY_CAST(global_airtime_minutes_${w} AS BIGINT), 0) AS global_airtime_minutes_${w}`,
  ).join(",");

  const out = duckdb(`
    INSTALL httpfs; LOAD httpfs;
    CREATE SECRET (TYPE s3, PROVIDER credential_chain${
      awsProfile ? `, PROFILE '${awsProfile}'` : ""
    });
    SET preserve_insertion_order = false;

    CREATE TEMP TABLE acc AS
      SELECT platform, user_id, any_value(creator_profile_id) AS pid
      FROM read_csv('${accountsPath}', header = true,
        columns = {'platform': 'VARCHAR', 'user_id': 'VARCHAR', 'creator_profile_id': 'VARCHAR'})
      GROUP BY 1, 2;

    CREATE TEMP TABLE f AS
      SELECT level, TRY_CAST(contact_id AS BIGINT) AS contact_id, user_id, username,
        profile_type, CASE profile_type ${typeCase} END AS platform, ${casts}
      FROM read_csv([${sources}], header = true, all_varchar = true)
      WHERE COALESCE(TRY_CAST(global_airtime_minutes_90d AS BIGINT), 0) > 0
         OR COALESCE(TRY_CAST(airtime_minutes_90d AS BIGINT), 0) > 0;

    -- Live channels on every platform Stream Hatchet tracks, with our profile
    -- where we hold the channel. One row per channel: a channel filed under
    -- two contacts keeps the first and makes its profile ambiguous below.
    CREATE TEMP TABLE ch AS
      SELECT f.*, a.pid,
        row_number() OVER (PARTITION BY f.profile_type, f.user_id ORDER BY f.contact_id) AS copy
      FROM f LEFT JOIN acc a ON a.platform = f.platform AND a.user_id = f.user_id
      WHERE f.level = 'channel' AND f.contact_id IS NOT NULL;

    -- The profile holding most of a contact's watch time, then per window how
    -- much of the contact's watch time sits on it and how much of the
    -- profile's watch time comes from the contact.
    CREATE TEMP TABLE main AS
      SELECT contact_id, arg_max(pid, h) AS pid
      FROM (SELECT contact_id, pid, sum(hours_watched_90d) AS h
            FROM ch WHERE pid IS NOT NULL GROUP BY 1, 2)
      GROUP BY 1;
    CREATE TEMP TABLE contact_hours AS
      SELECT c.contact_id, m.pid, ${WINDOWS.map(
        (w) => `
        sum(c.hours_watched_${w}) AS all_${w},
        COALESCE(sum(c.hours_watched_${w}) FILTER (WHERE c.pid = m.pid), 0) AS own_${w}`,
      ).join(",")}
      FROM ch c JOIN main m ON m.contact_id = c.contact_id
      GROUP BY 1, 2;
    CREATE TEMP TABLE profile_hours AS
      SELECT pid, ${WINDOWS.map((w) => `sum(hours_watched_${w}) AS all_${w}`).join(", ")}
      FROM ch WHERE pid IS NOT NULL AND copy = 1 GROUP BY 1;
    -- One creator row per profile: of the contacts whose main profile it is,
    -- the one with most watch time on it.
    CREATE TEMP TABLE shown AS
      SELECT contact_id, pid FROM (
        SELECT contact_id, pid, row_number() OVER (
          PARTITION BY pid ORDER BY own_90d DESC, all_90d DESC, contact_id) AS n
        FROM contact_hours)
      WHERE n = 1;

    CREATE TEMP TABLE keep AS
      SELECT 'channel' AS level, c.contact_id AS "contactId", c.platform,
        c.user_id AS "platformUserId", c.username, c.pid AS "creatorProfileId",
        true AS "usable7d", true AS "usable30d", true AS "usable90d", ${numbers("c")}
      FROM ch c
      WHERE c.pid IS NOT NULL AND c.platform IS NOT NULL AND c.copy = 1
      UNION ALL
      SELECT 'creator', r.contact_id, '', '', NULL, u.pid,
        true, true, true, ${numbers("r")}
      FROM f r JOIN shown u ON u.contact_id = r.contact_id
      WHERE r.level = 'creator';

    COPY keep TO '${dir}/rows.jsonl' (FORMAT json);

    SELECT json_object(
      'liveRows', (SELECT count(*) FROM f),
      'liveChannels', (SELECT count(*) FROM ch WHERE platform IS NOT NULL),
      'heldChannels', (SELECT count(*) FROM keep WHERE level = 'channel'),
      'liveProfiles', (SELECT count(*) FROM profile_hours),
      'creatorRows', (SELECT count(*) FROM keep WHERE level = 'creator'),
      'creatorRows7d', (SELECT count(*) FROM keep WHERE level = 'creator' AND "usable7d"),
      'creatorRows30d', (SELECT count(*) FROM keep WHERE level = 'creator' AND "usable30d"),
      'creatorRows90d', (SELECT count(*) FROM keep WHERE level = 'creator' AND "usable90d"),
      'heldHours30d', (SELECT round(COALESCE(sum("hoursWatched30d"), 0)) FROM keep WHERE level = 'channel'),
      'creatorRowHours30d', (SELECT round(COALESCE(sum("hoursWatched30d"), 0)) FROM keep WHERE level = 'creator' AND "usable30d")
    );
  `);
  const line = out.trim().split("\n").pop() ?? "{}";
  return { rows: 0, ...(JSON.parse(line) as Omit<DayTotals, "rows">) };
}

// ─── Postgres ────────────────────────────────────────────────────────────────

async function* readLines(path: string): AsyncGenerator<string> {
  if (!existsSync(path)) return;
  let rest = "";
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    const parts = (rest + (chunk as string)).split("\n");
    rest = parts.pop() ?? "";
    for (const part of parts) if (part.trim()) yield part;
  }
  if (rest.trim()) yield rest;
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
      await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    }
  }
  throw lastErr;
}

type KeptRow = {
  level: string;
  contactId: number;
  platform: string;
  platformUserId: string;
  username: string | null;
  creatorProfileId: string;
  usable7d: boolean;
  usable30d: boolean;
  usable90d: boolean;
} & Record<
  `${"avgViewers" | "peakViewers" | "hoursWatched" | "airtimeMinutes" | "globalAirtimeMinutes"}${(typeof WINDOWS)[number]}`,
  number
>;

const INT_MAX = 2_147_483_647;
const int = (value: number) =>
  Math.min(INT_MAX, Math.max(0, Math.round(value)));

function toData(row: KeptRow, day: Date): Prisma.ShLiveMetricCreateManyInput {
  const username = row.username
    ?.replace(/\u0000/g, "")
    .toWellFormed()
    .trim()
    .slice(0, 200);
  return {
    date: day,
    level: row.level,
    contactId: BigInt(row.contactId),
    platform: row.platform,
    platformUserId: row.platformUserId,
    username: username || null,
    creatorProfileId: row.creatorProfileId,
    usable7d: row.usable7d,
    usable30d: row.usable30d,
    usable90d: row.usable90d,
    avgViewers7d: row.avgViewers7d,
    peakViewers7d: int(row.peakViewers7d),
    hoursWatched7d: row.hoursWatched7d,
    airtimeMinutes7d: int(row.airtimeMinutes7d),
    globalAirtimeMinutes7d: int(row.globalAirtimeMinutes7d),
    avgViewers30d: row.avgViewers30d,
    peakViewers30d: int(row.peakViewers30d),
    hoursWatched30d: row.hoursWatched30d,
    airtimeMinutes30d: int(row.airtimeMinutes30d),
    globalAirtimeMinutes30d: int(row.globalAirtimeMinutes30d),
    avgViewers90d: row.avgViewers90d,
    peakViewers90d: int(row.peakViewers90d),
    hoursWatched90d: row.hoursWatched90d,
    airtimeMinutes90d: int(row.airtimeMinutes90d),
    globalAirtimeMinutes90d: int(row.globalAirtimeMinutes90d),
  };
}

// ─── YouTube concurrent streams ──────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * True once the daily job has imported the day's YouTube profile file (the
 * per-minute series the correction reads). Waits up to `minutes` for it.
 */
async function youtubeSeriesReady(date: string, minutes: number) {
  const [y, m, d] = date.split("-");
  const key = `channels/yt/profile_game/day/year=${y}/month=${m}/day=${d}/`;
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    const row = await withRetry(() =>
      prisma.streamHatchetSourceObject.findUnique({
        where: { bucket_key: { bucket: BUCKET, key } },
        select: { status: true },
      }),
    );
    if (row?.status === "completed") return true;
    if (Date.now() >= deadline) return false;
    log("Waiting for the day's YouTube profile file import", {
      date,
      status: row?.status ?? "not started",
    });
    await new Promise((r) => setTimeout(r, 60_000));
  }
}

/**
 * Every YouTube channel's per-minute series summed over each window ending
 * on `day` (ShChannelDaily: minutes watched and the day's highest minute).
 * ~430,000 channels in 90 days; ~50 s.
 */
async function loadYoutubeSeries(
  day: Date,
): Promise<Map<string, ChannelSeries>> {
  const from = (w: keyof typeof LIVE_WINDOW_DAYS) =>
    new Date(day.getTime() - (LIVE_WINDOW_DAYS[w] - 1) * DAY_MS)
      .toISOString()
      .slice(0, 10);
  const last = day.toISOString().slice(0, 10);
  const rows = await withRetry(
    () =>
      prisma.$queryRaw<
        {
          id: string;
          mw7: number | null;
          pk7: number | null;
          mw30: number | null;
          pk30: number | null;
          mw90: number | null;
          pk90: number | null;
        }[]
      >`
      SELECT "platformUserId" AS id,
        (sum("minutesWatched") FILTER (WHERE date >= ${from("7d")}::date))::float8 AS mw7,
        max("peakViewers") FILTER (WHERE date >= ${from("7d")}::date) AS pk7,
        (sum("minutesWatched") FILTER (WHERE date >= ${from("30d")}::date))::float8 AS mw30,
        max("peakViewers") FILTER (WHERE date >= ${from("30d")}::date) AS pk30,
        sum("minutesWatched")::float8 AS mw90,
        max("peakViewers") AS pk90
      FROM "ShChannelDaily"
      WHERE platform = 'yt' AND date >= ${from("90d")}::date AND date <= ${last}::date
      GROUP BY 1`,
  );
  const series = new Map<string, ChannelSeries>();
  const pick = (mw: number | null, pk: number | null) =>
    mw && mw > 0 ? { hoursWatched: mw / 60, peakViewers: pk ?? 0 } : undefined;
  for (const r of rows) {
    series.set(r.id, {
      "7d": pick(r.mw7, r.pk7),
      "30d": pick(r.mw30, r.pk30),
      "90d": pick(r.mw90, r.pk90),
    });
  }
  return series;
}

/** The correction for the day, or null when it is off or the series is not there. */
async function youtubeCorrector(
  date: string,
  path: string,
): Promise<YoutubeConcurrentCorrector | null> {
  if (!youtubeSeries) return null;
  if (!(await youtubeSeriesReady(date, write ? youtubeWaitMinutes : 0))) {
    log(
      "WARNING: the day's YouTube profile file is not imported; YouTube concurrent streams keep the file's figures",
      { date },
    );
    return null;
  }
  const started = Date.now();
  const corrector = new YoutubeConcurrentCorrector(
    await loadYoutubeSeries(new Date(`${date}T00:00:00Z`)),
  );
  for await (const line of readLines(path)) {
    corrector.addChannel(JSON.parse(line) as LiveMetricRow);
  }
  log("YouTube concurrent streams", {
    seconds: Math.round((Date.now() - started) / 1000),
    channelWindows: corrector.stats.channelWindows,
    extraHours: Object.fromEntries(
      Object.entries(corrector.stats.extraHours).map(([w, h]) => [
        w,
        Math.round(h),
      ]),
    ),
  });
  return corrector;
}

/** Stores the day whole. Readers only see it once it is marked completed. */
async function writeDay(
  path: string,
  day: Date,
  corrector: YoutubeConcurrentCorrector | null,
): Promise<number> {
  await withRetry(() =>
    prisma.shLiveMetric.deleteMany({ where: { date: day } }),
  );
  let batch: Prisma.ShLiveMetricCreateManyInput[] = [];
  let written = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const data = batch;
    batch = [];
    written += (
      await withRetry(() =>
        prisma.shLiveMetric.createMany({ data, skipDuplicates: true }),
      )
    ).count;
  };
  for await (const line of readLines(path)) {
    const row = JSON.parse(line) as KeptRow;
    batch.push(toData(corrector ? corrector.apply(row) : row, day));
    if (batch.length >= INSERT_BATCH) await flush();
  }
  await flush();
  return written;
}

async function main() {
  mkdirSync(workDir, { recursive: true });
  const date = argValue("--date") ?? latestDate();
  const prefix = `${ROOT}/date=${date}/`;
  const objects = listObjects(prefix);
  if (!objects.some((o) => o.key.endsWith("/_SUCCESS"))) {
    log("Day not complete yet (no _SUCCESS), nothing to do", { date });
    await prisma.$disconnect();
    return;
  }
  let files = objects
    .filter((o) => o.key.endsWith(".csv") && o.size > 0)
    .sort((a, b) => a.key.localeCompare(b.key));
  if (partLimit > 0) files = files.slice(0, partLimit);
  const etag = createHash("sha1")
    .update(files.map((o) => `${o.key}:${o.etag}`).join("|"))
    .digest("hex");
  const size = files.reduce((n, o) => n + o.size, 0);
  log("Starting", {
    write,
    force,
    date,
    files: files.length,
    megabytes: Math.round(size / 1e6),
  });
  if (partLimit > 0 && write) {
    throw new Error(
      "--parts is for dry runs: a partial day must not be stored",
    );
  }

  const existing = await prisma.streamHatchetSourceObject.findUnique({
    where: { bucket_key: { bucket: BUCKET, key: prefix } },
    select: { status: true, etag: true },
  });
  if (!force && existing?.status === "completed" && existing.etag === etag) {
    log("Already imported, files unchanged", { date });
    await prisma.$disconnect();
    return;
  }

  const dir = `${workDir}/${date}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const accountsPath = await exportAccounts();
  const started = Date.now();
  const totals = buildDay(date, files, accountsPath, dir);
  log("Day read", {
    date,
    seconds: Math.round((Date.now() - started) / 1000),
    ...totals,
  });
  const corrector = await youtubeCorrector(date, `${dir}/rows.jsonl`);
  if (!write) {
    // The rows the correction changes, before and after, for checking.
    const changedPath = `${dir}/youtube-corrected.jsonl`;
    if (corrector) {
      const changed: string[] = [];
      for await (const line of readLines(`${dir}/rows.jsonl`)) {
        const row = JSON.parse(line) as KeptRow;
        const fixed = corrector.apply(row);
        if (fixed !== row) changed.push(JSON.stringify({ file: row, fixed }));
      }
      writeFileSync(changedPath, changed.join("\n"));
      log("YouTube concurrent streams, creator rows", {
        creatorWindows: corrector.stats.creatorWindows,
        changedRows: changed.length,
      });
    }
    log("Dry run, nothing written", {
      rowsFile: `${dir}/rows.jsonl`,
      ...(corrector ? { changedFile: changedPath } : {}),
    });
    await prisma.$disconnect();
    return;
  }

  const day = new Date(`${date}T00:00:00Z`);
  const sourceObject = await withRetry(() =>
    prisma.streamHatchetSourceObject.upsert({
      where: { bucket_key: { bucket: BUCKET, key: prefix } },
      update: {
        etag,
        size: BigInt(size),
        status: "running",
        lastImportedAt: null,
        errorSummary: null,
      },
      create: {
        bucket: BUCKET,
        key: prefix,
        etag,
        size: BigInt(size),
        dataset: DATASET,
        partitionDate: day,
        status: "running",
      },
      select: { id: true },
    }),
  );
  try {
    const written = await writeDay(`${dir}/rows.jsonl`, day, corrector);
    await withRetry(() =>
      prisma.streamHatchetSourceObject.update({
        where: { id: sourceObject.id },
        data: {
          status: "completed",
          rowCount: totals.liveRows,
          importedRows: written,
          lastImportedAt: new Date(),
          metadata: {
            ...totals,
            files: files.length,
            youtubeConcurrent: corrector?.stats ?? null,
          },
        },
      }),
    );
    // Older days go once the new one is readable.
    const removed = await withRetry(() =>
      prisma.shLiveMetric.deleteMany({ where: { date: { lt: day } } }),
    );
    log("Day written", { date, written, olderRowsRemoved: removed.count });
  } catch (err) {
    await prisma.streamHatchetSourceObject
      .update({
        where: { id: sourceObject.id },
        data: {
          status: "failed",
          errorSummary: (err instanceof Error
            ? err.message
            : String(err)
          ).slice(0, 1000),
        },
      })
      .catch(() => undefined);
    throw err;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await prisma.$disconnect();
}

main().catch(async (err) => {
  log("Fatal", {
    error: (err instanceof Error ? err.message : String(err)).slice(0, 2000),
  });
  await prisma.$disconnect();
  process.exit(1);
});
