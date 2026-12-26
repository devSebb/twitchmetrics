/**
 * pnpm exec tsx --env-file=apps/web/.env.local scripts/qa/rl-esports-dec13.ts [--sh] [--last-day 2026-12-16]
 *
 * One read-only snapshot. --sh additionally streams the three YouTube days'
 * profile_game and sessions_games CSVs from S3 AFTER closing the transaction.
 * No importer, temporary files or write mode. Times are UTC, ranges [from,to).
 */
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { register } from "tsx/cjs/api";
import { PrismaClient, type Prisma } from "@prisma/client";
import {
  assignSegmentsToFacts,
  dayOverlap,
  gameMinutesForDay,
  mergeIntervals,
  splitFactByGame,
  totalMinutes,
  utcDayKey,
  type GameSegment,
} from "@twitchmetrics/core/rollups";
import {
  normalizePopularGameName,
  streamHatchetNamesForGame,
} from "../../apps/web/src/server/services/streamhatchet/game-names";
import { streamHatchetPlatforms } from "../../apps/web/src/server/services/streamhatchet-identity";
// Same SDK as daily-sessions.ts, installed in the web workspace. The worker's
// downloadS3Object writes a scratch file; here consume the GET body in memory.
import { S3 } from "../../apps/web/node_modules/@aws-sdk/client-s3";

const CHANNEL = "Rocket League Esports";
const DAYS = ["2026-12-12", "2026-12-13", "2026-12-14"];
const DAY = "2026-12-13";
const START = new Date(DAY);
const END = new Date("2026-12-14");
const WINDOW = { gte: new Date("2026-12-12"), lt: new Date("2026-12-15") };
const PLATFORMS = streamHatchetPlatforms("youtube");
const BUCKET = "streamhatchet-aggregations";
const MINUTE = 60_000;
type Interval = [number, number];
type CsvRow = Record<string, string>;

class DiagnosticError extends Error {}

// Root tsx has no @/ alias. Load the actual web service under its own config.
function loadService() {
  process.env.TSX_TSCONFIG_PATH = resolve("apps/web/tsconfig.json");
  process.env.LOG_LEVEL = "error"; // keep stdout JSON, including on rank warnings
  const unregister = register();
  try {
    const service: typeof import("../../apps/web/src/server/services/game-recent-streams") = require("../../apps/web/src/server/services/game-recent-streams");
    return service.getGameRecentStreams;
  } finally {
    unregister();
  }
}

async function snapshot(tx: Prisma.TransactionClient, lastDay: Date) {
  await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
  // Both services declare the full client but use only delegates/$queryRaw.
  // Pass the transaction itself, never the outer client.
  const db = tx as PrismaClient;
  const game = await tx.game.findUniqueOrThrow({
    where: { slug: "rocket-league" },
    select: { id: true, name: true, slug: true },
  });
  const recent = await getGameRecentStreams(db, game, lastDay);
  const { youtube: names } = await streamHatchetNamesForGame(
    db,
    game.id,
    new Date(recent.firstDay),
  );
  // Prefer the historical display name on the row under investigation.
  const name = { equals: CHANNEL, mode: "insensitive" } as const;
  const matches = await tx.shChannelGameDaily.findMany({
    where: {
      platform: "yt",
      date: START,
      gameName: { in: names },
      displayName: name,
    },
    select: { platformUserId: true },
  });
  const candidates = matches.length
    ? matches
    : await tx.platformAccount.findMany({
        where: {
          platform: "youtube",
          OR: [{ platformDisplayName: name }, { platformUsername: name }],
        },
        select: { platformUserId: true },
      });
  const ids = [...new Set(candidates.map((r) => r.platformUserId))];
  const platformUserId = ids[0];
  if (!platformUserId || ids.length !== 1) {
    throw new DiagnosticError(
      `Expected one YouTube ID for ${CHANNEL}; found ${ids.length}`,
    );
  }
  const channel = { platformUserId, platform: { in: PLATFORMS } };
  const daily = { ...channel, date: WINDOW };
  const games = await tx.shChannelGameDaily.findMany({
    where: daily,
    orderBy: [{ date: "asc" }, { gameName: "asc" }],
  });
  const days = await tx.shChannelDaily.findMany({
    where: daily,
    select: {
      platform: true,
      date: true,
      intervals: true,
      gameNames: true,
      airtimeMinutes: true,
      minutesWatched: true,
      peakViewers: true,
    },
    orderBy: { date: "asc" },
  });
  const imports = await tx.streamHatchetSourceObject.findMany({
    where: { platform: "yt", dataset: "profile_game", partitionDate: WINDOW },
    select: {
      partitionDate: true,
      status: true,
      lastImportedAt: true,
      etag: true,
    },
    orderBy: { partitionDate: "asc" },
  });
  const facts = await tx.streamSessionFact.findMany({
    where: {
      ...channel,
      streamBeginsAt: { lt: WINDOW.lt },
      streamEndsAt: { gt: WINDOW.gte },
    },
    orderBy: { streamBeginsAt: "asc" },
  });
  const streams = recent.streams.filter(
    (s) =>
      s.platform === "youtube" &&
      s.platformUserId === platformUserId &&
      DAYS.includes(s.day),
  );
  return {
    channel: CHANNEL,
    platformUserId,
    game,
    names,
    imports,
    games,
    days,
    facts,
    recent: { firstDay: recent.firstDay, lastDay: recent.lastDay, streams },
  };
}

// As in workers/lib/streamhatchet-daily-sessions.ts, records can contain
// quoted commas, doubled quotes and newlines. Only materialize this user's rows.
function fields(record: string): string[] {
  const values: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i <= record.length; i++) {
    if (record[i] === '"') quoted = !quoted;
    if (!quoted && (record[i] === "," || i === record.length)) {
      values.push(
        record.slice(start, i).replace(/^"|"$/g, "").replace(/""/g, '"'),
      );
      start = i + 1;
    }
  }
  return values;
}

async function channelRows(s3: S3, Key: string, id: string, columns: string[]) {
  const { Body } = await s3.getObject({ Bucket: BUCKET, Key });
  if (!(Body instanceof Readable)) throw new DiagnosticError("Missing S3 body");
  const rows: CsvRow[] = [];
  let header: string[] | undefined;
  let pending = "";
  for await (const line of createInterface({
    input: Body,
    crlfDelay: Infinity,
  })) {
    if (!line && !pending) continue;
    const record = pending + line;
    if ((record.match(/"/g)?.length ?? 0) % 2) {
      pending = record + "\n";
      continue;
    }
    pending = "";
    if (!header) {
      header = fields(record.replace(/^\uFEFF/, ""));
      if (["user_id", ...columns].some((column) => !header!.includes(column))) {
        throw new DiagnosticError("Missing CSV column");
      }
    } else if (record.includes(id)) {
      const values = fields(record);
      if (values.length !== header.length)
        throw new DiagnosticError("Invalid CSV row");
      if (values[header.indexOf("user_id")] === id) {
        rows.push(
          Object.fromEntries(header.map((key, i) => [key, values[i]!])),
        );
      }
    }
  }
  if (!header || pending) throw new DiagnosticError("Incomplete CSV");
  return rows;
}

async function profileRows(s3: S3, partition: string, id: string) {
  const Prefix = `channels/yt/profile_game/day/${partition}/`;
  const list = await s3.listObjectsV2({ Bucket: BUCKET, Prefix });
  const files = list.Contents?.filter((o) => o.Key && o.Size) ?? [];
  if (list.IsTruncated || !files.length)
    throw new DiagnosticError("Missing or incomplete profile_game listing");
  const rows: CsvRow[] = [];
  for (const file of files) {
    rows.push(
      ...(await channelRows(s3, file.Key!, id, [
        "game",
        "game_airtime_minutes",
        "game_minutes_watched",
        "game_max_viewers",
      ])),
    );
  }
  return rows;
}

async function stretches(s3: S3, partition: string, day: string, id: string) {
  const key = `daily_sessions_games/sessions_games/yt/day/${partition}/${day}.csv`;
  const rows = await channelRows(s3, key, id, [
    "stream_begins",
    "stream_ends",
    "game",
    "video_id",
  ]);
  return rows.map((row): GameSegment => {
    const beginsAt = Number(row.stream_begins) * 1000;
    const endsAt = Number(row.stream_ends) * 1000;
    if (!beginsAt || !Number.isFinite(endsAt) || endsAt <= beginsAt) {
      throw new DiagnosticError("Invalid game stretch");
    }
    return {
      userId: id,
      videoId: row.video_id || null,
      game: row.game!,
      beginsAt,
      endsAt,
    };
  });
}

// One unavailable export must not erase the DB evidence or the other files.
async function readExports(id: string) {
  const s3 = new S3({ region: "us-east-1", profile: "streamhatchet-readonly" });
  const errors: string[] = [];
  async function read<T>(label: string, load: () => Promise<T>) {
    try {
      return await load();
    } catch (error) {
      errors.push(`${label}: ${safeError(error)}`);
      return null;
    }
  }
  try {
    const results = [];
    for (const day of DAYS) {
      const partition = `year=2026/month=12/day=${day.slice(-2)}`;
      const profile = await read(`${day} profile_game`, () =>
        profileRows(s3, partition, id),
      );
      const segments = await read(`${day} sessions_games`, () =>
        stretches(s3, partition, day, id),
      );
      results.push({ day, profile, segments });
    }
    if (errors.length) process.exitCode = 1;
    return { results, errors };
  } finally {
    s3.destroy();
  }
}

function clipped(begin: number, end: number): Interval {
  return [Math.max(begin, START.getTime()), Math.min(end, END.getTime())];
}

function sum(values: number[]) {
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
}

function reconcile(
  data: Awaited<ReturnType<typeof snapshot>>,
  raw: Awaited<ReturnType<typeof readExports>> | null,
) {
  const { facts, ...stored } = data;
  const names = new Set(data.names.map(normalizePopularGameName));
  const isRL = (name: string) => names.has(normalizePopularGameName(name));
  const target = raw?.results.find((r) => r.day === DAY);
  const profile = target?.profile?.filter((r) =>
    data.names.includes(r.game!.trim()),
  );
  const segments = target?.segments;
  const assigned = segments
    ? assignSegmentsToFacts(facts, segments, START)
    : null;
  const games = data.games.filter(
    (r) => utcDayKey(r.date) === DAY && r.platform === "yt",
  );
  const selected = games.filter((r) => data.names.includes(r.gameName));
  const measures: Record<string, number | null> = {
    workbookHoursTimes60OverAverage: (154501 * 60) / 20973,
    recentStreams:
      data.recent.streams.find((s) => s.day === DAY)?.airtimeMinutes ?? null,
    storedRocketLeague: sum(selected.map((r) => r.airtimeMinutes)),
    storedAllGamesSum: sum(games.map((r) => r.airtimeMinutes)),
    channelAllGames:
      data.days.find((r) => utcDayKey(r.date) === DAY && r.platform === "yt")
        ?.airtimeMinutes ?? null,
    profileGameRocketLeague: sum(
      profile?.map((r) => Number(r.game_airtime_minutes)) ?? [],
    ),
  };
  const sessions = facts.map((f) => {
    const overlap = dayOverlap(f, START);
    const minutes = gameMinutesForDay(f.gameMinutesByDay, DAY);
    const shares = splitFactByGame(
      { ...f, airtimeMinutes: Math.round(f.airtimeMinutes * overlap.fraction) },
      f,
      DAY,
    );
    const elapsed =
      (f.streamEndsAt.getTime() - f.streamBeginsAt.getTime()) / MINUTE;
    const estimated = shares.reduce(
      (n, s) => n + (isRL(s.gameName) ? s.airtimeMinutes : 0),
      0,
    );
    if (overlap.minutes > 0) {
      const label = `${f.platform}/${f.platformVideoId ?? f.id}`;
      measures[`${label} full stored airtime`] = f.airtimeMinutes;
      measures[`${label} full elapsed`] = elapsed;
      measures[`${label} elapsed in day`] = overlap.minutes;
      measures[`${label} rollup estimate RL`] = estimated;
    }
    return {
      id: f.id,
      platform: f.platform,
      videoId: f.platformVideoId,
      title: f.sessionTitle,
      partitionDate: f.partitionDate,
      streamBeginsAt: f.streamBeginsAt,
      streamEndsAt: f.streamEndsAt,
      elapsed,
      airtimeMinutes: f.airtimeMinutes,
      averageViewers: f.averageViewers,
      minutesWatched: f.minutesWatched,
      peakViewers: f.peakViewers,
      primaryGameName: f.primaryGameName,
      allGameNames: f.allGameNames,
      gameMinutesByDay: f.gameMinutesByDay,
      sightingsByDay: f.sightingsByDay,
      dec13:
        overlap.minutes > 0
          ? {
              elapsed: overlap.minutes,
              estimatedRocketLeague: estimated,
              estimateBasis: minutes
                ? "gameMinutesByDay weights"
                : "equal category split",
              matchedExportMinutes: assigned?.byFact.get(f.id) ?? null,
            }
          : null,
    };
  });
  const active = sessions.filter((s) => s.dec13);
  const spans = active.map((s) =>
    clipped(s.streamBeginsAt.getTime(), s.streamEndsAt.getTime()),
  );
  measures.fullStoredSumForOverlappingSessions = sum(
    active.map((s) => s.airtimeMinutes),
  );
  measures.fullElapsedSumForOverlappingSessions = sum(
    active.map((s) => s.elapsed),
  );
  measures.sessionElapsedSum = spans.length
    ? totalMinutes(spans) / MINUTE
    : null;
  measures.sessionElapsedUnion = spans.length
    ? totalMinutes(mergeIntervals(spans)) / MINUTE
    : null;
  measures.estimatedRocketLeagueSum = sum(
    active.map((s) => s.dec13!.estimatedRocketLeague),
  );

  // Per-day game totals lack start/end times. Never infer an exact game
  // union from them. Use the stretches, including ones with no local fact.
  const videos = new Map<string | null, Interval[]>();
  for (const s of segments ?? []) {
    if (!isRL(s.game)) continue;
    const span = clipped(s.beginsAt, s.endsAt);
    if (span[1] <= span[0]) continue;
    const ranges = videos.get(s.videoId) ?? [];
    ranges.push(span);
    videos.set(s.videoId, ranges);
  }
  const ranges = [...videos.values()].flatMap(mergeIntervals);
  for (const [video, spans] of videos) {
    if (video)
      measures[`${video} export RL`] =
        totalMinutes(mergeIntervals(spans)) / MINUTE;
  }
  measures.rocketLeagueVideoSum =
    ranges.length && !videos.has(null) ? totalMinutes(ranges) / MINUTE : null;
  measures.rocketLeagueUnion = ranges.length
    ? totalMinutes(mergeIntervals(ranges)) / MINUTE
    : null;
  return {
    ...stored,
    sessions,
    dec13: {
      measuresInMinutes: measures,
      matchesRoundedToMinute: Object.fromEntries(
        [442, 458, 1321].map((n) => [
          n,
          Object.keys(measures).filter(
            (k) => Math.round(measures[k] ?? NaN) === n,
          ),
        ]),
      ),
      storedRocketLeagueWatchMinutes: sum(
        selected.map((r) => Number(r.minutesWatched)),
      ),
      profileRocketLeagueWatchMinutes: sum(
        profile?.map((r) => Number(r.game_minutes_watched)) ?? [],
      ),
      unmatchedSegments: assigned?.unmatchedSegments ?? null,
      missingRocketLeagueVideoIds: videos.has(null),
    },
    exports: raw
      ? {
          errors: raw.errors,
          days: raw.results.map(({ day, profile, segments }) => ({
            day,
            profile,
            stretches:
              segments?.map(({ videoId, game, beginsAt, endsAt }) => ({
                videoId,
                game,
                start: new Date(beginsAt),
                end: new Date(endsAt),
              })) ?? null,
          })),
        }
      : "Not requested. Use --sh for profile_game and timestamped game stretches.",
  };
}

function safeError(error: unknown) {
  if (error instanceof DiagnosticError) return error.message;
  if (error instanceof Error && /^\w+$/.test(error.name)) return error.name;
  return "Unexpected error";
}

const getGameRecentStreams = loadService();

async function main() {
  const { values } = parseArgs({
    options: {
      sh: { type: "boolean" },
      "last-day": { type: "string", default: "2026-12-15" },
    },
  });
  const last = values["last-day"];
  if (last !== "2026-12-15" && last !== "2026-12-16") {
    throw new DiagnosticError("--last-day must be 2026-12-15 or 2026-12-16");
  }
  const db = new PrismaClient();
  const data = await db
    .$transaction((tx) => snapshot(tx, new Date(last)), {
      timeout: 60_000,
    })
    .finally(() => db.$disconnect());
  const raw = values.sh ? await readExports(data.platformUserId) : null;
  console.log(
    JSON.stringify(
      reconcile(data, raw),
      (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
      2,
    ),
  );
}

main().catch((error) => {
  console.error(`Rocket League diagnostic failed: ${safeError(error)}`);
  process.exitCode = 1;
});
