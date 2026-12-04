/**
 * Twitch follower counts from Stream Hatchet's daily channel file.
 *
 * WHY. The file (ShChannelDaily.followers, imported every day by
 * streamhatchet-profile-game.ts) carries each live Twitch channel's follower
 * count, equal to BI's "Followers - Twitch" line and to Twitch's own API
 * (8 of 8 sampled, 2026-12-03). It was read nowhere. The count the site
 * showed came from the weekly social export, whose Twitch figures are weeks
 * or months old: on 2026-12-03, 144,527 of 235,673 Twitch channels on listed
 * profiles were more than 5 % off the file (almost all too low;
 * lulu_panzona 913 against 6,311) and 19,588 showed nothing.
 *
 * WHAT. For every Twitch account, the newest reading in the last --days days
 * of the file becomes the account's follower count, stamped as verified at
 * the end of that day. A count something fresher wrote after that day (the
 * Twitch API polls of claimed and polled creators) is kept. Creator totals
 * are recomputed for the profiles that changed. The weekly export refresh
 * leaves alone every Twitch channel this step covers
 * (streamhatchet-ingest-social-profiles.ts, --refresh-followers).
 *
 * Follower history is not written here: the Follower Growth chart reads the
 * file directly (apps/web/src/server/services/follower-history.ts).
 *
 * Usage:
 *   tsx workers/sh-twitch-followers.ts                # dry run, last 4 days
 *   tsx workers/sh-twitch-followers.ts --days 35      # dry run, catch-up
 *   tsx workers/sh-twitch-followers.ts --write        # apply
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { recomputeCreatorAggregatesMany } from "@twitchmetrics/core/creator-aggregates";

const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const argValue = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const DAYS = Number.parseInt(argValue("--days") ?? "4", 10) || 4;
const BATCH = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;

const directUrl = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
const prisma = directUrl
  ? new PrismaClient({
      datasources: {
        db: {
          url: `${directUrl}${directUrl.includes("?") ? "&" : "?"}connection_limit=1`,
        },
      },
    })
  : new PrismaClient();

function log(msg: string, data?: unknown) {
  const payload =
    data === undefined
      ? ""
      : " " +
        JSON.stringify(data, (_k, v) =>
          typeof v === "bigint" ? v.toString() : v,
        );
  console.log(
    `[${new Date().toISOString()}] [sh-twitch-followers] ${msg}${payload}`,
  );
}

type PlanRow = {
  id: string;
  creatorProfileId: string;
  current: bigint | null;
  followers: bigint;
  readingDay: Date;
  lastSyncedAt: Date | null;
  apiFree: boolean;
};

async function main() {
  // The file's newest Twitch day, and the --days days up to it, each named
  // (the index is platform, date, channel).
  const newest = await prisma.$queryRaw<{ day: Date | null }[]>`
    SELECT max(date) AS day FROM "ShChannelDaily"
    WHERE platform = 'twitch' AND date >= (now() - interval '10 days')::date`;
  const newestDay = newest[0]?.day;
  if (!newestDay) {
    log("No Twitch day in the file in the last 10 days — nothing to do");
    return;
  }
  const days: string[] = [];
  for (let i = 0; i < DAYS; i += 1) {
    days.push(
      new Date(newestDay.getTime() - i * DAY_MS).toISOString().slice(0, 10),
    );
  }
  log("Reading the daily file", { newestDay: days[0], oldestDay: days.at(-1) });

  // apiFree: the profile's Twitch count has no other live writer (the same
  // set the weekly export refresh serves), so the file always wins there.
  const plan = await prisma.$queryRaw<PlanRow[]>(Prisma.sql`
    SELECT a.id::text AS id, a."creatorProfileId"::text AS "creatorProfileId",
           a."followerCount" AS current, d.followers, d.date AS "readingDay",
           a."lastSyncedAt",
           (c."catalogSource" = 'streamhatchet'
             AND c.state NOT IN ('claimed', 'premium')
             AND c."userId" IS NULL
             AND NOT a."isOAuthConnected") AS "apiFree"
    FROM (
      SELECT DISTINCT ON ("platformUserId") "platformUserId", followers, date
      FROM "ShChannelDaily"
      WHERE platform = 'twitch'
        AND date = ANY(${days}::date[])
        AND followers IS NOT NULL AND followers > 0
      ORDER BY "platformUserId", date DESC
    ) d
    JOIN "PlatformAccount" a
      ON a.platform = 'twitch' AND a."platformUserId" = d."platformUserId"
    JOIN "CreatorProfile" c ON c.id = a."creatorProfileId"
  `);

  const verifiedAt = (r: PlanRow) =>
    new Date(r.readingDay.getTime() + DAY_MS - 1);
  const changed: PlanRow[] = [];
  const stampOnly: PlanRow[] = [];
  let keptFresher = 0;
  for (const r of plan) {
    const fresherElsewhere =
      !r.apiFree &&
      r.lastSyncedAt != null &&
      r.lastSyncedAt.getTime() > verifiedAt(r).getTime();
    if (r.current === r.followers) {
      if (!r.lastSyncedAt || r.lastSyncedAt < verifiedAt(r)) stampOnly.push(r);
    } else if (fresherElsewhere) {
      keptFresher += 1;
    } else {
      changed.push(r);
    }
  }
  const offOver5 = changed.filter(
    (r) =>
      r.current == null ||
      Math.abs(Number(r.current) - Number(r.followers)) >
        0.05 * Number(r.followers),
  ).length;
  log("Plan", {
    accountsWithReading: plan.length,
    countChanges: changed.length,
    ofWhichOffOver5pct: offOver5,
    stampOnly: stampOnly.length,
    keptBecauseFresherElsewhere: keptFresher,
    examples: changed.slice(0, 5).map((r) => ({
      current: r.current,
      file: r.followers,
      day: r.readingDay.toISOString().slice(0, 10),
    })),
  });
  if (!WRITE) {
    log("Dry run — pass --write to apply");
    return;
  }

  // Counts. lastSyncedAt never moves backwards.
  let updated = 0;
  for (let i = 0; i < changed.length; i += BATCH) {
    const chunk = changed.slice(i, i + BATCH);
    const tuples = Prisma.join(
      chunk.map(
        (r) =>
          Prisma.sql`(${r.id}::uuid, ${r.followers}::bigint, ${verifiedAt(r)}::timestamp)`,
      ),
    );
    const res = await prisma.$executeRaw(Prisma.sql`
      UPDATE "PlatformAccount" AS a
      SET "followerCount" = v.followers,
          "lastSyncedAt" = GREATEST(COALESCE(a."lastSyncedAt", v.at), v.at)
      FROM (VALUES ${tuples}) AS v(id, followers, at)
      WHERE a.id = v.id
    `);
    updated += res;
    if ((i / BATCH) % 10 === 0) {
      log("Counts applied", {
        done: Math.min(i + BATCH, changed.length),
        of: changed.length,
      });
    }
  }

  // Unchanged counts: stamp them as verified on the reading day.
  let stamped = 0;
  for (let i = 0; i < stampOnly.length; i += BATCH) {
    const chunk = stampOnly.slice(i, i + BATCH);
    const tuples = Prisma.join(
      chunk.map(
        (r) => Prisma.sql`(${r.id}::uuid, ${verifiedAt(r)}::timestamp)`,
      ),
    );
    stamped += await prisma.$executeRaw(Prisma.sql`
      UPDATE "PlatformAccount" AS a
      SET "lastSyncedAt" = v.at
      FROM (VALUES ${tuples}) AS v(id, at)
      WHERE a.id = v.id AND (a."lastSyncedAt" IS NULL OR a."lastSyncedAt" < v.at)
    `);
  }

  // Creator totals for the profiles whose count changed.
  const profileIds = [...new Set(changed.map((r) => r.creatorProfileId))];
  for (let i = 0; i < profileIds.length; i += 1000) {
    await recomputeCreatorAggregatesMany(profileIds.slice(i, i + 1000), {
      db: prisma,
    });
  }
  log("Done", { updated, stamped, profilesRecomputed: profileIds.length });
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
