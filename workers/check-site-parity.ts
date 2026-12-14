/**
 * Nightly check of what the site shows against Stream Hatchet's own data.
 *
 * WHY. Until 2026-12 every difference with Stream Hatchet BI was found by a
 * person opening pages (Codie Sanchez's missing Instagram, Twitch follower
 * counts months old on 144,527 channels, 45 big games without a page). This
 * runs the same queries as the hand check of 2026-12-03 every night, for
 * every listed creator, and goes red when something is wrong or got worse.
 *
 * WHAT. Each check counts the creators (or games) where the site disagrees
 * with the Stream Hatchet data it should equal. A check marked `fail` turns
 * the run red over its limit; `watch` checks are only reported. Every run is
 * stored as an IngestionRun (jobType site-parity-check) so the report shows
 * the change since the previous night, and a `fail` check that rose by more
 * than half also turns the run red.
 *
 * Read-only apart from that one IngestionRun row, which --dry-run leaves
 * out. Exits 1 on a failure, so the workflow goes red and GitHub emails. The
 * report goes to stdout and to the GitHub job summary.
 *
 * Usage:
 *   npx tsx --env-file=apps/web/.env.local workers/check-site-parity.ts
 *   npx tsx --env-file=apps/web/.env.local workers/check-site-parity.ts --dry-run
 */
import { appendFileSync } from "node:fs";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  type CatalogGameDays,
  catalogGameDays,
  displayHours,
  findGameGaps,
  loadDataDay,
  loadTopGames,
  parseParityArgs,
  safeCell,
  safeErrorMessage,
  TOP_GAMES_LIMIT,
} from "../apps/web/src/server/services/streamhatchet/game-discovery";
import { STREAMHATCHET_GAME_NAME_OVERRIDES } from "../apps/web/src/server/services/streamhatchet/game-names";

const { dryRun: DRY_RUN } = parseParityArgs(process.argv.slice(2));
const DAY_MS = 24 * 60 * 60 * 1000;
const JOB_TYPE = "site-parity-check";
/** A `fail` check that grows by more than this share since the last run fails. */
const MAX_GROWTH = 0.5;
/**
 * Listed creators whose card has no 7-day follower change: 350,206 of 921,578
 * on 2026-12-04 once growth-rollup read the daily file (743,000 before).
 * Mostly Twitch creators not live that week and Instagram / TikTok / X ones
 * whose figure Stream Hatchet did not refresh. 20 % slack over that.
 */
const CARDS_WITHOUT_CHANGE_LIMIT = 420_000;
/** Written by streamhatchet-ingest-social-profiles --merge-split-contacts. */
const SPLIT_CONTACTS_JOB = "split-contacts-merge";
/**
 * Contacts left split over 2+ listed profiles after the weekly merge: the
 * pairs its guards skip (someone else's account, two claimed profiles), 12
 * after the first run on 2026-12-06 (1,620 before), plus a week of new
 * profiles. Slack for that.
 */
const SPLIT_CONTACTS_LIMIT = 150;
/** Missing game pages named in the report; the rest are counted. */
const GAPS_LISTED = 10;

const prisma = new PrismaClient();

/** Values that must never reach the report, for safeErrorMessage. */
const secrets = () => [process.env.DATABASE_URL, process.env.DIRECT_URL];

type Check = {
  key: string;
  title: string;
  kind: "fail" | "watch";
  /** Most allowed for a `fail` check. */
  limit?: number;
  /** What to do when it fails. */
  fix: string;
  run: (ctx: Ctx) => Promise<number>;
};

type Ctx = {
  /** Newest day in the daily channel file. */
  newestDay: Date;
  /** The 7 / 14 / 30 days ending on it, as ISO dates. */
  last7: string[];
  last14: string[];
  last30: string[];
  /**
   * The 30 days of the game ranking, ending on the latest day both the game
   * file and the daily channel file hold: the window create-sh-game-pages
   * ranks, so the two name the same games. Not ok when the two files share
   * no recent day or the read of it failed: the game check then fails, and
   * never falls back on the channel day.
   */
  gameDays: CatalogGameDays;
  /** Lines a check adds for the report when it fails, by check key. */
  details: Map<string, string[]>;
};

const count = async (sql: Prisma.Sql): Promise<number> => {
  const rows = await prisma.$queryRaw<{ n: bigint | number }[]>(sql);
  return Number(rows[0]?.n ?? 0);
};

const CHECKS: Check[] = [
  {
    key: "files_fresh",
    title: "Days since the newest daily channel file / 7-30-90 file",
    kind: "fail",
    limit: 2,
    fix: "An import did not run: see sh-daily-sessions / sh-live-metrics.",
    run: async () => {
      const rows = await prisma.$queryRaw<
        { chd: Date | null; lm: Date | null }[]
      >`
        SELECT (SELECT max(date) FROM "ShChannelDaily" WHERE platform = 'twitch' AND date >= (now() - interval '10 days')::date) AS chd,
               (SELECT max(date) FROM "ShLiveMetric" WHERE date >= (now() - interval '10 days')::date) AS lm`;
      const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
      const age = (d: Date | null | undefined) =>
        d ? Math.round((today - d.getTime()) / DAY_MS) : 99;
      return Math.max(age(rows[0]?.chd), age(rows[0]?.lm));
    },
  },
  {
    key: "files_short",
    title:
      "Daily channel file days (newest 2, per platform) under 75 % of the previous week's median",
    kind: "fail",
    limit: 0,
    fix: "Stream Hatchet sent a short file: check S3 for a re-sent one (sh-regenerated-files) and tell Stream Hatchet.",
    // YouTube 2026-12-02 came 30-40 % short (52,689 rows against 84-90k) and
    // passed every check, because the import's limits come from our own rows.
    run: async ({ newestDay }) => {
      const days = Array.from({ length: 9 }, (_, i) =>
        new Date(newestDay.getTime() - i * DAY_MS).toISOString().slice(0, 10),
      );
      const rows = await prisma.$queryRaw<
        { platform: string; date: Date; n: bigint }[]
      >`
        SELECT platform, date, count(*) AS n FROM "ShChannelDaily"
        WHERE platform IN ('twitch', 'yt', 'kick') AND date = ANY(${days}::date[])
        GROUP BY 1, 2`;
      let short = 0;
      for (const platform of ["twitch", "yt", "kick"]) {
        const byDay = new Map(
          rows
            .filter((r) => r.platform === platform)
            .map((r) => [r.date.toISOString().slice(0, 10), Number(r.n)]),
        );
        const week = days
          .slice(2)
          .map((d) => byDay.get(d) ?? 0)
          .sort((a, b) => a - b);
        const median = week[Math.floor(week.length / 2)] ?? 0;
        for (const day of days.slice(0, 2)) {
          if ((byDay.get(day) ?? 0) < 0.75 * median) short++;
        }
      }
      return short;
    },
  },
  {
    key: "twitch_count_off",
    title: "Twitch follower count more than 5 % off the daily file",
    kind: "fail",
    limit: 1000,
    fix: "workers/sh-twitch-followers.ts did not run or was overwritten.",
    run: ({ last7 }) =>
      count(Prisma.sql`
        WITH d AS (
          SELECT DISTINCT ON ("platformUserId") "platformUserId", followers
          FROM "ShChannelDaily"
          WHERE platform = 'twitch' AND date = ANY(${last7}::date[])
            AND followers IS NOT NULL AND followers > 0
          ORDER BY "platformUserId", date DESC)
        SELECT count(*) AS n
        FROM "PlatformAccount" a
        JOIN "CreatorProfile" c ON c.id = a."creatorProfileId" AND c.listed AND c."mergedIntoId" IS NULL
        JOIN d ON d."platformUserId" = a."platformUserId"
        WHERE a.platform = 'twitch'
          AND abs(coalesce(a."followerCount", 0) - d.followers) > 0.05 * d.followers`),
  },
  {
    key: "header_total_mismatch",
    title: "Header total not equal to the sum of the profile's accounts",
    kind: "fail",
    limit: 200,
    fix: "recomputeCreatorAggregatesMany for those profiles; find the writer that skipped it.",
    run: () =>
      count(Prisma.sql`
        SELECT count(*) AS n FROM (
          SELECT c.id
          FROM "CreatorProfile" c LEFT JOIN "PlatformAccount" a ON a."creatorProfileId" = c.id
          WHERE c.listed AND c."mergedIntoId" IS NULL
          GROUP BY c.id, c."totalFollowers"
          HAVING c."totalFollowers" <> coalesce(sum(coalesce(a."followerCount", 0) + coalesce(a."otherChannelsFollowerCount", 0)), 0)
        ) x`),
  },
  {
    key: "last_streamed_behind",
    title:
      '"Last streamed" more than a day behind the daily file (live in 14 days)',
    kind: "fail",
    limit: 500,
    fix: "The 'Last streamed and main game' step of sh-daily-sessions failed.",
    run: ({ last14 }) =>
      count(Prisma.sql`
        WITH acc AS (
          SELECT coalesce(c."mergedIntoId", c.id) AS pid, a.platform, a."platformUserId"
          FROM "PlatformAccount" a JOIN "CreatorProfile" c ON c.id = a."creatorProfileId"
          WHERE a.platform IN ('twitch', 'youtube', 'kick')),
        act AS (
          SELECT acc.pid, max(d.date) AS last_live
          FROM "ShChannelDaily" d
          JOIN acc ON acc."platformUserId" = d."platformUserId"
            AND d.platform = (CASE acc.platform WHEN 'youtube' THEN 'yt' ELSE acc.platform::text END)
          WHERE d.date = ANY(${last14}::date[]) AND d."airtimeMinutes" > 0
          GROUP BY acc.pid)
        SELECT count(*) AS n
        FROM act JOIN "CreatorProfile" p ON p.id = act.pid AND p.listed AND p."mergedIntoId" IS NULL
        WHERE p."lastStreamAt" IS NULL OR p."lastStreamAt"::date < act.last_live - 1`),
  },
  {
    key: "merged_listed",
    title: "Merged duplicate profiles still listed",
    kind: "fail",
    limit: 0,
    fix: "Unlist them (repair-creator-visibility).",
    run: () =>
      count(
        Prisma.sql`SELECT count(*) AS n FROM "CreatorProfile" WHERE listed AND "mergedIntoId" IS NOT NULL`,
      ),
  },
  {
    key: "split_contacts",
    title:
      "Stream Hatchet contacts split over 2+ listed profiles (social export, after the weekly contact merge)",
    kind: "fail",
    limit: SPLIT_CONTACTS_LIMIT,
    fix: "streamhatchet-ingest-social-profiles --merge-split-contacts (dry run first; skipped pairs are in split-contacts-plan.csv).",
    // Same rule as the merge itself: a contact whose channels, on any
    // platform, sit on 2+ listed profiles. Until 2026-12-06 this counted
    // live Twitch/Kick/YouTube channels in the 7/30/90-day file only, and
    // said 65 while the export had 1,620 (huahed's Kick on huahed-2 among
    // them). The export is not in the database, so the merge step stores
    // what is left after it in its IngestionRun and this reads that.
    run: async () => {
      const run = await prisma.ingestionRun.findFirst({
        where: {
          jobType: SPLIT_CONTACTS_JOB,
          status: { in: ["success", "failed"] },
        },
        orderBy: { startedAt: "desc" },
        select: { startedAt: true, metadata: true },
      });
      if (!run || Date.now() - run.startedAt.getTime() > 9 * DAY_MS) {
        throw new Error(
          `no ${SPLIT_CONTACTS_JOB} run in 9 days (sh-follower-freshness social-links job)`,
        );
      }
      const left = (run.metadata as { remainingListedContacts?: number })
        ?.remainingListedContacts;
      if (typeof left !== "number") {
        throw new Error(
          `${SPLIT_CONTACTS_JOB} run has no remainingListedContacts`,
        );
      }
      return left;
    },
  },
  {
    key: "game_pages_missing",
    title: "Stream Hatchet top-300 games (30 days) with no game page",
    kind: "fail",
    limit: 0,
    fix: "workers/create-sh-game-pages.ts --write (dry run first). The games named below are from Stream Hatchet's top 300 by minutes watched over the window.",
    // Until 2026-12-14 this counted the games without naming them, ranked
    // another window than create-sh-game-pages, and took an override for a
    // page even when its slug was not in the catalog.
    run: async ({ gameDays: catalogDays, details }) => {
      if (catalogDays.ok === false) throw new Error(catalogDays.reason);
      const gameDays = catalogDays.days;
      const top = await loadTopGames(prisma, gameDays, TOP_GAMES_LIMIT);
      if (top.length === 0) {
        throw new Error(
          `no Stream Hatchet game rows from ${gameDays[gameDays.length - 1]} to ${gameDays[0]}`,
        );
      }
      const [games, mappings] = await Promise.all([
        prisma.game.findMany({ select: { id: true, name: true, slug: true } }),
        prisma.platformGameMapping.findMany({
          where: { source: "streamhatchet_discovery" },
          select: { gameId: true, platformGameName: true },
        }),
      ]);
      const { gaps, unresolvedOverrides } = findGameGaps({
        top,
        games,
        mappings,
        overrides: STREAMHATCHET_GAME_NAME_OVERRIDES,
      });
      details.set("game_pages_missing", [
        `Window ${gameDays[gameDays.length - 1]} to ${gameDays[0]}, Stream Hatchet's top ${TOP_GAMES_LIMIT} by minutes watched.`,
        ...gaps
          .slice(0, GAPS_LISTED)
          .map(
            (gap) =>
              `Rank ${gap.rank}: ${safeCell(gap.gameName)}, ${displayHours(gap.minutes).toLocaleString("en-US")} hours watched`,
          ),
        ...(gaps.length > GAPS_LISTED
          ? [`and ${gaps.length - GAPS_LISTED} more`]
          : []),
        ...unresolvedOverrides.map(
          (override) =>
            `Override whose slug is not in the catalog (its name stays a gap): ${safeCell(override.name)} -> ${safeCell(override.slug)}`,
        ),
      ]);
      return gaps.length;
    },
  },
  {
    key: "cards_without_change",
    title: "Creator cards without a 7-day follower change (main platform)",
    kind: "fail",
    limit: CARDS_WITHOUT_CHANGE_LIMIT,
    fix: "workers/growth-rollup.ts did not run (sh-daily-sessions, youtube-subscriber-sweep).",
    run: () =>
      count(Prisma.sql`
        SELECT count(*) AS n
        FROM "CreatorProfile" p
        LEFT JOIN "CreatorGrowthRollup" r
          ON r."creatorProfileId" = p.id AND r.platform = p."primaryPlatform"
        WHERE p.listed AND p."mergedIntoId" IS NULL AND r."delta7d" IS NULL`),
  },
  {
    key: "youtube_not_checked",
    title:
      "Listed YouTube channels the daily YouTube check has not read in 3 days",
    kind: "fail",
    limit: 30000,
    fix: "workers/youtube-subscriber-sweep.ts did not run or ran out of quota.",
    run: () =>
      count(Prisma.sql`
        SELECT count(*) AS n
        FROM "PlatformAccount" a
        JOIN "CreatorProfile" c ON c.id = a."creatorProfileId" AND c.listed AND c."mergedIntoId" IS NULL
        WHERE a.platform = 'youtube' AND a."discoverySource" IS NULL
          AND a."notFoundCount" < 3
          AND (a."lastSyncedAt" IS NULL OR a."lastSyncedAt" < now() - interval '3 days')`),
  },
  {
    key: "no_live_metric_row",
    title:
      "Creators live in 30 days with no row in the 7/30/90 file (tiles from our own figures)",
    kind: "watch",
    fix: "Stream Hatchet's file: asked Pere (2026-12-04).",
    run: ({ last30 }) =>
      count(Prisma.sql`
        WITH acc AS (
          SELECT coalesce(c."mergedIntoId", c.id) AS pid, a.platform, a."platformUserId"
          FROM "PlatformAccount" a JOIN "CreatorProfile" c ON c.id = a."creatorProfileId"
          WHERE a.platform IN ('twitch', 'youtube', 'kick')),
        act AS (
          SELECT DISTINCT acc.pid
          FROM "ShChannelDaily" d
          JOIN acc ON acc."platformUserId" = d."platformUserId"
            AND d.platform = (CASE acc.platform WHEN 'youtube' THEN 'yt' ELSE acc.platform::text END)
          WHERE d.date = ANY(${last30}::date[]) AND d."airtimeMinutes" > 0),
        lm AS (
          SELECT DISTINCT coalesce(c."mergedIntoId", c.id) AS pid
          FROM "ShLiveMetric" m JOIN "CreatorProfile" c ON c.id = m."creatorProfileId"
          WHERE m.date = (SELECT max(date) FROM "ShLiveMetric" WHERE date >= (now() - interval '10 days')::date)
            AND m.level = 'creator' AND m."airtimeMinutes30d" > 0)
        SELECT count(*) AS n
        FROM act JOIN "CreatorProfile" p ON p.id = act.pid AND p.listed AND p."mergedIntoId" IS NULL
        WHERE NOT EXISTS (SELECT 1 FROM lm WHERE lm.pid = act.pid)`),
  },
  {
    key: "demographics_old",
    title: "Demographics reports older than 12 months on listed profiles",
    kind: "watch",
    fix: "--demographics run; if the export has nothing newer, Stream Hatchet.",
    run: () =>
      count(Prisma.sql`
        SELECT count(*) AS n FROM "AudienceDemographics" d
        JOIN "CreatorProfile" c ON c.id = d."creatorProfileId" AND c.listed AND c."mergedIntoId" IS NULL
        WHERE d."dpUpdatedAt" < now() - interval '365 days'`),
  },
];

async function main() {
  const startedAt = new Date();
  const newest = await prisma.$queryRaw<{ day: Date | null }[]>`
    SELECT max(date) AS day FROM "ShChannelDaily"
    WHERE platform = 'twitch' AND date >= (now() - interval '10 days')::date`;
  const newestDay = newest[0]?.day ?? new Date(Date.now() - DAY_MS);
  const daysBack = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      new Date(newestDay.getTime() - i * DAY_MS).toISOString().slice(0, 10),
    );
  // A failed read of the data day fails the game check, which reports it,
  // and no other: none of the others needs that day.
  let gameDays: CatalogGameDays;
  try {
    gameDays = catalogGameDays(await loadDataDay(prisma));
  } catch (error) {
    gameDays = {
      ok: false,
      reason: `data day read failed (${safeErrorMessage(error, secrets())})`,
    };
  }
  const ctx: Ctx = {
    newestDay,
    last7: daysBack(7),
    last14: daysBack(14),
    last30: daysBack(30),
    gameDays,
    details: new Map(),
  };

  const previous = await prisma.ingestionRun.findFirst({
    where: { jobType: JOB_TYPE, status: { in: ["success", "failed"] } },
    orderBy: { startedAt: "desc" },
    select: { metadata: true, startedAt: true },
  });
  const before =
    ((previous?.metadata as { counts?: Record<string, number> } | null)
      ?.counts as Record<string, number> | undefined) ?? {};

  const counts: Record<string, number> = {};
  const lines: string[] = [];
  const failures: string[] = [];
  const detailSections: string[] = [];
  for (const check of CHECKS) {
    let value: number;
    try {
      value = await check.run(ctx);
    } catch (error) {
      failures.push(
        `${check.title}: query failed (${safeErrorMessage(error, secrets())})`,
      );
      lines.push(`- ERROR ${check.title}`);
      continue;
    }
    counts[check.key] = value;
    const prior = before[check.key];
    const change =
      prior == null
        ? ""
        : ` (last run ${prior}, ${value - prior >= 0 ? "+" : ""}${value - prior})`;
    let verdict = "ok";
    if (check.kind === "fail") {
      const overLimit = value > (check.limit ?? 0);
      const grew =
        prior != null &&
        value > (check.limit ?? 0) / 2 &&
        value > prior * (1 + MAX_GROWTH);
      if (overLimit || grew) {
        verdict = "FAIL";
        failures.push(
          `${check.title}: ${value}${overLimit ? ` over the limit ${check.limit}` : ` up from ${prior}`}. ${check.fix}`,
        );
        const detail = ctx.details.get(check.key);
        if (detail?.length) {
          detailSections.push(
            `### ${check.title}\n${detail.map((d) => `- ${d}`).join("\n")}`,
          );
        }
      }
    } else {
      verdict = "watch";
    }
    lines.push(`- ${verdict.toUpperCase()} ${check.title}: ${value}${change}`);
  }

  const report = [
    `## Site parity check, data day ${newestDay.toISOString().slice(0, 10)}`,
    "",
    ...lines,
    "",
    failures.length === 0
      ? "All checks within their limits."
      : `### ${failures.length} failing\n${failures.map((f) => `- ${f}`).join("\n")}`,
    ...detailSections.flatMap((section) => ["", section]),
  ].join("\n");
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  }

  if (!DRY_RUN) {
    await prisma.ingestionRun.create({
      data: {
        domain: "parity",
        scope: "site",
        jobType: JOB_TYPE,
        status: failures.length === 0 ? "success" : "failed",
        startedAt,
        finishedAt: new Date(),
        recordsScanned: CHECKS.length,
        recordsFailed: failures.length,
        errorSummary: failures.length
          ? failures.join("\n").slice(0, 2000)
          : null,
        metadata: {
          dataDay: newestDay.toISOString().slice(0, 10),
          counts,
          previousRunAt: previous?.startedAt?.toISOString() ?? null,
        },
      },
    });
  }
  if (failures.length > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(
      `[check-site-parity] failed: ${safeErrorMessage(error, secrets())}`,
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect().catch(() => undefined));
