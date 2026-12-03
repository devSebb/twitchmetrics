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
 * HOW. One read of the last LOOKBACK_DAYS of readings, a day at a time (the
 * table is indexed by time; about 2 million readings in the window), folded
 * in memory to one series per account, then batched upserts. A row is only
 * written when it would change. Rows whose figures are all unknown are not
 * created, only updated where a row already exists.
 *
 * Usage:
 *   tsx workers/growth-rollup.ts              # dry run: computes, prints counts
 *   tsx workers/growth-rollup.ts --write      # writes CreatorGrowthRollup
 */

import { Prisma, PrismaClient } from "@prisma/client";
import {
  computeGrowthFromSnapshots,
  type GrowthRollupData,
  type SnapshotPoint,
} from "../apps/web/src/server/services/creator-growth";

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

type ReadingRow = {
  creatorProfileId: string;
  platform: string;
  snapshotAt: Date;
  followerCount: bigint;
};

type ExistingRow = {
  creatorProfileId: string;
  platform: string;
  followerCount: bigint;
  delta1d: bigint | null;
  delta7d: bigint | null;
  delta30d: bigint | null;
};

/** Every account's readings in the look-back, newest first. */
async function loadSeries(now: Date): Promise<Map<string, SnapshotPoint[]>> {
  const series = new Map<string, SnapshotPoint[]>();
  let readings = 0;
  for (let back = 0; back < LOOKBACK_DAYS; back += 1) {
    // Newest day first, so each series is filled newest first.
    const end = new Date(now.getTime() - back * DAY_MS);
    const start = new Date(end.getTime() - DAY_MS);
    const rows = await prisma.$queryRaw<ReadingRow[]>(Prisma.sql`
      SELECT "creatorProfileId", platform::text AS platform, "snapshotAt",
             "followerCount"
      FROM "MetricSnapshot"
      WHERE "snapshotAt" >= ${start} AND "snapshotAt" < ${end}
        AND "followerCount" IS NOT NULL
      ORDER BY "snapshotAt" DESC`);
    for (const row of rows) {
      const key = `${row.creatorProfileId}:${row.platform}`;
      const points = series.get(key);
      const point = {
        snapshotAt: row.snapshotAt,
        followerCount: row.followerCount,
      };
      if (points) points.push(point);
      else series.set(key, [point]);
    }
    readings += rows.length;
  }
  log("readings loaded", { readings, accounts: series.size });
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
  const rows = await prisma.$queryRaw<ExistingRow[]>(Prisma.sql`
    SELECT "creatorProfileId", platform::text AS platform, "followerCount",
           "delta1d", "delta7d", "delta30d"
    FROM "CreatorGrowthRollup"`);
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
    await writeBatch(writes.slice(i, i + WRITE_BATCH));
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
