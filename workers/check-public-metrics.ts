/**
 * Nightly smoke check of the public pages' figures against each other.
 *
 * WHY. workers/check-site-parity.ts counts where the site disagrees with
 * Stream Hatchet's data. It does not see two figures of the site disagreeing
 * with each other, and those were reported one page at a time: the game
 * header's 24-hour peak against its own chart (CS2, 2026-12-14: 617,052 and
 * 1,626,317), an average above its peak (Dream Corps, 2026-12-14: 2 and 1),
 * a day with more hours than the week holding it (Fortnite, TypicalGamer).
 *
 * WHAT. For a fixed sample (three games, five handles) it calls the service
 * functions the pages call and compares their answers (the comparisons are
 * in services/public-metric-parity.ts). A check is `ok`, `fail` (the run
 * goes red), `warn` (reported only) or `skipped` (nothing comparable, with
 * the reason). One that throws is `error` and the ones after it are not
 * run: Postgres refuses the rest of a transaction after a failed query.
 *
 * Read-only. Every read runs in one transaction that starts with SET
 * TRANSACTION READ ONLY and a 30 s statement timeout, on one snapshot
 * (repeatable read), so an import landing mid-run cannot make two reads of
 * one figure differ. Nothing is written, no IngestionRun either. Exits 1 on
 * a `fail` or an error. The report goes to stdout and the GitHub job summary.
 *
 * Usage, with DATABASE_URL already in the environment (no --env-file):
 *   pnpm exec tsx --tsconfig apps/web/tsconfig.json workers/check-public-metrics.ts
 */
import { appendFileSync } from "node:fs";
import type { PrismaClient } from "@prisma/client";
import { platformFollowerCount } from "../apps/web/src/lib/platform-follower-count";
import * as parity from "../apps/web/src/server/services/public-metric-parity";

type Verdict = parity.Verdict;
const { skipped } = parity;

/** One active game, one very active, one sparse. */
const GAMES = ["counter-strike-2", "fortnite", "dream-corps"];
/**
 * `top1`: the search for the handle leads to its creator. `merged`: the
 * same for a creator with merged duplicate profiles, and none of them is in
 * the results. zackrawrr resolves to asmongold, whose followers are checked
 * there.
 */
const CREATORS = [
  { handle: "rubius", search: "top1", followers: true },
  { handle: "zackrawrr", search: "top1", followers: false },
  { handle: "asmongold", search: "merged", followers: true },
  { handle: "ishowspeed", search: "merged", followers: true },
  { handle: "caedrel", search: "merged", followers: true },
] as const;
/** The platforms the daily channel file has followers for (follower-history.ts). */
const FOLLOWER_PLATFORMS = ["twitch", "youtube"] as const;
/** How far the Follower Growth chart may be off the header unreported. */
const FOLLOWER_TOLERANCE = 0.05;
/** Channels compared per game (Most Watched lists 6). */
const TOP_CHANNELS = 10;
/** The search route's page of results. */
const SEARCH_LIMIT = 10;
/**
 * The published ranking whose newest window is checked: the creators of one
 * game (getCreatorRanking with a gameSlug in services/rankings.ts).
 */
const RANKING = {
  kind: "creator",
  scope: "all-platforms",
  metric: "most-watched",
  gameSlug: "league-of-legends",
};
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** The whole run. One statement gets 30 s (SET LOCAL below). */
const RUN_TIMEOUT_MS = 5 * 60 * 1000;
const NO_DATA_DAY =
  "no day in both the game file and the daily channel file in 10 days (files_fresh in check-site-parity)";

/** Values that must never reach the report, for safeErrorMessage. */
const secrets = () => [process.env.DATABASE_URL, process.env.DIRECT_URL];

/**
 * The services, loaded once DATABASE_URL is known to be set and not imported
 * at the top: each of them loads the Prisma client, which reads
 * packages/database/.env for a variable the environment does not have, and
 * the check would run against the database named there.
 */
const loadServices = async () => ({
  ...(await import("@prisma/client")),
  ...(await import("../apps/web/src/server/services/streamhatchet/game-discovery")),
  ...(await import("../apps/web/src/server/services/game-viewer-series")),
  ...(await import("../apps/web/src/server/services/game-series-load")),
  ...(await import("../apps/web/src/server/services/game-channel-day")),
  ...(await import("../apps/web/src/server/services/game-most-watched")),
  ...(await import("../apps/web/src/server/services/game-recent-streams")),
  ...(await import("../apps/web/src/server/services/creator-search")),
  ...(await import("../apps/web/src/server/services/creator-visibility")),
  ...(await import("../apps/web/src/server/services/creator-channel-eligibility")),
  ...(await import("../apps/web/src/server/services/follower-history")),
  ...(await import("../apps/web/src/lib/rankings")),
});

/** An error as one safe line: its name only until safeErrorMessage is loaded. */
let describeError = (error: unknown) =>
  error instanceof Error ? error.name : "Error";

type Ctx = {
  s: Awaited<ReturnType<typeof loadServices>>;
  /** The read-only transaction, as the client the services ask for. */
  db: PrismaClient;
  now: Date;
  /** The latest day the game file and the daily channel file both hold. */
  dataDay: string | null;
  results: parity.Result[];
  /** A query failed: Postgres refuses every statement after it. */
  aborted: boolean;
};

async function step(ctx: Ctx, key: string, run: () => Promise<unknown>) {
  if (ctx.aborted) {
    const reason = "not run: an earlier error ended the read-only transaction";
    ctx.results.push({ key, ...skipped(reason) });
    return;
  }
  try {
    await run();
  } catch (error) {
    ctx.aborted = true;
    ctx.results.push({ key, status: "error", detail: describeError(error) });
  }
}

async function gameChecks(ctx: Ctx, slug: string) {
  const { s, db } = ctx;
  const add = (key: string, verdict: Verdict) =>
    ctx.results.push({ key: `${key}:${slug}`, ...verdict });

  // The game page's lookup (getGame in game/[slug]/page.tsx).
  const game = await db.game.findUnique({
    where: { slug },
    select: {
      id: true,
      name: true,
      viewerSnapshots: {
        orderBy: { snapshotAt: "desc" },
        take: 1,
        select: { snapshotAt: true },
      },
    },
  });
  if (!game) {
    add("game", skipped("the slug does not resolve to a game page"));
    return;
  }

  // The page's window end: its newest snapshot, else the current half-hour.
  const until =
    game.viewerSnapshots[0]?.snapshotAt ??
    new Date(Math.floor(ctx.now.getTime() / s.SLOT_MS) * s.SLOT_MS);
  const load = async (since: Date) => {
    const series = await s.loadGameSeries(db, {
      gameId: game.id,
      since,
      until,
    });
    return { series, summary: s.summarizeGameSeries(series) };
  };
  // One series for the page's header and the 7d chart (week) and one 24h
  // series, both loaded through windowSince.
  const week = await load(s.windowSince(until, WEEK_MS));
  const day = await load(s.windowSince(until, DAY_MS));
  const mismatches = [
    { label: "24h", ms: DAY_MS, expected: 48 },
    { label: "7d", ms: WEEK_MS, expected: 336 },
    { label: "30d", ms: 30 * DAY_MS, expected: 1440 },
  ].flatMap(({ label, ms, expected }) => {
    const grid = s.buildGameGrid({
      readings: [],
      since: s.windowSince(until, ms),
      until,
    }).slots.length;
    return grid === expected
      ? []
      : [`${label} grid ${grid}, expected ${expected}`];
  });
  for (const [label, n, max] of [
    ["24h", day.series.slots.length, 48],
    ["7d", week.series.slots.length, 336],
  ] as const) {
    if (n > max) mismatches.push(`${label} series ${n}, expected <= ${max}`);
  }
  add(
    "window_slots",
    mismatches.length === 0
      ? { status: "ok", detail: "windows 48/336/1440 slots" }
      : { status: "fail", detail: mismatches.join("; ") },
  );
  if (week.series.slots.length === 0) {
    const window = `the 7 days to ${until.toISOString()}`;
    add("header_chart", skipped(`no reading in ${window}: no figures shown`));
  } else {
    // Compare the header's last day with the standalone 24h chart. The page
    // test compares the header's 7d averages with the snapshots route.
    add(
      "header_chart",
      parity.equalFigures([
        [
          "24h peak",
          week.summary.peakViewers24h.total,
          day.summary.peakViewers,
        ],
      ]),
    );
    add("peak_avg_7d", parity.peakOverAverage(week.summary, week.series));
    add("peak_avg_24h", parity.peakOverAverage(day.summary, day.series));
    add("peak_avg_days", parity.dayPeaksOverAverages(week.series));
  }

  if (!ctx.dataDay) {
    add("most_watched", skipped(NO_DATA_DAY));
    return;
  }
  const lastDay = new Date(`${ctx.dataDay}T00:00:00Z`);
  // Asked together, as the page does: the three share one read of the rows.
  const [most, recent, days] = await Promise.all([
    s.getGameMostWatched(db, game, lastDay),
    s.getGameRecentStreams(db, game, lastDay),
    s.loadGameChannelDays(db, game.id, lastDay),
  ]);
  add(
    "most_watched_window",
    parity.sameWindow(
      { ...most, days: s.MOST_WATCHED_DAYS },
      { ...recent, days: s.RECENT_STREAM_DAYS },
      ctx.dataDay,
    ),
  );
  const week7 = most.channels.slice(0, TOP_CHANNELS);
  add("recent_day_vs_week", parity.dayWithinWeek(recent.streams, week7));
  add(
    "week_vs_channel_days",
    parity.weekEqualsDays(week7, days.channelDays, s.hoursWatched),
  );
}

async function creatorChecks(ctx: Ctx, sample: (typeof CREATORS)[number]) {
  const { s, db } = ctx;
  const { handle } = sample;
  const add = (key: string, verdict: Verdict) =>
    ctx.results.push({ key: `${key}:${handle}`, ...verdict });

  // The creator page's lookup: a merged or renamed address leads on.
  const creator = await s.resolveCreatorSlug(db, handle);
  if (!creator.found) {
    add("creator", skipped("the handle does not resolve to a creator"));
    return;
  }
  const merged = sample.search === "merged";
  if (!merged && !creator.listed) {
    add("search_top1", skipped("the creator is not listed"));
  } else {
    const search = s.creatorSearchSql(handle);
    // The search route keeps its query to itself (queryMatches in
    // api/search/route.ts): the same fragments, order and limit.
    const rows = await db.$queryRaw<parity.SearchRow[]>(s.Prisma.sql`
      SELECT cp.id, cp.slug, cp."mergedIntoId",
             ${search.relevance} AS relevance
      FROM "CreatorProfile" cp
      WHERE ${s.LOOKUP_CREATOR_SQL}
        AND ${search.matches}
      ORDER BY ${search.orderBy}
      LIMIT ${SEARCH_LIMIT}
    `);
    add(
      `search_${sample.search}`,
      parity.searchVerdict(
        rows,
        { id: creator.id, slug: creator.canonicalSlug },
        merged,
      ),
    );
  }
  if (!sample.followers) return;

  // Follower Growth's channels, as it loads them: the profile's own (the
  // header's) and those left on profiles merged into it.
  const channels = await db.platformAccount.findMany({
    where: {
      creatorProfile: {
        OR: [{ id: creator.id }, { mergedIntoId: creator.id }],
      },
      platform: { in: [...FOLLOWER_PLATFORMS] },
    },
    select: {
      creatorProfileId: true,
      platform: true,
      platformUserId: true,
      followerCount: true,
      otherChannelsFollowerCount: true,
    },
  });
  const own = channels.filter((c) => c.creatorProfileId === creator.id);
  if (own.length === 0) {
    add("follower_coverage", skipped("no Twitch or YouTube account"));
  }
  for (const account of own) {
    const { platform } = account;
    const key = `follower_coverage:${platform}`;
    // Null only when both counts are: the other channels alone count as 0.
    const header = platformFollowerCount(account);
    if (account.followerCount == null || header == null) {
      add(key, skipped("the profile's account has no follower count"));
      continue;
    }
    // With merged channels the chart counts the ones Stream Hatchet's
    // contact holds, as the header does. Without a contact it keeps them
    // all, and the two do not describe the same channels.
    const onPlatform = channels.filter((c) => c.platform === platform);
    const contact =
      onPlatform.length === 1 ||
      (await s.loadChannelEligibility(db, creator.id, onPlatform, ctx.now))
        .authoritative;
    if (!contact) {
      const reason = "merged channels and no single Stream Hatchet contact";
      add(key, skipped(`${reason}: the scopes are not comparable`));
      continue;
    }
    const points = await s.getFollowerGrowth(
      db,
      { creatorProfileId: creator.id, platform, period: "7d" },
      ctx.now.getTime(),
    );
    const growth = points[points.length - 1]?.followerCount;
    add(
      key,
      growth === undefined
        ? skipped("Follower Growth has no point in the last 7 days")
        : parity.followerCoverage(
            header,
            growth,
            FOLLOWER_TOLERANCE,
            account.otherChannelsFollowerCount != null,
          ),
    );
  }
}

/**
 * The newest published window of RANKING against the data day: the lookup
 * of the rankings page (latestWindowEnd in services/rankings.ts, which is
 * not exported and reads through the app's own client).
 */
async function rankingCheck(ctx: Ctx) {
  const add = (verdict: Verdict) =>
    ctx.results.push({ key: "rankings_fresh", ...verdict });
  if (!ctx.dataDay) {
    add(skipped(NO_DATA_DAY));
    return;
  }
  const windowDays = ctx.s.RANKING_WINDOW_DAYS;
  const latest = await ctx.db.rankingEntry.findFirst({
    where: { ...RANKING, windowDays },
    orderBy: { windowEnd: "desc" },
    select: { windowEnd: true },
  });
  add(
    parity.rankingFreshness(
      latest?.windowEnd.toISOString().slice(0, 10) ?? null,
      ctx.dataDay,
      `${RANKING.scope} ${RANKING.metric} ${RANKING.gameSlug}, ${windowDays} days`,
    ),
  );
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("[check-public-metrics] DATABASE_URL is not set");
    process.exitCode = 1;
    return;
  }
  const s = await loadServices();
  describeError = (error) => s.safeErrorMessage(error, secrets());
  const prisma = new s.PrismaClient();
  const now = new Date();
  const results: parity.Result[] = [];
  let dataDay: string | null = null;
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;
        // The services ask for a PrismaClient and only read through it
        // (model calls and $queryRaw; none opens a transaction of its
        // own), so the transaction's client stands in for it.
        const db = tx as unknown as PrismaClient;
        const ctx: Ctx = { s, db, now, dataDay, results, aborted: false };
        await step(ctx, "data_day", async () => {
          ctx.dataDay = dataDay = await s.loadDataDay(db);
        });
        for (const slug of GAMES) {
          await step(ctx, `game:${slug}`, () => gameChecks(ctx, slug));
        }
        for (const sample of CREATORS) {
          await step(ctx, `creator:${sample.handle}`, () =>
            creatorChecks(ctx, sample),
          );
        }
        await step(ctx, "rankings_fresh", () => rankingCheck(ctx));
      },
      {
        isolationLevel: s.Prisma.TransactionIsolationLevel.RepeatableRead,
        maxWait: 10_000,
        timeout: RUN_TIMEOUT_MS,
      },
    );
  } catch (error) {
    results.push({ key: "run", status: "error", detail: describeError(error) });
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }

  const day = now.toISOString().slice(0, 10);
  const report = parity.formatReport(
    `Public metrics check, run ${day}, data day ${dataDay ?? "unknown"}`,
    results,
  );
  console.log(report.text);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report.markdown}\n`);
  }
  if (report.failed) process.exitCode = 1;
}

main().catch((error) => {
  const detail = parity.neutralize(describeError(error));
  console.error(`[check-public-metrics] failed: ${detail}`);
  process.exitCode = 1;
});
