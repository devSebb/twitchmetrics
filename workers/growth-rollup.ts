/**
 * Growth Rollup Worker
 *
 * Computes the follower change (1d / 7d / 30d) of every creator account that
 * has follower readings (MetricSnapshot) and writes it to CreatorGrowthRollup,
 * the table behind the "7-day follower change" on creator cards and the
 * trending lists.
 *
 * WHY IT RUNS FOR EVERYONE. The figure used to be recomputed only by the
 * hook that follows an API poll, so only the ~42,000 polled creators had one.
 * The ~880,000 creators whose follower counts come from Stream Hatchet's
 * weekly export never got a row and their cards read "Not enough history"
 * (2026-12-02). This pass covers every account with a reading.
 *
 * The delta math lives in the shared service
 * (apps/web/src/server/services/creator-growth.ts) so this worker and the
 * post-snapshot hook can never drift. Semantics:
 *   - No reading in the look-back → no row written, an existing row is left
 *   - Missing comparison reading within tolerance → delta/pct = null (unknown)
 *
 * HOW. One read of the last LOOKBACK_DAYS, a day at a time: the stored points
 * (MetricSnapshot, about 2 million), Stream Hatchet's daily channel file for
 * Twitch and YouTube (ShChannelDaily, about 10 million), and every account's
 * current count at its last check. growthPointsFromReadings (creator-growth.ts)
 * turns each account's readings into the points the delta math reads: a count
 * holds between readings where we know it did. Until 2026-12-04 only stored
 * points were read, and as those are written on a change only, 81 % of listed
 * creators' cards said "Not enough history". Then batched upserts; a row is
 * only written when it would change. Rows whose figures are all unknown are
 * not created, only updated where a row already exists.
 *
 * Usage:
 *   tsx workers/growth-rollup.ts              # dry run: computes, prints counts
 *   tsx workers/growth-rollup.ts --write      # writes CreatorGrowthRollup
 */

import { Prisma, PrismaClient } from "@prisma/client";
import {
  computeGrowthFromSnapshots,
  growthPointsFromReadings,
  type GrowthReading,
  type GrowthRollupData,
  type SnapshotPoint,
} from "../apps/web/src/server/services/creator-growth";
import { isWeakFollowerSource } from "../apps/web/src/server/services/follower-sources";

const args = process.argv.slice(2);
const WRITE = args.includes("--write");

/** 30-day window + its 3-day tolerance + the oldest usable newest reading. */
const LOOKBACK_DAYS = 43;
const WRITE_BATCH = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const prisma = new PrismaClient();

function log(message: string, data?: unknown) {
  const line = `[${new Date().toISOString()}] [growth-rollup] ${message}`;
  console.log(data === undefined ? line : `${line} ${JSON.stringify(data)}`);
}

/** A dropped connection is retried (2026-12-04: one closed mid-load). */
function isRetryableDbError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Server has closed the connection|Can't reach database server|Timed out fetching a new connection|connection pool|ECONNRESET|Response from the Engine was empty/i.test(
    message,
  );
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isRetryableDbError(error) || attempt > 5) throw error;
      log("retrying after a dropped connection", { attempt });
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

type ReadingRow = {
  creatorProfileId: string;
  platform: string;
  snapshotAt: Date;
  followerCount: bigint;
  source: string | null;
};

type ExistingRow = {
  creatorProfileId: string;
  platform: string;
  followerCount: bigint;
  delta1d: bigint | null;
  delta7d: bigint | null;
  delta30d: bigint | null;
};

const KIND_CODE = { file: 0, snapshot: 1, weak: 2, now: 3 } as const;
const KIND_OF = ["file", "snapshot", "weak", "now"] as const;
/** Daily-file platform codes that carry followers, by our platform. */
const FILE_PLATFORM: Record<string, string> = {
  twitch: "twitch",
  youtube: "yt",
};

/**
 * Every account's readings in the look-back, as flat [at, count, kind]
 * triples per `${creatorProfileId}:${platform}` (compact: ~12 million).
 */
async function loadSeries(now: Date): Promise<Map<string, SnapshotPoint[]>> {
  const raw = new Map<string, number[]>();
  const add = (key: string, at: number, count: number, kind: number) => {
    const list = raw.get(key);
    if (list) list.push(at, count, kind);
    else raw.set(key, [at, count, kind]);
  };
  const since = now.getTime() - LOOKBACK_DAYS * DAY_MS;

  // Accounts: their current count at the last check, and which key a
  // daily-file channel belongs to.
  const fileKey = new Map<string, string>();
  let cursor: string | null = null;
  let accounts = 0;
  for (;;) {
    const rows: {
      id: string;
      creatorProfileId: string;
      platform: string;
      platformUserId: string;
      followerCount: bigint | null;
      lastSyncedAt: Date | null;
    }[] = await withRetry(() =>
      prisma.$queryRaw(Prisma.sql`
      SELECT id::text AS id, "creatorProfileId"::text AS "creatorProfileId",
             platform::text AS platform, "platformUserId", "followerCount",
             "lastSyncedAt"
      FROM "PlatformAccount"
      ${cursor ? Prisma.sql`WHERE id > ${cursor}::uuid` : Prisma.empty}
      ORDER BY id LIMIT 50000`),
    );
    if (rows.length === 0) break;
    for (const a of rows) {
      const key = `${a.creatorProfileId}:${a.platform}`;
      const filePlatform = FILE_PLATFORM[a.platform];
      if (filePlatform) fileKey.set(`${filePlatform}:${a.platformUserId}`, key);
      const count = a.followerCount == null ? null : Number(a.followerCount);
      // Kick's 0 is "no reach in the export", not a count.
      if (count == null || (a.platform === "kick" && count === 0)) continue;
      const at = a.lastSyncedAt?.getTime();
      if (at == null || at < since || at > now.getTime()) continue;
      add(key, at, count, KIND_CODE.now);
    }
    accounts += rows.length;
    cursor = rows[rows.length - 1]!.id;
  }

  let stored = 0;
  let fileReadings = 0;
  for (let back = 0; back < LOOKBACK_DAYS; back += 1) {
    const end = new Date(now.getTime() - back * DAY_MS);
    const start = new Date(end.getTime() - DAY_MS);
    const rows = await withRetry(() =>
      prisma.$queryRaw<ReadingRow[]>(Prisma.sql`
      SELECT "creatorProfileId", platform::text AS platform, "snapshotAt",
             "followerCount", "extendedMetrics"->>'SOURCE' AS source
      FROM "MetricSnapshot"
      WHERE "snapshotAt" >= ${start} AND "snapshotAt" < ${end}
        AND "followerCount" IS NOT NULL`),
    );
    for (const row of rows) {
      add(
        `${row.creatorProfileId}:${row.platform}`,
        row.snapshotAt.getTime(),
        Number(row.followerCount),
        isWeakFollowerSource(row.platform, row.source)
          ? KIND_CODE.weak
          : KIND_CODE.snapshot,
      );
    }
    stored += rows.length;

    // The daily file, one UTC day (named: the index is platform, date, channel).
    const day = new Date(Math.floor(start.getTime() / DAY_MS) * DAY_MS);
    const fileRows = await withRetry(() =>
      prisma.$queryRaw<
        { platform: string; platformUserId: string; followers: bigint }[]
      >(Prisma.sql`
      SELECT platform, "platformUserId", followers
      FROM "ShChannelDaily"
      WHERE platform IN ('twitch', 'yt') AND date = ${day}::date
        AND followers IS NOT NULL AND followers > 0`),
    );
    for (const row of fileRows) {
      const key = fileKey.get(`${row.platform}:${row.platformUserId}`);
      if (!key) continue;
      // The day's reading, placed at its end.
      add(
        key,
        day.getTime() + DAY_MS - 1,
        Number(row.followers),
        KIND_CODE.file,
      );
      fileReadings += 1;
    }
  }
  log("readings loaded", {
    accounts,
    storedPoints: stored,
    fileReadings,
    series: raw.size,
  });

  const series = new Map<string, SnapshotPoint[]>();
  for (const [key, flat] of raw) {
    const readings: GrowthReading[] = [];
    for (let i = 0; i < flat.length; i += 3) {
      readings.push({
        at: flat[i]!,
        count: flat[i + 1]!,
        kind: KIND_OF[flat[i + 2]!]!,
      });
    }
    const platform = key.slice(key.indexOf(":") + 1);
    const points = growthPointsFromReadings(platform, readings);
    if (points.length > 0) series.set(key, points);
  }
  return series;
}

function known(rollup: GrowthRollupData): boolean {
  return (
    rollup.delta1d !== null ||
    rollup.delta7d !== null ||
    rollup.delta30d !== null
  );
}

function sameFigures(rollup: GrowthRollupData, row: ExistingRow): boolean {
  return (
    rollup.followerCount === row.followerCount &&
    rollup.delta1d === row.delta1d &&
    rollup.delta7d === row.delta7d &&
    rollup.delta30d === row.delta30d
  );
}

async function loadExisting(): Promise<Map<string, ExistingRow>> {
  const rows = await withRetry(() =>
    prisma.$queryRaw<ExistingRow[]>(Prisma.sql`
    SELECT "creatorProfileId", platform::text AS platform, "followerCount",
           "delta1d", "delta7d", "delta30d"
    FROM "CreatorGrowthRollup"`),
  );
  return new Map(
    rows.map((row) => [`${row.creatorProfileId}:${row.platform}`, row]),
  );
}

type Write = { creatorProfileId: string; platform: string } & GrowthRollupData;

async function writeBatch(batch: Write[]): Promise<void> {
  const values = Prisma.join(
    batch.map(
      (w) => Prisma.sql`(
        gen_random_uuid(), ${w.creatorProfileId}::uuid,
        ${w.platform}::"Platform", ${w.followerCount},
        ${w.delta1d}::bigint, ${w.delta7d}::bigint, ${w.delta30d}::bigint,
        ${w.pct1d}::float8, ${w.pct7d}::float8, ${w.pct30d}::float8,
        ${w.trendDirection}, ${w.acceleration}, NOW(), NOW())`,
    ),
  );
  // A profile deleted since the readings were loaded is skipped by the join.
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO "CreatorGrowthRollup" (
      id, "creatorProfileId", platform, "followerCount",
      "delta1d", "delta7d", "delta30d", "pct1d", "pct7d", "pct30d",
      "trendDirection", acceleration, "computedAt", "updatedAt")
    SELECT v.* FROM (VALUES ${values}) AS v(
      id, "creatorProfileId", platform, "followerCount",
      "delta1d", "delta7d", "delta30d", "pct1d", "pct7d", "pct30d",
      "trendDirection", acceleration, "computedAt", "updatedAt")
    JOIN "CreatorProfile" cp ON cp.id = v."creatorProfileId"
    ON CONFLICT ("creatorProfileId", platform) DO UPDATE SET
      "followerCount" = EXCLUDED."followerCount",
      "delta1d" = EXCLUDED."delta1d",
      "delta7d" = EXCLUDED."delta7d",
      "delta30d" = EXCLUDED."delta30d",
      "pct1d" = EXCLUDED."pct1d",
      "pct7d" = EXCLUDED."pct7d",
      "pct30d" = EXCLUDED."pct30d",
      "trendDirection" = EXCLUDED."trendDirection",
      acceleration = EXCLUDED.acceleration,
      "computedAt" = EXCLUDED."computedAt",
      "updatedAt" = EXCLUDED."updatedAt"`);
}

async function main() {
  const now = new Date();
  log("start", {
    mode: WRITE ? "write" : "dry-run",
    lookbackDays: LOOKBACK_DAYS,
  });

  const series = await loadSeries(now);
  const existing = await loadExisting();

  const writes: Write[] = [];
  const with7dByPlatform: Record<string, number> = {};
  const counts = {
    with7d: 0,
    over50pct: 0,
    flat: 0,
    unknown: 0,
    unchanged: 0,
    created: 0,
    updated: 0,
  };
  for (const [key, points] of series) {
    const rollup = computeGrowthFromSnapshots(points, now);
    if (!rollup) continue;
    if (rollup.delta7d !== null) {
      counts.with7d += 1;
      const platform = key.slice(key.indexOf(":") + 1);
      with7dByPlatform[platform] = (with7dByPlatform[platform] ?? 0) + 1;
      // Reported, not dropped: the lists hide implausible jumps themselves
      // (MAX_PLAUSIBLE_PCT_7D), and a real jump must stay visible to an admin.
      if (Math.abs(rollup.pct7d ?? 0) > 50) counts.over50pct += 1;
      if (rollup.delta7d === 0n) counts.flat += 1;
    }
    const row = existing.get(key);
    if (!row && !known(rollup)) {
      counts.unknown += 1;
      continue;
    }
    if (row && sameFigures(rollup, row)) {
      counts.unchanged += 1;
      continue;
    }
    if (row) counts.updated += 1;
    else counts.created += 1;
    const split = key.indexOf(":");
    writes.push({
      creatorProfileId: key.slice(0, split),
      platform: key.slice(split + 1),
      ...rollup,
    });
  }
  log("computed", {
    existingRows: existing.size,
    ...counts,
    with7dByPlatform,
  });

  if (!WRITE) {
    log("dry run: nothing written (pass --write)");
    return;
  }
  for (let i = 0; i < writes.length; i += WRITE_BATCH) {
    await withRetry(() => writeBatch(writes.slice(i, i + WRITE_BATCH)));
    if ((i / WRITE_BATCH) % 50 === 0) {
      log("writing", {
        done: Math.min(i + WRITE_BATCH, writes.length),
        of: writes.length,
      });
    }
  }
  log("done", { written: writes.length });
}

main()
  .catch((err) => {
    log("failed", { error: err instanceof Error ? err.message : String(err) });
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
