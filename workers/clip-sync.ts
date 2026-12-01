/**
 * Creator clip sync: Twitch clips for the creators that matter, on their own
 * schedule.
 *
 * WHY. Clips used to be fetched inside the tier snapshots, so only the
 * profiles the tiers poll had any: 29,684 listed Twitch creators with 10k+
 * followers had none (2026-12-01), and every other profile asked Twitch on
 * each page view without saving the answer. Only the all-time top 12 were
 * kept, so there was no "newest" list either.
 *
 * WHAT. Per creator: the 48 most-viewed clips of all time and, while the
 * creator is streaming, the 48 most-viewed of the last 30 days (one Helix
 * call each; Helix has no order but views). The rules are in
 * packages/core/src/clip-sync.ts, the writes in
 * apps/web/src/server/services/clip-sync.ts. Each creator's CreatorClipSync
 * row says when it is next due:
 *   - claimed or tier 1, streamed in 30 days  -> daily
 *   - other creators who streamed in 30 days  -> weekly
 *   - idle                                    -> every 30 days
 *
 * WHO. Listed creators with a tracked Twitch account that already have a
 * sync row, are claimed, or have --min-followers Twitch followers. Never
 * synced first (most followed first), then the longest overdue. A run that
 * stops early (time budget, rate limit) is not a failure: what it did not
 * reach is first in line next time.
 *
 * Twitch pacing: the lowest priority ("sweep"), so page requests, game
 * snapshots and the tier jobs always go first.
 *
 * Dry run by default: counts who is due. With --sample N it also asks Twitch
 * about the first N and prints what would be stored, writing nothing.
 *
 * Needs the app's path aliases (it uses the app's Twitch adapter):
 *   npx tsx --env-file=apps/web/.env.local --tsconfig apps/web/tsconfig.json \
 *     workers/clip-sync.ts --sample 20
 *   npx tsx --env-file=apps/web/.env.local --tsconfig apps/web/tsconfig.json \
 *     workers/clip-sync.ts --write --budget 500
 *
 * Flags:
 *   --write               apply (default: dry run)
 *   --sample N            dry run only: fetch N creators' clips from Twitch
 *   --budget N            most creators to sync (default 100000)
 *   --min-followers N     Twitch followers that qualify a creator with no
 *                         sync row yet (default 10000; 0 = every creator)
 *   --concurrency N       creators synced at once (default 4)
 *   --time-budget-min M   stop starting creators after M minutes (default 150)
 */

import { Prisma, prisma } from "@twitchmetrics/database";
import { summarizeClips } from "@twitchmetrics/core/clip-sync";
import {
  fetchClipsToKeep,
  syncCreatorClips,
  type ClipSyncTarget,
} from "../apps/web/src/server/services/clip-sync";
import { AdapterError } from "../apps/web/src/server/adapters/types";
import {
  getTwitchRateStats,
  withTwitchPriority,
} from "../apps/web/src/server/adapters/twitch-rate";

const args = process.argv.slice(2);

/** Same threshold as the tier jobs (NOT_FOUND_SKIP_THRESHOLD). */
const NOT_FOUND_SKIP_THRESHOLD = 3;

function argNumber(name: string, fallback: number): number {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = Number.parseInt(args[index + 1] ?? "", 10);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} needs a non-negative integer.`);
  }
  return value;
}

const WRITE = args.includes("--write");
const SAMPLE = argNumber("--sample", 0);
const BUDGET = argNumber("--budget", 100_000);
const MIN_FOLLOWERS = argNumber("--min-followers", 10_000);
const CONCURRENCY = Math.max(1, argNumber("--concurrency", 4));
const TIME_BUDGET_MIN = argNumber("--time-budget-min", 150);

function log(message: string, data?: Record<string, unknown>) {
  const extra = data ? ` ${JSON.stringify(data)}` : "";
  console.log(`[${new Date().toISOString()}] [clip-sync] ${message}${extra}`);
}

/** Who the sync covers and who is due now. `a` = account, `p` = profile,
 * `s` = sync row. */
const DUE_FROM = Prisma.sql`
  FROM "PlatformAccount" a
  JOIN "CreatorProfile" p ON p.id = a."creatorProfileId"
  LEFT JOIN "CreatorClipSync" s ON s."creatorProfileId" = p.id
  WHERE a.platform = 'twitch'
    AND a."discoverySource" IS NULL
    AND a."notFoundCount" < ${NOT_FOUND_SKIP_THRESHOLD}
    AND p.listed
    AND p."mergedIntoId" IS NULL
    AND (
      s."creatorProfileId" IS NOT NULL
      OR p.state IN ('claimed', 'premium')
      OR a."followerCount" >= ${MIN_FOLLOWERS}
    )
    AND (s."nextSyncAt" IS NULL OR s."nextSyncAt" <= now())
`;

type DueRow = ClipSyncTarget & { slug: string };

async function loadDue(limit: number): Promise<DueRow[]> {
  return prisma.$queryRaw<DueRow[]>(Prisma.sql`
    SELECT p.id AS "creatorProfileId",
           p.slug,
           a."platformUserId",
           p."lastStreamAt",
           (p.state IN ('claimed', 'premium') OR p."snapshotTier" = 'tier1') AS daily
    ${DUE_FROM}
    ORDER BY s."nextSyncAt" ASC NULLS FIRST,
             a."followerCount" DESC NULLS LAST,
             p.id
    LIMIT ${limit}
  `);
}

async function countDue(): Promise<Record<string, number>> {
  const [row] = await prisma.$queryRaw<
    [{ due: bigint; never: bigint; streaming: bigint }]
  >(Prisma.sql`
    SELECT count(*) AS due,
           count(*) FILTER (WHERE s."creatorProfileId" IS NULL) AS never,
           count(*) FILTER (
             WHERE p."lastStreamAt" > now() - interval '30 days'
           ) AS streaming
    ${DUE_FROM}
  `);
  const due = Number(row.due);
  const streaming = Number(row.streaming);
  return {
    due,
    neverSynced: Number(row.never),
    streaming,
    // Two calls while streaming (all time + last 30 days), one otherwise.
    helixCallsNeeded: due + streaming,
  };
}

async function main() {
  const startedAt = Date.now();

  if (!WRITE) {
    log("Dry run", { ...(await countDue()), minFollowers: MIN_FOLLOWERS });
    if (SAMPLE === 0) return;
  }

  const due = await loadDue(WRITE ? BUDGET : SAMPLE);
  const totals = {
    creators: 0,
    calls: 0,
    kept: 0,
    written: 0,
    deleted: 0,
    withClipsPage: 0,
    withoutClips: 0,
    failed: 0,
  };
  const errors: Record<string, unknown>[] = [];
  const samples: Record<string, unknown>[] = [];
  let stoppedBy: string | null = null;
  let next = 0;

  async function runOne(target: DueRow) {
    if (!WRITE) {
      const { clips, calls } = await fetchClipsToKeep(target, new Date());
      const summary = summarizeClips(clips);
      totals.calls += calls;
      totals.kept += clips.length;
      if (summary.hasClipsPage) totals.withClipsPage++;
      if (clips.length === 0) totals.withoutClips++;
      samples.push({
        slug: target.slug,
        calls,
        clips: summary.clipCount,
        topViews: summary.topViewCount,
        newest: summary.newestClipAt?.toISOString().slice(0, 10) ?? null,
        clipsPage: summary.hasClipsPage,
      });
      return;
    }
    const result = await syncCreatorClips(target);
    totals.calls += result.calls;
    totals.kept += result.kept;
    totals.written += result.written;
    totals.deleted += result.deleted;
    if (result.hasClipsPage) totals.withClipsPage++;
    if (result.error) {
      totals.failed++;
      if (errors.length < 10) {
        errors.push({ slug: target.slug, error: result.error });
      }
    } else if (result.kept === 0) {
      totals.withoutClips++;
    }
  }

  async function worker() {
    while (stoppedBy === null) {
      if (Date.now() - startedAt > TIME_BUDGET_MIN * 60_000) {
        stoppedBy = "time-budget";
        return;
      }
      const target = due[next++];
      if (!target) return;
      try {
        await runOne(target);
        totals.creators++;
      } catch (error) {
        // Still rate limited after waiting for the bucket: stop cleanly, the
        // creators not reached stay due.
        if (error instanceof AdapterError && error.code === "rate_limited") {
          stoppedBy = "rate-limited";
          return;
        }
        // A sample has no sync row to record a failure on.
        if (WRITE) throw error;
        totals.failed++;
        if (errors.length < 10) {
          errors.push({ slug: target.slug, error: (error as Error).message });
        }
      }
      if (WRITE && totals.creators % 1000 === 0) {
        log("Progress", { ...totals, of: due.length });
      }
    }
  }

  await withTwitchPriority("sweep", () =>
    Promise.all(Array.from({ length: CONCURRENCY }, () => worker())),
  );

  log(WRITE ? "Sync finished" : "Sample finished (nothing written)", {
    ...totals,
    due: due.length,
    stoppedBy,
    minutes: Math.round((Date.now() - startedAt) / 6000) / 10,
    twitch: getTwitchRateStats(),
    ...(WRITE ? {} : { samples }),
    errors,
  });
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
