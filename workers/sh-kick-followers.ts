/**
 * Kick follower counts the weekly export refresh cannot fill.
 *
 * WHY. Kick counts come only from Stream Hatchet's social export (`reach` of
 * the KickProfile): Kick's API gives none (OAuth included), and the daily
 * Kick channel file's start/end_followers are 0 on every row (134,177 rows
 * on 2026-12-05). On 2026-12-06, 15,908 Kick accounts on listed profiles
 * showed "—" (0 or no count). Most are channels Stream Hatchet keys as
 * "<Kick user id>sh" (11,447): its daily files list the stream under that
 * id, our catalog took it, and the export's profile under it carries reach 0
 * (52,668 of 52,726 such profiles). The same channel often has a second
 * profile in the export under Kick's own channel id, with the real reach:
 * juansguarnizo is 130489562sh (reach 0) and 129223815 (79,652). The file's
 * profile picture (files.kick.com/images/user/130489562/...) shows the "sh"
 * number is the user id; Kick numbers a channel just below its user
 * (Konvy: channel 1553552, user 1601124).
 *
 * WHAT. For every Kick account on an unmerged profile:
 *  - own: a count of 0 or none where the export has reach > 0 under the
 *    account's own id (channels the catalog added since the weekly refresh);
 *  - username: an "sh" account whose own reach is 0 gets the reach of the
 *    export's one Kick channel profile with the same username, when that
 *    channel id fits the user id: at most 1.5M below it (601 of 605 matches
 *    on 2026-12-06; 99 % within 1.27M), or from 130M for the user ids Kick
 *    numbers from 1,000,000,000 (28 of 29). w3sternnn's match, 85M below,
 *    is another account: its channel's picture is user 32498532's.
 * A Kick reach of 0 stays "not known" (creator-hero.ts shows "—"), and the
 * weekly refresh no longer writes Kick 0 over a count
 * (streamhatchet-ingest-social-profiles.ts, buildRefreshPlan).
 *
 * Each change gets a MetricSnapshot at the export date (as the refresh
 * does), and the profile's old Kick snapshots of 0 (the export's "no reach",
 * 627 on the 635 profiles found 2026-12-06) become null so Follower Growth
 * and the cards' 7-day change do not read 0 -> count as growth. Creator
 * totals are recomputed for the profiles that changed. Every changed row is
 * saved to --backup-dir first.
 *
 * BI shows what the export holds: ghotties' Kick (reach 0) is not in BI's
 * follower list (Twitch 1,245 + X 47 = 1,292, 2026-12-06), so Kick channels
 * with no reach anywhere in the export stay "—".
 *
 * Usage:
 *   tsx workers/sh-kick-followers.ts                         # dry run, latest export
 *   tsx workers/sh-kick-followers.ts --write --backup-dir DIR
 *   tsx workers/sh-kick-followers.ts --skip-extract --work-dir DIR
 *       (reuse DIR/sp.parquet from --refresh-followers, as the weekly job does)
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Prisma, PrismaClient } from "@prisma/client";
import { recomputeCreatorAggregatesMany } from "@twitchmetrics/core/creator-aggregates";

const args = process.argv.slice(2);
const argValue = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const WRITE = args.includes("--write");
const SKIP_EXTRACT = args.includes("--skip-extract");
const WORK_DIR = resolve(argValue("--work-dir") ?? "/tmp/sh-social");
const BACKUP_DIR = resolve(argValue("--backup-dir") ?? WORK_DIR);
const LIMIT = Number.parseInt(argValue("--limit") ?? "0", 10) || 0;
// CI passes env credentials; locally the named read-only profile.
const AWS_PROFILE =
  argValue("--aws-profile") ??
  (process.env.AWS_ACCESS_KEY_ID ? null : "streamhatchet-readonly");
const BUCKET = "streamhatchet-social-profiles-data";
const EXPORT_PREFIX = "PostgreSQL-export";
const SNAPSHOT_SOURCE = "streamhatchet_social_profiles";
const BATCH = 1000;

// Channel id vs user id, see the header. Kick's user ids jumped to
// 1,000,000,000+ when channel ids stood near 131M (1000018461 -> 130995258).
const MAX_ID_GAP = 1_500_000;
const NEW_USER_IDS_FROM = 1_000_000_000;
const NEW_CHANNEL_IDS_FROM = 130_000_000;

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
    `[${new Date().toISOString()}] [sh-kick-followers] ${msg}${payload}`,
  );
}

const awsEnv = () =>
  AWS_PROFILE ? { ...process.env, AWS_PROFILE } : process.env;

function duckdb(sql: string): string {
  return execFileSync("duckdb", ["-csv", "-c", sql], {
    env: awsEnv(),
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    cwd: WORK_DIR, // DuckDB writes .tmp/ in the cwd
  });
}

const S3_SETUP = `INSTALL httpfs; LOAD httpfs; SET s3_region='us-east-1';
  CREATE SECRET (TYPE s3, PROVIDER credential_chain${AWS_PROFILE ? `, PROFILE '${AWS_PROFILE}'` : ""});`;

/** The newest daily export folder (sh-snapshot-export-YYYY-MM-DD). */
function latestSnapshot(): string {
  const explicit = argValue("--snapshot");
  if (explicit) return explicit;
  const out = execFileSync(
    "aws",
    ["s3", "ls", `s3://${BUCKET}/${EXPORT_PREFIX}/`],
    { env: awsEnv(), encoding: "utf8" },
  );
  const folders = out
    .split("\n")
    .map(
      (l) =>
        l.trim().match(/PRE (sh-snapshot-export-\d{4}-\d{2}-\d{2})\//)?.[1],
    )
    .filter((x): x is string => Boolean(x))
    .sort();
  const latest = folders.at(-1);
  if (!latest) throw new Error("No daily export folder found; pass --snapshot");
  return latest;
}

/** The export's Kick profiles as a parquet with user_id, username, reach. */
function kickProfiles(snapshot: string): string {
  const out = `${WORK_DIR}/kick-sp.parquet`;
  if (SKIP_EXTRACT) {
    // The weekly job's sp.parquet (every platform), else this worker's own.
    const sp = `${WORK_DIR}/sp.parquet`;
    if (existsSync(sp))
      return `(SELECT user_id, username, reach FROM read_parquet('${sp}') WHERE platform = 'kick')`;
    if (existsSync(out)) return `read_parquet('${out}')`;
    throw new Error(`--skip-extract but no ${sp} or ${out}`);
  }
  const glob = `s3://${BUCKET}/${EXPORT_PREFIX}/${snapshot}/partner_evaluator/public.social_profiles/**/*.parquet`;
  log("Extracting the export's Kick profiles", { snapshot });
  duckdb(`${S3_SETUP}
    COPY (
      SELECT CAST(user_id AS VARCHAR) AS user_id,
             CAST(username AS VARCHAR) AS username,
             TRY_CAST(reach AS BIGINT) AS reach
      FROM read_parquet('${glob}')
      WHERE type = 'KickProfile' AND user_id IS NOT NULL AND user_id <> ''
    ) TO '${out}' (FORMAT parquet);`);
  return `read_parquet('${out}')`;
}

const csvField = (v: string) =>
  /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;

/** Our Kick accounts on unmerged profiles, to a CSV DuckDB reads. */
async function exportAccounts(): Promise<string> {
  const path = `${WORK_DIR}/kick-accounts.csv`;
  const lines = ["id,user_id,username,creator_profile_id,follower_count"];
  let cursor: string | null = null;
  for (;;) {
    const rows: {
      id: string;
      platformUserId: string;
      platformUsername: string;
      creatorProfileId: string;
      followerCount: bigint | null;
    }[] = await prisma.platformAccount.findMany({
      where: { platform: "kick", creatorProfile: { mergedIntoId: null } },
      select: {
        id: true,
        platformUserId: true,
        platformUsername: true,
        creatorProfileId: true,
        followerCount: true,
      },
      orderBy: { id: "asc" },
      take: 50_000,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (rows.length === 0) break;
    for (const r of rows) {
      lines.push(
        [
          r.id,
          csvField(r.platformUserId),
          csvField(r.platformUsername),
          r.creatorProfileId,
          r.followerCount?.toString() ?? "",
        ].join(","),
      );
    }
    cursor = rows[rows.length - 1]!.id;
    if (rows.length < 50_000) break;
  }
  writeFileSync(path, lines.join("\n"));
  log("Exported Kick accounts", { rows: lines.length - 1 });
  return path;
}

type PlanRow = {
  id: string;
  creatorProfileId: string;
  userId: string;
  current: bigint | null;
  fresh: bigint;
  via: "own" | "username";
  sourceId: string;
};

function buildPlan(profiles: string, accountsCsv: string): PlanRow[] {
  const planPath = `${WORK_DIR}/kick-followers-plan.csv`;
  duckdb(`
    COPY (
      WITH sp AS (
        SELECT user_id, lower(trim(username)) AS uname, reach
        FROM ${profiles} WHERE reach IS NOT NULL
      ),
      own AS (SELECT user_id, max(reach) AS reach FROM sp GROUP BY 1),
      -- Kick channel-id profiles with a reach, by username. A username on
      -- two channel ids is ambiguous and left out.
      named AS (
        SELECT uname, min(user_id) AS source_id, max(reach) AS reach,
               count(DISTINCT user_id) AS n
        FROM sp
        WHERE reach > 0 AND user_id NOT LIKE '%sh' AND uname <> ''
        GROUP BY 1
      ),
      acc AS (
        SELECT *, TRY_CAST(follower_count AS BIGINT) AS current,
               lower(trim(username)) AS uname,
               TRY_CAST(regexp_extract(user_id, '^([0-9]+)sh$', 1) AS BIGINT) AS sh_user
        FROM read_csv('${accountsCsv}', header = true, all_varchar = true)
      ),
      by_name AS (
        SELECT acc.id, named.reach AS named_reach, named.source_id,
               TRY_CAST(named.source_id AS BIGINT) AS channel_id, acc.sh_user
        FROM acc JOIN named ON named.uname = acc.uname
        WHERE named.n = 1 AND acc.sh_user IS NOT NULL
      ),
      fits AS (
        SELECT id, named_reach, source_id FROM by_name
        WHERE channel_id <= sh_user
          AND ((sh_user < ${NEW_USER_IDS_FROM} AND sh_user - channel_id <= ${MAX_ID_GAP})
            OR (sh_user >= ${NEW_USER_IDS_FROM} AND channel_id >= ${NEW_CHANNEL_IDS_FROM}))
      ),
      matched AS (
        SELECT acc.id, acc.creator_profile_id, acc.user_id, acc.current,
               coalesce(own.reach, 0) AS own_reach,
               fits.named_reach, fits.source_id
        FROM acc
        LEFT JOIN own USING (user_id)
        LEFT JOIN fits USING (id)
      )
      SELECT id, creator_profile_id, user_id,
             current,
             CASE WHEN own_reach > 0 THEN own_reach ELSE named_reach END AS fresh,
             CASE WHEN own_reach > 0 THEN 'own' ELSE 'username' END AS via,
             CASE WHEN own_reach > 0 THEN user_id ELSE source_id END AS source_id
      FROM matched
      WHERE (own_reach > 0 AND coalesce(current, 0) = 0)
         OR (own_reach = 0 AND named_reach IS NOT NULL
             AND coalesce(current, -1) <> named_reach)
      ORDER BY fresh DESC
    ) TO '${planPath}' (FORMAT csv, HEADER);`);

  const text = readFileSync(planPath, "utf8");
  const rows: PlanRow[] = [];
  for (const line of text.split("\n").slice(1)) {
    if (!line.trim()) continue;
    // uuids, Kick ids, digits and a word: no commas or quotes.
    const [id, creatorProfileId, userId, current, fresh, via, sourceId] =
      line.split(",");
    if (!id || !creatorProfileId || !fresh || !/^\d+$/.test(fresh)) continue;
    rows.push({
      id,
      creatorProfileId,
      userId: userId ?? "",
      current: current && /^-?\d+$/.test(current) ? BigInt(current) : null,
      fresh: BigInt(fresh),
      via: via === "own" ? "own" : "username",
      sourceId: sourceId ?? "",
    });
  }
  return rows;
}

async function main() {
  if (!existsSync(WORK_DIR)) mkdirSync(WORK_DIR, { recursive: true });
  const snapshot = latestSnapshot();
  const dateMatch = snapshot.match(/(\d{4}-\d{2}-\d{2})/);
  if (!dateMatch) throw new Error(`No date in ${snapshot}`);
  const snapshotAt = new Date(`${dateMatch[1]}T00:00:00.000Z`);

  const profiles = kickProfiles(snapshot);
  const accountsCsv = await exportAccounts();
  const all = buildPlan(profiles, accountsCsv);
  const plan = LIMIT ? all.slice(0, LIMIT) : all;
  const byVia = (via: PlanRow["via"]) => all.filter((r) => r.via === via);
  log("Plan", {
    snapshot,
    changes: all.length,
    own: byVia("own").length,
    username: byVia("username").length,
    fromEmpty: all.filter((r) => !r.current).length,
    applying: plan.length,
    examples: all.slice(0, 8).map((r) => ({
      userId: r.userId,
      current: r.current,
      fresh: r.fresh,
      via: r.via,
      from: r.sourceId,
    })),
  });
  if (!WRITE) {
    log("Dry run — pass --write to apply");
    return;
  }
  if (plan.length === 0) return;

  const profileIds = [...new Set(plan.map((r) => r.creatorProfileId))];

  // Backup first: the accounts and the zero snapshots about to change.
  const accountsBefore = await prisma.platformAccount.findMany({
    where: { id: { in: plan.map((r) => r.id) } },
    select: {
      id: true,
      creatorProfileId: true,
      platformUserId: true,
      platformUsername: true,
      followerCount: true,
      lastSyncedAt: true,
    },
  });
  const zeroSnapshots: {
    id: string;
    creatorProfileId: string;
    snapshotAt: Date;
    followerCount: bigint | null;
    extendedMetrics: unknown;
  }[] = [];
  for (let i = 0; i < profileIds.length; i += BATCH) {
    zeroSnapshots.push(
      ...(await prisma.metricSnapshot.findMany({
        where: {
          creatorProfileId: { in: profileIds.slice(i, i + BATCH) },
          platform: "kick",
          followerCount: 0n,
        },
        select: {
          id: true,
          creatorProfileId: true,
          snapshotAt: true,
          followerCount: true,
          extendedMetrics: true,
        },
      })),
    );
  }
  const profilesBefore = await prisma.creatorProfile.findMany({
    where: { id: { in: profileIds } },
    select: { id: true, slug: true, totalFollowers: true },
  });
  if (!existsSync(BACKUP_DIR)) mkdirSync(BACKUP_DIR, { recursive: true });
  const backupPath = `${BACKUP_DIR}/kick-followers-backup-${new Date()
    .toISOString()
    .replace(/[:.]/g, "-")}.json`;
  writeFileSync(
    backupPath,
    JSON.stringify(
      { snapshot, plan, accountsBefore, zeroSnapshots, profilesBefore },
      (_k, v) => (typeof v === "bigint" ? v.toString() : v),
    ),
  );
  log("Backup written", {
    backupPath,
    accounts: accountsBefore.length,
    zeroSnapshots: zeroSnapshots.length,
  });

  // 1. Counts. lastSyncedAt never moves backwards.
  let updated = 0;
  for (let i = 0; i < plan.length; i += BATCH) {
    const chunk = plan.slice(i, i + BATCH);
    const tuples = Prisma.join(
      chunk.map((r) => Prisma.sql`(${r.id}::uuid, ${r.fresh}::bigint)`),
    );
    updated += await prisma.$executeRaw(Prisma.sql`
      UPDATE "PlatformAccount" AS a
      SET "followerCount" = v.reach,
          "lastSyncedAt" = GREATEST(COALESCE(a."lastSyncedAt", ${snapshotAt}), ${snapshotAt})
      FROM (VALUES ${tuples}) AS v(id, reach)
      WHERE a.id = v.id AND a.platform = 'kick'
    `);
  }

  // 2. Old "no reach" points become unknown, then one point per change at
  // the export date (none where one already exists that day).
  let nulled = 0;
  for (let i = 0; i < zeroSnapshots.length; i += BATCH) {
    const res = await prisma.metricSnapshot.updateMany({
      where: {
        id: { in: zeroSnapshots.slice(i, i + BATCH).map((s) => s.id) },
        followerCount: 0n,
      },
      data: { followerCount: null },
    });
    nulled += res.count;
  }
  let snapshots = 0;
  for (let i = 0; i < plan.length; i += BATCH) {
    const chunk = plan.slice(i, i + BATCH);
    const existing = await prisma.metricSnapshot.findMany({
      where: {
        snapshotAt,
        platform: "kick",
        creatorProfileId: { in: chunk.map((r) => r.creatorProfileId) },
      },
      select: { id: true, creatorProfileId: true, followerCount: true },
    });
    const have = new Map(existing.map((s) => [s.creatorProfileId, s]));
    const create = chunk.filter((r) => !have.has(r.creatorProfileId));
    if (create.length > 0) {
      const res = await prisma.metricSnapshot.createMany({
        data: create.map((r) => ({
          creatorProfileId: r.creatorProfileId,
          platform: "kick" as const,
          snapshotAt,
          followerCount: r.fresh,
          extendedMetrics: { SOURCE: SNAPSHOT_SOURCE },
        })),
      });
      snapshots += res.count;
    }
    // A point already there that day with no count takes the count; one
    // with a count is left as it is.
    for (const r of chunk) {
      const point = have.get(r.creatorProfileId);
      if (point && !point.followerCount) {
        await prisma.metricSnapshot.update({
          where: { id: point.id },
          data: { followerCount: r.fresh },
        });
        snapshots += 1;
      }
    }
  }

  // 3. Creator totals.
  let recomputed = 0;
  for (let i = 0; i < profileIds.length; i += BATCH) {
    recomputed += await recomputeCreatorAggregatesMany(
      profileIds.slice(i, i + BATCH),
      { db: prisma },
    );
  }
  log("Done", {
    updated,
    zeroSnapshotsNulled: nulled,
    snapshotsCreated: snapshots,
    profilesRecomputed: recomputed,
  });
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
