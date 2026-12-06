/**
 * YouTube subscriber sweep: fresh counts for every listed YouTube channel,
 * straight from the YouTube Data API.
 *
 * WHY. Most YouTube subscriber counts come from Stream Hatchet's social
 * export, which rarely re-checks a channel, and the weekly refresh stamps
 * `lastSyncedAt` on every account it matches even when SH's number has not
 * moved in months. So a profile said "Updated 2d ago" over a count from
 * August: Maher Roblox showed 656K where YouTube (and Stream Hatchet BI) had
 * 954K (QA 2026-11-24). Only the ~3,400 tier-polled channels were fresh.
 *
 * WHAT. channels.list takes 50 ids per call for 1 quota unit. Two passes, in
 * this order, so the second can never take quota or time from the first:
 *   1. tracked: listed creators' own YouTube channels (discoverySource NULL),
 *      ~300K channels, ~6,000 of the 10,000 daily units, 20 to 60 minutes.
 *   2. linked: YouTube channels attached to listed creators (and to the
 *      duplicates merged into them) as link-only accounts (discoverySource
 *      'sh-social'). Until 2026-12-06 only Stream Hatchet's weekly social
 *      export gave them a count, months old next to BI: one-n-only-tv 156,000
 *      against BI 392,000, tempodotco 408,000 against 2,040,000 (BI comparison
 *      2026-12-06). 203,798 channels; 2,000 units (100,000 channels) a day by
 *      default, so each is read every second day.
 * Per account (both passes):
 *   - count changed   -> followerCount, lastSyncedAt = now, one MetricSnapshot
 *                        (SOURCE youtube_api_subscriber_sweep), creator totals
 *   - count unchanged -> lastSyncedAt = now (it WAS checked today)
 *   - count hidden    -> nothing
 *   - not returned    -> notFoundCount + 1 (dropped from the sweep at 3, the
 *                        tier jobs' rule)
 *   - stored handle is the channel id and YouTube has an @handle -> store it
 *     (9,408 listed creators' linked channels had none, 2026-12-06)
 *
 * Linked channels get the same history points as tracked ones: the Follower
 * Growth chart, the New Followers tile and the card's 7-day change already
 * read every channel of a creator, linked ones included (follower-history.ts
 * loadChannels, growth-rollup.ts), and they read the account's current count
 * too, so the corrected count reaches them with or without a point. The point
 * makes each later change a dated reading, like the daily file's.
 *
 * Order. Tracked: least-recently-checked first. Linked: by the day of the
 * last check, oldest first, then the creator's total followers, largest
 * first, so the first run reaches the biggest creators first and later runs
 * rotate. Both skip accounts checked in the last --min-age-hours, so a
 * stopped run resumes by itself and the tier-polled channels are never asked
 * twice. Stream Hatchet's weekly refreshes only write over a count that is
 * older than their export (refresh-followers, and social-links for linked
 * channels since 2026-12-06), so they cannot overwrite a swept one.
 *
 * This is the YouTube half of PLAN-infra step 6 on the columns that exist
 * today. The "verified at / tracked since" columns of step 5 are not needed
 * for a correct count; New Followers still needs them.
 *
 * Dry run by default: counts the accounts due. With --sample N it also asks
 * YouTube about the first N of each pass and prints what would change,
 * writing nothing.
 *
 * Needs the app's path aliases (it uses the app's YouTube adapter):
 *   npx tsx --env-file=apps/web/.env.local --tsconfig apps/web/tsconfig.json \
 *     workers/youtube-subscriber-sweep.ts --sample 500
 *   npx tsx --env-file=apps/web/.env.local --tsconfig apps/web/tsconfig.json \
 *     workers/youtube-subscriber-sweep.ts --write
 *
 * Flags:
 *   --write                       apply (default: dry run)
 *   --sample N                    dry run only: check N accounts per pass
 *   --budget N                    tracked: most accounts to check (default 300000)
 *   --max-units N                 tracked: stop after N quota units (default 6000)
 *   --linked-max-units N          linked: stop after N quota units (default 2000;
 *                                 0 skips the pass)
 *   --linked-only                 skip the tracked pass (catch-up runs)
 *   --min-age-hours H             skip accounts checked in the last H hours (default 20)
 *   --time-budget-min M           tracked: no new batch after M minutes (default 50)
 *   --linked-time-budget-min M    linked: no new batch after M minutes from the
 *                                 start of the run (default 50)
 */

import { Prisma, PrismaClient } from "@prisma/client";
import { recomputeCreatorAggregatesMany } from "@twitchmetrics/core/creator-aggregates";
import {
  YOUTUBE_CHANNEL_ID,
  planHandleUpdates,
  planSweepBatch,
  type SweepAccount,
  type SweepObservation,
} from "@twitchmetrics/core/subscriber-sweep";
import {
  YOUTUBE_CHANNELS_PER_CALL,
  fetchChannelsByIds,
} from "../apps/web/src/server/adapters/youtube";
import { AdapterError } from "../apps/web/src/server/adapters/types";

const prisma = new PrismaClient();
const args = process.argv.slice(2);

const SNAPSHOT_SOURCE = "youtube_api_subscriber_sweep";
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
const BUDGET = argNumber("--budget", 300_000);
const MAX_UNITS = argNumber("--max-units", 6_000);
const LINKED_MAX_UNITS = argNumber("--linked-max-units", 2_000);
const LINKED_ONLY = args.includes("--linked-only");
const MIN_AGE_HOURS = argNumber("--min-age-hours", 20);
const TIME_BUDGET_MIN = argNumber("--time-budget-min", 50);
// Ten minutes under the workflow's 60 by default: what a slow day leaves of
// the 75-minute job after the tracked pass (61.7 minutes on 2026-12-03) goes
// to the totals recompute and the growth rollup, not to linked channels.
const LINKED_TIME_BUDGET_MIN = argNumber("--linked-time-budget-min", 50);

type Pass = "tracked" | "linked";

type PassLimits = {
  /** Most accounts to load. */
  accounts: number;
  units: number;
  /** No new batch after this many minutes from the start of the run. */
  minutes: number;
};

const LIMITS: Record<Pass, PassLimits> = {
  tracked: { accounts: BUDGET, units: MAX_UNITS, minutes: TIME_BUDGET_MIN },
  linked: {
    accounts: LINKED_MAX_UNITS * YOUTUBE_CHANNELS_PER_CALL,
    units: LINKED_MAX_UNITS,
    minutes: LINKED_TIME_BUDGET_MIN,
  },
};

function log(message: string, data?: Record<string, unknown>) {
  const extra = data ? ` ${JSON.stringify(data)}` : "";
  console.log(`[${new Date().toISOString()}] [yt-sweep] ${message}${extra}`);
}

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
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
}

/**
 * The accounts a pass reads, without ORDER/LIMIT. Tracked: listed creators'
 * own channels. Linked: link-only channels of listed creators and of the
 * duplicates merged into one (their channels are in the creator's charts).
 */
function dueFrom(pass: Pass, cutoff: Date): Prisma.Sql {
  if (pass === "tracked") {
    return Prisma.sql`
      FROM "PlatformAccount" a
      JOIN "CreatorProfile" p ON p.id = a."creatorProfileId"
      WHERE a.platform = 'youtube'
        AND a."discoverySource" IS NULL
        AND a."notFoundCount" < ${NOT_FOUND_SKIP_THRESHOLD}
        AND p.listed
        AND p."mergedIntoId" IS NULL
        AND (a."lastSyncedAt" IS NULL OR a."lastSyncedAt" < ${cutoff})`;
  }
  return Prisma.sql`
    FROM "PlatformAccount" a
    JOIN "CreatorProfile" p ON p.id = a."creatorProfileId"
    LEFT JOIN "CreatorProfile" c ON c.id = p."mergedIntoId"
    WHERE a.platform = 'youtube'
      AND a."discoverySource" IS NOT NULL
      AND a."notFoundCount" < ${NOT_FOUND_SKIP_THRESHOLD}
      AND ((p.listed AND p."mergedIntoId" IS NULL)
           OR (c.listed AND c."mergedIntoId" IS NULL))
      AND (a."lastSyncedAt" IS NULL OR a."lastSyncedAt" < ${cutoff})`;
}

function dueOrder(pass: Pass): Prisma.Sql {
  return pass === "tracked"
    ? Prisma.sql`ORDER BY a."lastSyncedAt" ASC NULLS FIRST, a.id`
    : Prisma.sql`ORDER BY a."lastSyncedAt"::date ASC NULLS FIRST,
                          COALESCE(c."totalFollowers", p."totalFollowers") DESC NULLS LAST,
                          a.id`;
}

function dueCutoff(): Date {
  return new Date(Date.now() - MIN_AGE_HOURS * 3_600_000);
}

async function loadDueAccounts(
  pass: Pass,
  limit: number,
): Promise<SweepAccount[]> {
  return withRetry(() =>
    prisma.$queryRaw<SweepAccount[]>(Prisma.sql`
      SELECT a.id, a."creatorProfileId", a."platformUserId",
             a."platformUsername", a."followerCount"
      ${dueFrom(pass, dueCutoff())}
      ${dueOrder(pass)}
      LIMIT ${limit}
    `),
  );
}

async function countDue(pass: Pass): Promise<number> {
  const [{ due }] = await withRetry(() =>
    prisma.$queryRaw<[{ due: bigint }]>(Prisma.sql`
      SELECT count(*) AS due ${dueFrom(pass, dueCutoff())}
    `),
  );
  return Number(due);
}

async function applyBatch(
  plan: ReturnType<typeof planSweepBatch>,
  handles: ReturnType<typeof planHandleUpdates>,
  checkedAt: Date,
): Promise<void> {
  if (plan.changed.length > 0) {
    const tuples = Prisma.join(
      plan.changed.map(
        ({ account, count }) =>
          Prisma.sql`(${account.id}::uuid, ${count}::bigint)`,
      ),
    );
    await withRetry(() =>
      prisma.$executeRaw(Prisma.sql`
        UPDATE "PlatformAccount" AS a
        SET "followerCount" = v.count,
            "lastSyncedAt" = ${checkedAt},
            "notFoundCount" = 0,
            "lastNotFoundAt" = NULL,
            "updatedAt" = now()
        FROM (VALUES ${tuples}) AS v(id, count)
        WHERE a.id = v.id
      `),
    );
    // One reading per change. A re-run the same day finds the stored count
    // already equal, so it cannot write a second one.
    await withRetry(() =>
      prisma.metricSnapshot.createMany({
        data: plan.changed.map(({ account, count }) => ({
          creatorProfileId: account.creatorProfileId,
          platform: "youtube" as const,
          snapshotAt: checkedAt,
          followerCount: count,
          subscriberCount: count,
          extendedMetrics: { SOURCE: SNAPSHOT_SOURCE },
        })),
      }),
    );
  }

  if (plan.unchanged.length > 0) {
    await withRetry(() =>
      prisma.platformAccount.updateMany({
        where: { id: { in: plan.unchanged.map((a) => a.id) } },
        data: {
          lastSyncedAt: checkedAt,
          notFoundCount: 0,
          lastNotFoundAt: null,
        },
      }),
    );
  }

  if (plan.notFound.length > 0) {
    await withRetry(() =>
      prisma.platformAccount.updateMany({
        where: { id: { in: plan.notFound.map((a) => a.id) } },
        data: { notFoundCount: { increment: 1 }, lastNotFoundAt: checkedAt },
      }),
    );
  }

  if (handles.length > 0) {
    const tuples = Prisma.join(
      handles.map(
        ({ account, handle }) =>
          Prisma.sql`(${account.id}::uuid, ${handle}::text)`,
      ),
    );
    // Only over a stored channel id, re-checked here in case another job
    // wrote a handle since the batch was loaded.
    await withRetry(() =>
      prisma.$executeRaw(Prisma.sql`
        UPDATE "PlatformAccount" AS a
        SET "platformUsername" = v.handle,
            "updatedAt" = now()
        FROM (VALUES ${tuples}) AS v(id, handle)
        WHERE a.id = v.id
          AND a."platformUsername" ~ '^UC[A-Za-z0-9_-]{22}$'
      `),
    );
  }
}

type PassResult = {
  stoppedBy: string | null;
  totals: Record<string, number>;
};

async function sweepPass(
  pass: Pass,
  accounts: SweepAccount[],
  limits: PassLimits,
  startedAt: number,
): Promise<PassResult> {
  const totals = {
    checked: 0,
    changed: 0,
    unchanged: 0,
    hidden: 0,
    notFound: 0,
    handles: 0,
    invalidId: 0,
    units: 0,
  };
  const examples: Record<string, unknown>[] = [];
  const handleExamples: Record<string, unknown>[] = [];
  const notFoundExamples: string[] = [];
  const changedProfileIds = new Set<string>();
  let stoppedBy: string | null = null;

  const valid = accounts.filter((a) => {
    if (YOUTUBE_CHANNEL_ID.test(a.platformUserId)) return true;
    totals.invalidId++;
    return false;
  });

  for (let i = 0; i < valid.length; i += YOUTUBE_CHANNELS_PER_CALL) {
    if (totals.units >= limits.units) {
      stoppedBy = "max-units";
      break;
    }
    if (Date.now() - startedAt > limits.minutes * 60_000) {
      stoppedBy = "time-budget";
      break;
    }
    const batch = valid.slice(i, i + YOUTUBE_CHANNELS_PER_CALL);

    let stats: Awaited<ReturnType<typeof fetchChannelsByIds>> | null = null;
    // A YouTube 500 is retried; one that persists stops the sweep cleanly so
    // the totals of the creators already updated are still recomputed below
    // (2026-12-05: one 500 at channel 90,000 of 292,096 threw, left 21,025
    // header totals out of date and failed the parity check).
    for (let attempt = 1; stats === null; attempt++) {
      try {
        stats = await fetchChannelsByIds(batch.map((a) => a.platformUserId));
      } catch (error) {
        // Out of quota: stop cleanly, tomorrow's run carries on from here.
        if (error instanceof AdapterError && error.code === "rate_limited") {
          stoppedBy = "quota-exceeded";
          break;
        }
        const retryable = error instanceof AdapterError && error.retryable;
        if (retryable && attempt < 4) {
          log("YouTube error, retrying", {
            pass,
            attempt,
            error: (error as Error).message,
          });
          await new Promise((resolve) => setTimeout(resolve, attempt * 15_000));
          continue;
        }
        stoppedBy = "youtube-error";
        log("YouTube error, stopping", {
          pass,
          error: (error as Error).message,
        });
        break;
      }
    }
    if (stats === null) break;
    totals.units++;

    const observed = new Map<string, SweepObservation>();
    for (const [id, channel] of stats) {
      observed.set(id, {
        subscriberCount: channel.subscriberCount,
        hidden: channel.hiddenSubscriberCount,
        handle: channel.customUrl,
      });
    }
    const plan = planSweepBatch(batch, observed);
    const handles = planHandleUpdates(batch, observed);

    totals.checked += batch.length;
    totals.changed += plan.changed.length;
    totals.unchanged += plan.unchanged.length;
    totals.hidden += plan.hidden.length;
    totals.notFound += plan.notFound.length;
    totals.handles += handles.length;
    for (const account of plan.notFound) {
      if (notFoundExamples.length < 10) {
        notFoundExamples.push(account.platformUserId);
      }
    }
    for (const { account, count } of plan.changed) {
      changedProfileIds.add(account.creatorProfileId);
      if (examples.length < 15) {
        examples.push({
          channel: account.platformUserId,
          stored: account.followerCount?.toString() ?? null,
          youtube: count.toString(),
        });
      }
    }
    for (const { account, handle } of handles) {
      if (handleExamples.length < 10) {
        handleExamples.push({ channel: account.platformUserId, handle });
      }
    }

    if (WRITE) await applyBatch(plan, handles, new Date());

    if ((i / YOUTUBE_CHANNELS_PER_CALL) % 200 === 199) {
      log("Progress", { pass, ...totals, of: valid.length });
    }
  }

  // Per pass, so the tracked pass's totals are saved before the linked one
  // starts (a crash there cannot leave them out of date).
  let profilesRecomputed = 0;
  if (WRITE && changedProfileIds.size > 0) {
    profilesRecomputed = await withRetry(() =>
      recomputeCreatorAggregatesMany([...changedProfileIds]),
    );
  }

  log(WRITE ? "Pass finished" : "Sample finished (nothing written)", {
    pass,
    ...totals,
    loaded: accounts.length,
    profilesRecomputed,
    stoppedBy,
    minutes: Math.round((Date.now() - startedAt) / 6000) / 10,
    examples,
    handleExamples,
    notFoundExamples,
  });
  return { stoppedBy, totals };
}

async function main() {
  const startedAt = Date.now();
  const passes: Pass[] = [
    ...(LINKED_ONLY ? [] : (["tracked"] as const)),
    ...(LINKED_MAX_UNITS > 0 ? (["linked"] as const) : []),
  ];

  if (!WRITE) {
    for (const pass of passes) {
      const due = await countDue(pass);
      log("Dry run", {
        pass,
        accountsDue: due,
        quotaUnitsNeeded: Math.ceil(due / YOUTUBE_CHANNELS_PER_CALL),
        quotaUnitsCap: LIMITS[pass].units,
        sampling: SAMPLE,
      });
    }
    if (SAMPLE === 0) return;
  }

  const results: Partial<Record<Pass, PassResult>> = {};
  for (const pass of passes) {
    const limits = LIMITS[pass];
    if (Date.now() - startedAt > limits.minutes * 60_000) {
      results[pass] = { stoppedBy: "time-budget", totals: {} };
      log("Pass skipped: time budget used up", { pass });
      continue;
    }
    const accounts = await loadDueAccounts(
      pass,
      WRITE ? limits.accounts : SAMPLE,
    );
    const result = await sweepPass(pass, accounts, limits, startedAt);
    results[pass] = result;
    // Out of quota, or YouTube failing: the next pass would fail the same way.
    if (
      result.stoppedBy === "quota-exceeded" ||
      result.stoppedBy === "youtube-error"
    ) {
      break;
    }
  }

  log(WRITE ? "Sweep finished" : "Samples finished (nothing written)", {
    passes: Object.fromEntries(
      Object.entries(results).map(([pass, r]) => [
        pass,
        { ...r.totals, stoppedBy: r.stoppedBy },
      ]),
    ),
    minutes: Math.round((Date.now() - startedAt) / 6000) / 10,
  });
  // Show the run as failed (after the recompute above), so it is noticed.
  if (Object.values(results).some((r) => r.stoppedBy === "youtube-error")) {
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
