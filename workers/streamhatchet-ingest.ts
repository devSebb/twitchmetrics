/**
 * StreamHatchet Daily Session Ingestion
 *
 * Reads StreamHatchet S3 daily session summary files and imports normalized
 * stream-session facts plus daily rollups. Defaults to dry-run; pass --write
 * to persist. The first intended production target is KICK.
 *
 * Usage:
 *   pnpm worker:streamhatchet -- --platform kick --date 2026-05-13
 *   pnpm worker:streamhatchet -- --platform kick --date 2026-05-13 --write
 *   pnpm worker:streamhatchet -- --platform kick --days 30 --write
 *   pnpm worker:streamhatchet -- --platform twitch --date 2026-05-13 --matched-only --write
 *   pnpm worker:streamhatchet -- --platform yt --start-date 2026-04-10 --end-date 2026-08-15 --fill-missing --write
 *
 * --recompute-rollups  rebuild rollups for a date range from facts already in the
 *                database — no S3 download, no parsing. Used by the Phase C backfill
 *                and after any change to the rollup builder. Honours --platform,
 *                --date / --start-date+--end-date / --days and --matched-only.
 *                Dry-run prints what it would rebuild; --write applies.
 *                Also rebuilds that date's CreatorDailyRollup (merged airtime
 *                across platforms) unless --skip-creator-rollups.
 * --creator-rollups-only  rebuild ONLY CreatorDailyRollup for the date range.
 *                Use after the per-platform rollups are already correct.
 * --force        delete the object's facts and re-import everything, rebuild rollups.
 *                Refuses a file under 95 % of the rows last imported from it (a
 *                truncated re-export would replace full facts); --allow-smaller
 *                overrides when the smaller file is known to be right.
 *                Twitch facts are only deleted once the new file is verified.
 * --row-limit N  read only the first N rows. Dry run only for Twitch, where a file
 *                is written whole or not at all (see assertCompleteTwitchFile).
 * --fill-missing re-parse an already-imported object WITHOUT deleting: only rows the
 *                unique key does not yet hold get inserted (createMany skipDuplicates),
 *                then that day's rollups are rebuilt. Used to backfill the yt rows the
 *                old (video-id-less) unique key silently dropped — ~8%/day of concurrent
 *                streams — without rewriting the ~92% that were fine.
 * --refresh-regenerated  pick up files Stream Hatchet re-exported after we imported
 *                them (weekly sweep, .github/workflows/sh-regenerated-files.yml). An
 *                unchanged ETag is already skipped. A re-export is upserted — never
 *                deleted first — only when it has at least 1 % MORE rows than the file
 *                we imported: that is a truncated day being fixed. One SMALLER than 95 %
 *                is refused: on 2026-10-07 and again 10-16 SH replaced full twitch days
 *                (~85k rows) with ~14k-row truncations, and a --force re-import of those
 *                wiped the full facts. Anything in between is a same-size re-run (SH
 *                re-exports whole months with identical counts) and is left alone.
 *                Afterwards the days either side of each re-imported date (streams
 *                cross midnight) and their creator rollups are rebuilt.
 */

import { PrismaClient, Prisma, type Platform } from "@prisma/client";
import {
  REGENERATED_MIN_ROW_SHARE,
  assertCompleteTwitchFile,
  collectTwitchSessions,
  recomputeCreatorRollups as coreRecomputeCreatorRollups,
  recomputeRollups as coreRecomputeRollups,
  upsertStreamSessionFacts,
} from "@twitchmetrics/core/rollups";
import {
  buildDailySessionKey,
  countS3CsvRows,
  downloadS3Object,
  headS3Object,
  parseDailySessionCsv,
  type DailySessionPlatform,
  type StreamHatchetDailySession,
} from "./lib/streamhatchet-daily-sessions";
import { SH_DAILY_SESSIONS_JOB_TYPE } from "../apps/web/src/server/services/ingestion/job-types";

const prisma = new PrismaClient();
const args = process.argv.slice(2);

const VALID_PLATFORMS = new Set<DailySessionPlatform>([
  "kick",
  "twitch",
  "yt",
  "ytg",
  "facebook",
]);

const DEFAULT_BUCKET = "streamhatchet-aggregations";
const DEFAULT_PREFIX = "daily_sessions/summary";
const DEFAULT_PROFILE = "streamhatchet-readonly";
const SOURCE = "streamhatchet";
const BATCH_SIZE = 1000;
const DB_MAX_RETRIES = 5;
// --refresh-regenerated: a re-export under REGENERATED_MIN_ROW_SHARE (core) of
// the rows we imported is a truncation, not a correction. Weekday swing doesn't
// apply — same day. One has to bring this much more to be worth re-reading.
const REGENERATED_GAIN_ROW_SHARE = 1.01;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Same transient-Neon-error set as the social-profiles worker: the pooled
// connection drops every ~15-20 min on long runs and killed multi-day
// backfills mid-createMany.
function isRetryableDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Server has closed the connection|Transaction already closed|Can't reach database server|Timed out fetching a new connection|connection pool|ECONNRESET|Response from the Engine was empty/i.test(
    msg,
  );
}

/** Retry any idempotent DB op on transient Neon connection/timeout errors. */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = DB_MAX_RETRIES,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!isRetryableDbError(e) || attempt > maxRetries) throw e;
      log("warn", "Transient DB error — retrying", {
        attempt,
        error: e instanceof Error ? e.message.slice(0, 200) : String(e),
      });
      await sleep(1000 * attempt);
    }
  }
}

type ImportConfig = {
  bucket: string;
  prefix: string;
  profile: string;
  region: string | undefined;
  platform: DailySessionPlatform;
  dates: Date[];
  write: boolean;
  force: boolean;
  fillMissing: boolean;
  matchedOnly: boolean;
  recomputeRollupsOnly: boolean;
  creatorRollupsOnly: boolean;
  skipCreatorRollups: boolean;
  refreshRegenerated: boolean;
  allowSmaller: boolean;
  rowLimit: number | undefined;
};

type ExistingProfileMatch = {
  creatorProfileId: string;
  accountId: string;
};

function argValue(name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
}

function parseDate(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Invalid date '${value}'. Use YYYY-MM-DD.`);
  }
  return new Date(`${value}T00:00:00.000Z`);
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function dateRange(start: Date, end: Date): Date[] {
  const dates: Date[] = [];
  for (
    let cursor = new Date(start);
    cursor.getTime() <= end.getTime();
    cursor = new Date(cursor.getTime() + 86_400_000)
  ) {
    dates.push(cursor);
  }
  return dates;
}

function parseConfig(): ImportConfig {
  const platformArg = argValue("--platform") ?? "kick";
  if (!VALID_PLATFORMS.has(platformArg as DailySessionPlatform)) {
    throw new Error(`Unsupported platform '${platformArg}'.`);
  }

  const rowLimitArg = argValue("--row-limit");
  const rowLimit = rowLimitArg ? Number.parseInt(rowLimitArg, 10) : undefined;

  // A category row past the limit would be missing from its session.
  if (
    platformArg === "twitch" &&
    args.includes("--write") &&
    args.includes("--row-limit")
  ) {
    throw new Error("--row-limit cannot be combined with --write for twitch.");
  }

  let dates: Date[];
  const singleDate = argValue("--date");
  const startDate = argValue("--start-date");
  const endDate = argValue("--end-date");
  const daysArg = argValue("--days");

  if (singleDate) {
    dates = [parseDate(singleDate)];
  } else if (startDate && endDate) {
    dates = dateRange(parseDate(startDate), parseDate(endDate));
  } else if (daysArg) {
    const days = Number.parseInt(daysArg, 10);
    if (!Number.isFinite(days) || days < 1) {
      throw new Error("--days must be a positive integer.");
    }
    const yesterdayUtc = new Date();
    yesterdayUtc.setUTCHours(0, 0, 0, 0);
    yesterdayUtc.setUTCDate(yesterdayUtc.getUTCDate() - 1);
    const start = new Date(yesterdayUtc.getTime() - (days - 1) * 86_400_000);
    dates = dateRange(start, yesterdayUtc);
  } else {
    const yesterdayUtc = new Date();
    yesterdayUtc.setUTCHours(0, 0, 0, 0);
    yesterdayUtc.setUTCDate(yesterdayUtc.getUTCDate() - 1);
    dates = [yesterdayUtc];
  }

  return {
    bucket:
      argValue("--bucket") ??
      process.env.STREAMHATCHET_S3_BUCKET ??
      DEFAULT_BUCKET,
    prefix:
      argValue("--prefix") ??
      process.env.STREAMHATCHET_S3_PREFIX ??
      DEFAULT_PREFIX,
    profile:
      argValue("--profile") ??
      process.env.STREAMHATCHET_AWS_PROFILE ??
      DEFAULT_PROFILE,
    region: argValue("--region") ?? process.env.AWS_REGION,
    platform: platformArg as DailySessionPlatform,
    dates,
    write: args.includes("--write"),
    force: args.includes("--force"),
    fillMissing: args.includes("--fill-missing"),
    matchedOnly: args.includes("--matched-only"),
    recomputeRollupsOnly:
      args.includes("--recompute-rollups") ||
      args.includes("--creator-rollups-only"),
    creatorRollupsOnly: args.includes("--creator-rollups-only"),
    skipCreatorRollups: args.includes("--skip-creator-rollups"),
    refreshRegenerated: args.includes("--refresh-regenerated"),
    allowSmaller: args.includes("--allow-smaller"),
    rowLimit:
      rowLimit && Number.isFinite(rowLimit) && rowLimit > 0
        ? rowLimit
        : undefined,
  };
}

function log(
  level: "info" | "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
) {
  const ts = new Date().toISOString();
  const extra = data ? ` ${JSON.stringify(data)}` : "";
  console[level](`[${ts}] [streamhatchet-ingest] ${message}${extra}`);
}

function toInternalPlatform(platform: DailySessionPlatform): Platform | null {
  switch (platform) {
    case "kick":
      return "kick";
    case "twitch":
      return "twitch";
    case "yt":
    case "ytg":
      return "youtube";
    default:
      return null;
  }
}

function jsonValue(
  value: unknown,
): Prisma.InputJsonValue | Prisma.NullTypes.JsonNull {
  if (value == null) return Prisma.JsonNull;
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function importMode(
  config: Pick<ImportConfig, "matchedOnly">,
): "matched" | "full" {
  return config.matchedOnly ? "matched" : "full";
}

function metadataImportMode(
  metadata: Prisma.JsonValue | null,
): "matched" | "full" | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return "full";
  }
  const value = (metadata as { importMode?: unknown }).importMode;
  return value === "matched" || value === "full" ? value : "full";
}

function canSkipImportedObject(input: {
  existingMode: "matched" | "full" | null;
  currentMode: "matched" | "full";
}): boolean {
  if (input.existingMode === input.currentMode) return true;
  return input.existingMode === "full" && input.currentMode === "matched";
}

async function loadExistingProfileMatches(
  platform: DailySessionPlatform,
): Promise<{
  byPlatformUserId: Map<string, ExistingProfileMatch>;
  byUsername: Map<string, ExistingProfileMatch>;
}> {
  const internalPlatform = toInternalPlatform(platform);
  if (!internalPlatform) {
    return { byPlatformUserId: new Map(), byUsername: new Map() };
  }

  const accounts = await withRetry(() =>
    prisma.platformAccount.findMany({
      where: { platform: internalPlatform },
      select: {
        id: true,
        platformUserId: true,
        platformUsername: true,
        creatorProfileId: true,
        // Stub-owned accounts (same-platform merge collision) resolve to the
        // canonical creator so their facts never land on a redirect stub.
        creatorProfile: { select: { mergedIntoId: true } },
      },
    }),
  );

  const byPlatformUserId = new Map<string, ExistingProfileMatch>();
  const byUsername = new Map<string, ExistingProfileMatch>();

  for (const account of accounts) {
    const match = {
      accountId: account.id,
      creatorProfileId:
        account.creatorProfile.mergedIntoId ?? account.creatorProfileId,
    };
    byPlatformUserId.set(account.platformUserId, match);
    byUsername.set(account.platformUsername.toLowerCase(), match);
  }

  return { byPlatformUserId, byUsername };
}

function resolveCreatorProfileId(
  session: StreamHatchetDailySession,
  matches: Awaited<ReturnType<typeof loadExistingProfileMatches>>,
): string | null {
  const idMatch = matches.byPlatformUserId.get(session.platformUserId);
  if (idMatch) return idMatch.creatorProfileId;

  // Username fallback is intentionally limited to KICK. Twitch and YouTube
  // have stable platform IDs in StreamHatchet, so targeted imports should not
  // rely on potentially ambiguous display/user names.
  if (session.platform !== "kick") return null;

  return (
    matches.byUsername.get(session.platformUsername.toLowerCase())
      ?.creatorProfileId ?? null
  );
}

function sessionCreateInput(
  session: StreamHatchetDailySession,
  sourceObjectId: string,
  creatorProfileId: string | null,
): Prisma.StreamSessionFactCreateManyInput {
  return {
    source: session.source,
    sourceObjectId,
    creatorProfileId,
    platform: session.platform,
    platformUserId: session.platformUserId,
    platformVideoId: session.platformVideoId,
    platformUsername: session.platformUsername,
    platformDisplayName: session.platformDisplayName,
    platformLogoUrl: session.platformLogoUrl,
    country: session.country,
    partitionDate: session.partitionDate,
    streamBeginsAt: session.streamBeginsAt,
    streamEndsAt: session.streamEndsAt,
    peakViewersAt: session.peakViewersAt,
    sessionTitle: session.sessionTitle,
    primaryGameName: session.primaryGameName,
    allGameNames: session.allGameNames,
    airtimeMinutes: session.airtimeMinutes,
    minutesWatched: session.minutesWatched,
    sessionViews: session.sessionViews,
    averageViewers: session.averageViewers,
    averageViewersGlobal: session.averageViewersGlobal,
    peakViewers: session.peakViewers,
    share: session.share,
    shareCrossPlatform: session.shareCrossPlatform,
    bestRank: session.bestRank,
    averageRank: session.averageRank,
    worstRank: session.worstRank,
    aggregation: session.aggregation,
    rawData: jsonValue(session.rawData),
    contentLabel: jsonValue(session.contentLabel),
    rowHash: session.rowHash,
  };
}

/**
 * Rebuild one partition's rollups. The grouping lives in
 * @twitchmetrics/core/rollups — this worker used to carry a full copy of it,
 * so every rollup change had to be made twice. `retry` keeps the long local
 * backfills alive across Neon connection drops; skipDuplicates makes a
 * retried write batch a no-op.
 */
async function recomputeRollups(input: {
  platform: DailySessionPlatform;
  partitionDate: Date;
  matchedOnly: boolean;
}) {
  return coreRecomputeRollups(prisma, {
    source: SOURCE,
    platform: input.platform,
    partitionDate: input.partitionDate,
    matchedOnly: input.matchedOnly,
    retry: withRetry,
    skipDuplicates: true,
  });
}

/** `aws s3api head-object` on a missing key: "An error occurred (404) ... Not Found". */
function isS3NotFound(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\(404\)|Not Found|NoSuchKey/.test(message);
}

async function importOneDate(config: ImportConfig, date: Date) {
  const key = buildDailySessionKey(config.prefix, date, config.platform);
  const mode = importMode(config);
  log("info", "Inspecting S3 object", {
    bucket: config.bucket,
    key,
    write: config.write,
    matchedOnly: config.matchedOnly,
  });

  // A day SH hasn't delivered yet is not an error to retry for ~17 min: it
  // just isn't there. Skip it and carry on with the other dates (and, in the
  // daily workflow, the other platforms); check-ingestion-health reports the
  // day as "file never imported", so a late file still turns the run red.
  // 2026-10-24: no kick/yt/twitch file for 10-23 at 03:18 UTC, and the
  // retries stopped the whole backfill.
  let metadata: Awaited<ReturnType<typeof headS3Object>>;
  try {
    metadata = await headS3Object(config.bucket, key, {
      profile: config.profile,
      region: config.region,
    });
  } catch (error) {
    if (isS3NotFound(error)) {
      log("warn", "S3 object not delivered yet; skipping date", { key });
      return {
        scanned: 0,
        written: 0,
        skipped: 0,
        failed: 0,
        matched: 0,
        notDelivered: true,
      };
    }
    throw error;
  }
  const s3RowCount = await countS3CsvRows(config.bucket, key, {
    profile: config.profile,
    region: config.region,
  });

  const existingObject = await withRetry(() =>
    prisma.streamHatchetSourceObject.findUnique({
      where: { bucket_key: { bucket: config.bucket, key } },
    }),
  );

  // lastImportedAt is only set once every row is written: a "completed" object
  // without it was finalized over a killed import (twitch 2026-10-06, 0 rows).
  // A sweep's dry run skips unchanged files too, so it previews only what a
  // --write run would re-read.
  if (
    (config.write || config.refreshRegenerated) &&
    existingObject &&
    existingObject.status === "completed" &&
    existingObject.lastImportedAt != null &&
    existingObject.etag === metadata.etag &&
    canSkipImportedObject({
      existingMode: metadataImportMode(existingObject.metadata),
      currentMode: mode,
    }) &&
    !config.force &&
    !config.fillMissing
  ) {
    log("info", "Object already imported; skipping", {
      key,
      etag: metadata.etag,
      importMode: metadataImportMode(existingObject.metadata),
      requestedMode: mode,
    });
    return {
      scanned: 0,
      written: 0,
      skipped: Number(existingObject.importedRows),
      failed: 0,
      matched: 0,
    };
  }

  if (
    (config.refreshRegenerated ||
      config.force ||
      (config.write && config.platform === "twitch")) &&
    !config.allowSmaller &&
    existingObject?.rowCount != null &&
    s3RowCount != null &&
    s3RowCount < existingObject.rowCount * REGENERATED_MIN_ROW_SHARE
  ) {
    log("warn", "Re-export is smaller than the imported file; refusing it", {
      key,
      importedRows: existingObject.rowCount,
      reExportRows: s3RowCount,
    });
    return {
      scanned: 0,
      written: 0,
      skipped: 0,
      failed: 0,
      matched: 0,
      refusedSmaller: true,
    };
  }
  if (
    config.refreshRegenerated &&
    existingObject?.rowCount != null &&
    s3RowCount != null &&
    s3RowCount < existingObject.rowCount * REGENERATED_GAIN_ROW_SHARE
  ) {
    log("info", "Re-export is the same size as the imported file; leaving it", {
      key,
      importedRows: existingObject.rowCount,
      reExportRows: s3RowCount,
    });
    return { scanned: 0, written: 0, skipped: 0, failed: 0, matched: 0 };
  }
  if (config.refreshRegenerated && !config.write) {
    log("info", "Would re-import re-exported file", {
      key,
      importedRows: existingObject?.rowCount ?? null,
      reExportRows: s3RowCount,
    });
    return { scanned: 0, written: 0, skipped: 0, failed: 0, matched: 0 };
  }

  const localPath = await downloadS3Object(
    config.bucket,
    key,
    { profile: config.profile, region: config.region },
    // Twitch: the object HEAD described, or the download fails.
    config.platform === "twitch" ? (metadata.etag ?? undefined) : undefined,
  );

  const matches = await loadExistingProfileMatches(config.platform);
  let matchedSessions = 0;
  let written = 0;
  // Re-sighted streams merged into an existing row (see upsert): not new rows,
  // and not skipped either.
  let updatedSessions = 0;
  let pendingBatch: Prisma.StreamSessionFactCreateManyInput[] = [];
  // Twitch is written once the whole file is read: a session can have several
  // rows in it, and only then are they all known. Other platforms stream.
  const twitchFile =
    config.platform === "twitch" ? collectTwitchSessions() : null;
  let bytesRead = 0;

  let sourceObjectId: string | null = null;

  if (!config.write) {
    const parseStats = await parseDailySessionCsv({
      filePath: localPath,
      platform: config.platform,
      partitionDate: date,
      rowLimit: config.rowLimit,
      onSession: (session) => {
        if (resolveCreatorProfileId(session, matches)) matchedSessions++;
      },
    });

    log("info", "Dry run complete for date", {
      date: formatDate(date),
      s3RowCount,
      parsedRows: parseStats.rowsAccepted,
      rejectedRows: parseStats.rowsRejected,
      matchedExistingProfiles: matchedSessions,
      matchedOnly: config.matchedOnly,
      objectSize: metadata.size?.toString() ?? null,
      etag: metadata.etag,
    });
    return {
      scanned: parseStats.rowsScanned,
      written: 0,
      skipped: parseStats.rowsAccepted,
      failed: parseStats.rowsRejected,
      matched: matchedSessions,
    };
  }

  const sourceObject = await withRetry(() =>
    prisma.streamHatchetSourceObject.upsert({
      where: { bucket_key: { bucket: config.bucket, key } },
      update: {
        etag: metadata.etag,
        size: metadata.size,
        lastModified: metadata.lastModified,
        platform: config.platform,
        partitionDate: date,
        status: "running",
        // Twitch keeps the last imported count until the file is verified: the
        // --allow-smaller check compares with it.
        ...(twitchFile ? {} : { rowCount: s3RowCount }),
        // Cleared until this attempt writes its last row.
        lastImportedAt: null,
        errorSummary: null,
        metadata: {
          s3RowCount,
          rowLimit: config.rowLimit ?? null,
          importMode: mode,
          matchedOnly: config.matchedOnly,
        } satisfies Prisma.InputJsonValue,
      },
      create: {
        bucket: config.bucket,
        key,
        etag: metadata.etag,
        size: metadata.size,
        lastModified: metadata.lastModified,
        platform: config.platform,
        partitionDate: date,
        status: "running",
        rowCount: twitchFile ? null : s3RowCount,
        metadata: {
          s3RowCount,
          rowLimit: config.rowLimit ?? null,
          importMode: mode,
          matchedOnly: config.matchedOnly,
        } satisfies Prisma.InputJsonValue,
      },
    }),
  );
  sourceObjectId = sourceObject.id;

  async function deletePreviousFacts() {
    await withRetry(() =>
      prisma.streamSessionFact.deleteMany({
        where: { sourceObjectId: sourceObject.id },
      }),
    );
  }
  if (config.force && !twitchFile) await deletePreviousFacts();

  async function flushPendingBatch() {
    if (pendingBatch.length === 0) return;
    // Upsert, not createMany: a stream still live at the export cut is
    // re-sighted in the next file with a slid window, and merges into the row
    // it already has (see upsertStreamSessionFacts).
    const result = await withRetry(() =>
      upsertStreamSessionFacts(prisma, pendingBatch, {
        completeFile: twitchFile !== null,
      }),
    );
    written += result.inserted;
    updatedSessions += result.updated;
    pendingBatch = [];
  }

  const parseStats = await parseDailySessionCsv({
    filePath: localPath,
    platform: config.platform,
    partitionDate: date,
    rowLimit: config.rowLimit,
    ...(twitchFile
      ? {
          onChunk: (chunk: Buffer) => {
            bytesRead += chunk.length;
          },
        }
      : {}),
    onSession: async (session) => {
      const creatorProfileId = resolveCreatorProfileId(session, matches);
      if (creatorProfileId) matchedSessions++;
      if (config.matchedOnly && !creatorProfileId) return;
      const row = sessionCreateInput(
        session,
        sourceObject.id,
        creatorProfileId,
      );
      if (twitchFile) {
        twitchFile.add(row);
        return;
      }
      pendingBatch.push(row);
      if (pendingBatch.length >= BATCH_SIZE) {
        await flushPendingBatch();
      }
    },
  });
  if (twitchFile) {
    assertCompleteTwitchFile({
      key,
      sizes: [metadata.size],
      expectedRows: s3RowCount,
      // --allow-smaller: the file is known to be right at its size.
      previousRows: config.allowSmaller ? null : existingObject?.rowCount,
      bytesRead,
      rowsScanned: parseStats.rowsScanned,
      rowsRejected: parseStats.rowsRejected,
    });
    if (config.force) await deletePreviousFacts();
    const sessions = twitchFile.sessions();
    for (let i = 0; i < sessions.length; i += BATCH_SIZE) {
      pendingBatch = sessions.slice(i, i + BATCH_SIZE);
      await flushPendingBatch();
    }
    // Rows that joined another row of their session.
    updatedSessions += twitchFile.rowCount() - sessions.length;
  }
  await flushPendingBatch();

  const rollups = await recomputeRollups({
    platform: config.platform,
    partitionDate: date,
    matchedOnly: config.matchedOnly,
  });

  // In fill-missing mode the rows already present count as imported too;
  // `written` is only the delta this pass added.
  const priorImported =
    config.fillMissing && !config.force
      ? Number(existingObject?.importedRows ?? 0)
      : 0;
  const importedRows = priorImported + written;

  await withRetry(() =>
    prisma.streamHatchetSourceObject.update({
      where: { id: sourceObject.id },
      data: {
        status: "completed",
        rowCount: s3RowCount ?? parseStats.rowsScanned,
        importedRows,
        skippedRows: Math.max(0, parseStats.rowsAccepted - importedRows),
        failedRows: parseStats.rowsRejected,
        lastImportedAt: new Date(),
        metadata: {
          s3RowCount,
          parsedRows: parseStats.rowsAccepted,
          matchedExistingProfiles: matchedSessions,
          matchedOnly: config.matchedOnly,
          importMode: mode,
          sourceObjectId,
          rollups,
        } satisfies Prisma.InputJsonValue,
      },
    }),
  );

  log("info", "Import complete for date", {
    date: formatDate(date),
    parsedRows: parseStats.rowsAccepted,
    written,
    updated: updatedSessions,
    skippedOrDuplicateRows: parseStats.rowsAccepted - written - updatedSessions,
    rejectedRows: parseStats.rowsRejected,
    matchedExistingProfiles: matchedSessions,
    matchedOnly: config.matchedOnly,
    ...rollups,
  });

  return {
    scanned: parseStats.rowsScanned,
    written,
    updated: updatedSessions,
    skipped: parseStats.rowsAccepted - written - updatedSessions,
    failed: parseStats.rowsRejected,
    matched: matchedSessions,
  };
}

/**
 * --recompute-rollups: rebuild each date's rollups straight from the facts
 * already stored. Every other path downloads and re-parses the S3 object
 * first, which is hours of needless work when only the rollup math changed.
 */
async function recomputeRollupsOnly(config: ImportConfig) {
  let channelRollups = 0;
  let gameRollups = 0;
  let channelGameRollups = 0;
  let creatorRollups = 0;

  for (const date of config.dates) {
    const partitionDate = new Date(date);
    partitionDate.setUTCHours(0, 0, 0, 0);

    if (!config.write) {
      const facts = await withRetry(() =>
        prisma.streamSessionFact.count({
          where: { source: SOURCE, platform: config.platform, partitionDate },
        }),
      );
      log("info", "Would rebuild rollups", {
        date: formatDate(partitionDate),
        facts,
        creatorRollups: !config.skipCreatorRollups,
      });
      continue;
    }

    if (!config.creatorRollupsOnly) {
      const rollups = await recomputeRollups({
        platform: config.platform,
        partitionDate,
        matchedOnly: config.matchedOnly,
      });
      channelRollups += rollups.channelRollups;
      gameRollups += rollups.gameRollups;
      channelGameRollups += rollups.channelGameRollups;
      // An interrupted backfill resumes from the last date logged here.
      log("info", "Rollups rebuilt", {
        date: formatDate(partitionDate),
        ...rollups,
      });
    }

    // Per-creator merged airtime spans platforms, so it is rebuilt per date
    // rather than per (platform, date). Running the platforms one after
    // another therefore recomputes this a few times for the same day, which
    // is idempotent.
    if (!config.skipCreatorRollups) {
      const creator = await coreRecomputeCreatorRollups(prisma, {
        source: SOURCE,
        partitionDate,
        retry: withRetry,
      });
      creatorRollups += creator.creatorRollups;
      log("info", "Creator rollups rebuilt", {
        date: formatDate(partitionDate),
        ...creator,
      });
    }
  }

  log("info", "Rollup recompute complete", {
    write: config.write,
    platform: config.platform,
    dates: config.dates.length,
    channelRollups,
    gameRollups,
    channelGameRollups,
    creatorRollups,
  });
}

async function main() {
  const config = parseConfig();

  if (config.recomputeRollupsOnly) {
    log("info", "Rebuilding rollups from stored facts (no S3 read)", {
      platform: config.platform,
      dates: config.dates.map(formatDate),
      matchedOnly: config.matchedOnly,
      write: config.write,
    });
    await recomputeRollupsOnly(config);
    return;
  }

  log("info", "Starting StreamHatchet daily session ingestion", {
    platform: config.platform,
    dates: config.dates.map(formatDate),
    bucket: config.bucket,
    prefix: config.prefix,
    profile: config.profile,
    write: config.write,
    force: config.force,
    fillMissing: config.fillMissing,
    matchedOnly: config.matchedOnly,
    rowLimit: config.rowLimit ?? null,
  });

  let runId: string | null = null;
  if (config.write) {
    const run = await prisma.ingestionRun.create({
      data: {
        domain: "platform",
        scope: "snapshot",
        jobType: SH_DAILY_SESSIONS_JOB_TYPE,
        platform: config.platform,
        status: "running",
      },
    });
    runId = run.id;
  }

  const summary = {
    scanned: 0,
    written: 0,
    skipped: 0,
    failed: 0,
    matched: 0,
  };

  // --refresh-regenerated bookkeeping: what was re-read, what was refused.
  const reimported: Date[] = [];
  const refused: string[] = [];
  const notDelivered: string[] = [];

  try {
    for (const date of config.dates) {
      // A date is retried as a unit on ANY failure (S3 download resets, Neon
      // drops mid-batch): the import is idempotent (ETag ledger + unique key +
      // rollup rebuild), so replaying a date is always safe. Long backoff so a
      // laptop sleep / network blip doesn't kill a multi-hour backfill.
      let result: Awaited<ReturnType<typeof importOneDate>> | null = null;
      for (let attempt = 1; ; attempt++) {
        try {
          result = await importOneDate(config, date);
          break;
        } catch (err) {
          if (attempt >= 8) throw err;
          const waitMs = Math.min(300_000, 15_000 * 2 ** (attempt - 1));
          log("warn", "Date import failed; retrying", {
            date: formatDate(date),
            attempt,
            waitMs,
            error:
              err instanceof Error ? err.message.split("\n")[0] : String(err),
          });
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
      summary.scanned += result.scanned;
      summary.written += result.written;
      summary.skipped += result.skipped;
      summary.failed += result.failed;
      summary.matched += result.matched;
      if ("notDelivered" in result) notDelivered.push(formatDate(date));
      else if ("refusedSmaller" in result) refused.push(formatDate(date));
      else if (config.write && result.scanned > 0) reimported.push(date);
    }

    if (config.refreshRegenerated && config.write && reimported.length > 0) {
      // Each re-imported date already rebuilt its own rollups. Streams that
      // cross midnight also change the days either side, and the per-creator
      // rollup spans platforms, so rebuild both for the whole neighbourhood.
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      const around = new Map<string, Date>();
      for (const date of reimported) {
        for (const offset of [-1, 0, 1]) {
          const day = new Date(date.getTime() + offset * 86_400_000);
          if (day < today) around.set(formatDate(day), day);
        }
      }
      const dates = [...around.values()].sort(
        (a, b) => a.getTime() - b.getTime(),
      );
      log("info", "Rebuilding rollups around re-exported files", {
        reimported: reimported.map(formatDate),
        dates: dates.map(formatDate),
      });
      await recomputeRollupsOnly({
        ...config,
        dates,
        creatorRollupsOnly: false,
        skipCreatorRollups: false,
      });
    }
    if (config.refreshRegenerated) {
      log("info", "Regenerated-file sweep", {
        platform: config.platform,
        reimported: reimported.map(formatDate),
        refusedSmaller: refused,
      });
    }

    if (runId) {
      await prisma.ingestionRun.update({
        where: { id: runId },
        data: {
          status: "completed",
          finishedAt: new Date(),
          recordsScanned: summary.scanned,
          recordsWritten: summary.written,
          recordsSkipped: summary.skipped,
          recordsFailed: summary.failed,
          metadata: {
            matchedExistingProfiles: summary.matched,
            platform: config.platform,
            dates: config.dates.map(formatDate),
            matchedOnly: config.matchedOnly,
            importMode: importMode(config),
          } satisfies Prisma.InputJsonValue,
        },
      });
    }

    log("info", "StreamHatchet ingestion finished", {
      ...summary,
      ...(notDelivered.length > 0 ? { notDelivered } : {}),
    });
  } catch (error) {
    if (runId) {
      await prisma.ingestionRun.update({
        where: { id: runId },
        data: {
          status: "failed",
          finishedAt: new Date(),
          recordsScanned: summary.scanned,
          recordsWritten: summary.written,
          recordsSkipped: summary.skipped,
          recordsFailed: summary.failed,
          errorSummary:
            error instanceof Error
              ? error.message.slice(0, 1000)
              : String(error),
        },
      });
    }
    throw error;
  }
}

main()
  .catch((error) => {
    log("error", "StreamHatchet ingestion failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
