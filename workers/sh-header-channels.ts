/**
 * The channel a creator header shows per platform: the one Stream Hatchet's
 * contact lists there, as BI's header does.
 *
 * WHY (BI headers read 2026-12-07 for 100 creators; identity check of
 * 2026-12-05): BI's header lists, per platform, the contact's biggest
 * channel (99 of 100 checked) with the platform's total. Ours lists the
 * profile's own account, and on some creators that is a channel the contact
 * does not hold: asmongold showed Twitch "asmongold" 3,523,324, which Stream
 * Hatchet keeps on a profile with no contact, while the contact's Twitch is
 * zackrawrr (BI 2,805,126), held on a copy merged into the page; charolon
 * showed another influencer's YouTube and Instagram (toguro, 5.4M + 11.2M)
 * with charolon's own on a merged copy; brawl-stars-esports showed
 * DreamHack's TikTok next to @brawlstars (15.4M) on its copy. In the 12-05
 * export: 132 creators live in 30 days with a channel not the contact's, and
 * 455 platform cells where the contact's bigger channel sat on the page's own
 * merged copy (kreekcraft, tubbolive: tubbo 5.24M on a copy, tubbolive 2.05M
 * shown).
 *
 * WHAT, per listed creator, its contact (the one of the newest 7/30/90-day
 * file's creator row, which the page's tiles show, else the contact holding
 * most of its channels) and platform, where the shown channel is not the
 * contact's biggest:
 *  - shown channel in no contact, or in another contact: the contact's
 *    biggest channel becomes the profile's, taken from a merged copy of the
 *    creator or, when we hold it nowhere, added as a link (handle and count
 *    from the export);
 *  - with --include-smaller, also where the shown channel is one of the
 *    contact's smaller ones and the biggest sits on a merged copy;
 *  - the old channel: a tracked one moves to a new hidden copy merged into
 *    the creator (its streams keep counting there, as with merges); a link
 *    row is deleted (it is in no contact, or another person's: left on a
 *    copy, the weekly social-links run would attach that contact's links to
 *    the page again);
 *  - follower readings move with their channel (per profile and platform;
 *    left behind they read as the new channel's history, HasanAbi 2026-12-04);
 *  - otherChannelsFollowerCount = the contact's other channels there (the
 *    export's reach), so the platform total is the contact's, as in BI.
 * Not changed: claimed profiles, OAuth-connected accounts, a contact whose
 * name and channel do not carry the page's slug (squishymuffinz holds the
 * contact of another player, Zoinkgd), a shown channel under another contact
 * with the same name (Stream Hatchet's duplicate contacts: Kick "Ianny" and
 * "ianny"), a contact channel under 1,000 followers next to a bigger shown
 * one (Kick placeholders), and a contact channel on another profile (a split,
 * merged by --merge-split-contacts). Every candidate and its decision goes
 * to <work-dir>/hc-decisions.csv.
 *
 * Dry run by default; --write saves every row it changes (accounts, readings
 * moved or deleted) to <backup-dir>/hc-backup-<time>.json first, and the
 * rows it creates to hc-created-<time>.json after. Needs sp.parquet and
 * contacts.parquet of the export in --work-dir.
 *
 * Usage:
 *   tsx workers/sh-header-channels.ts --work-dir <dir> [--include-smaller] [--slugs a,b]
 *   tsx workers/sh-header-channels.ts --work-dir <dir> --write --export-date 2026-12-05 [--backup-dir <dir>]
 */
import { execFileSync } from "node:child_process";
import {
  closeSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { Prisma, PrismaClient, type Platform } from "@prisma/client";
import { recomputeCreatorAggregatesMany } from "@twitchmetrics/core/creator-aggregates";
import { normalizePlatformUrlForStorage } from "../apps/web/src/lib/platform-profile-url";

const args = process.argv.slice(2);
const argValue = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const WRITE = args.includes("--write");
const INCLUDE_SMALLER = args.includes("--include-smaller");
const WORK = argValue("--work-dir");
if (!WORK) throw new Error("--work-dir is required");
const BACKUP_DIR = argValue("--backup-dir") ?? WORK;
const SLUGS = argValue("--slugs")
  ? new Set(
      argValue("--slugs")!
        .split(",")
        .map((s) => s.trim()),
    )
  : null;
const EXPORT_DATE = argValue("--export-date");
if (WRITE && !/^\d{4}-\d{2}-\d{2}$/.test(EXPORT_DATE ?? ""))
  throw new Error("--write needs --export-date YYYY-MM-DD (the export's day)");

const PLATFORMS = ["twitch", "youtube", "kick", "instagram", "tiktok", "x"];
const LINK_SOURCE = "sh-social";
const LINK_READINGS_SOURCE = "streamhatchet_social_links";
/** Below this, a contact's channel is a placeholder next to a real one. */
const TINY = 1_000;
/** Judged wrong merges in the identity check of 2026-12-05: not promoted. */
const WRONG_MERGES = new Set(["abogamer69", "yngaming", "2oldvolt"]);

// The direct host with one connection, like sh-contact-details.ts: the run
// waits on DuckDB between queries.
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

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !/Server has closed the connection|Can't reach database server|Timed out fetching|connection pool|ECONNRESET/i.test(
          message,
        ) ||
        attempt > 5
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

const json = (data: unknown) =>
  JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

function log(msg: string, data?: unknown) {
  console.log(
    `[${new Date().toISOString()}] [sh-header-channels] ${msg}${data === undefined ? "" : ` ${json(data)}`}`,
  );
}

function duckdb(sql: string) {
  execFileSync("duckdb", ["-c", sql], {
    cwd: WORK,
    stdio: ["ignore", "ignore", "inherit"],
  });
}

/** Rows of a CSV file; quoted fields may hold commas, quotes and line breaks. */
function readCsv(path: string): Record<string, string>[] {
  const text = readFileSync(path, "utf8");
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cur);
      cur = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur);
      cur = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur);
  if (row.some((c) => c !== "")) rows.push(row);
  const header = rows[0] ?? [];
  return rows
    .slice(1)
    .map((cells) =>
      Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""])),
    );
}

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Paged export of a query keyed on a uuid `id` column, to CSV. */
async function exportCsv(
  path: string,
  columns: string[],
  page: (cursor: string | null) => Promise<Record<string, unknown>[]>,
) {
  const fd = openSync(path, "w");
  writeSync(fd, columns.join(","));
  let cursor: string | null = null;
  let n = 0;
  for (;;) {
    const rows = await withRetry(() => page(cursor));
    if (rows.length === 0) break;
    writeSync(
      fd,
      "\n" +
        rows.map((r) => columns.map((c) => csvCell(r[c])).join(",")).join("\n"),
    );
    n += rows.length;
    cursor = String(rows[rows.length - 1]!.id);
  }
  closeSync(fd);
  log("Exported", { path, rows: n });
}

async function exportDb() {
  await exportCsv(
    `${WORK}/hc-accounts.csv`,
    [
      "id",
      "platform",
      "user_id",
      "username",
      "profile_id",
      "canonical",
      "follower_count",
      "source",
      "oauth",
    ],
    (cursor) =>
      prisma.$queryRaw(Prisma.sql`
      SELECT a.id::text AS id, a.platform::text AS platform, a."platformUserId" AS user_id,
             a."platformUsername" AS username, a."creatorProfileId"::text AS profile_id,
             coalesce(p."mergedIntoId", p.id)::text AS canonical, a."followerCount" AS follower_count,
             a."discoverySource" AS source, CASE WHEN a."isOAuthConnected" THEN 't' ELSE 'f' END AS oauth
      FROM "PlatformAccount" a JOIN "CreatorProfile" p ON p.id = a."creatorProfileId"
      ${cursor ? Prisma.sql`WHERE a.id > ${cursor}::uuid` : Prisma.empty}
      ORDER BY a.id LIMIT 50000`),
  );
  await exportCsv(
    `${WORK}/hc-profiles.csv`,
    ["id", "slug", "state", "user_id"],
    (cursor) =>
      prisma.$queryRaw(Prisma.sql`
      SELECT id::text AS id, slug, state::text AS state, "userId"::text AS user_id
      FROM "CreatorProfile"
      WHERE listed AND "mergedIntoId" IS NULL
        ${cursor ? Prisma.sql`AND id > ${cursor}::uuid` : Prisma.empty}
      ORDER BY id LIMIT 50000`),
  );
  await exportCsv(
    `${WORK}/hc-live.csv`,
    ["id", "canonical", "contact_id"],
    (cursor) =>
      prisma.$queryRaw(Prisma.sql`
      SELECT id::text AS id, "creatorProfileId"::text AS canonical, "contactId"::text AS contact_id
      FROM "ShLiveMetric"
      WHERE level = 'creator'
        AND date = (SELECT max(date) FROM "ShLiveMetric" WHERE level = 'creator')
        ${cursor ? Prisma.sql`AND id > ${cursor}::uuid` : Prisma.empty}
      ORDER BY id LIMIT 50000`),
  );
}

function buildPlan() {
  const list = PLATFORMS.map((p) => `'${p}'`).join(", ");
  duckdb(`SET temp_directory = '${WORK}/duckdb-tmp';
    CREATE TEMP TABLE acc AS SELECT * FROM read_csv('${WORK}/hc-accounts.csv', header = true, all_varchar = true);
    CREATE TEMP TABLE prof AS SELECT * FROM read_csv('${WORK}/hc-profiles.csv', header = true, all_varchar = true);
    CREATE TEMP TABLE live AS SELECT DISTINCT canonical, CAST(contact_id AS BIGINT) AS contact_id
      FROM read_csv('${WORK}/hc-live.csv', header = true, all_varchar = true);
    CREATE TEMP TABLE spc AS
      SELECT contact_id, platform, user_id, any_value(username) AS username, any_value(raw_url) AS raw_url, max(reach) AS reach
      FROM read_parquet('${WORK}/sp.parquet') WHERE contact_id IS NOT NULL GROUP BY ALL;
    CREATE TEMP TABLE cn AS SELECT contact_id, any_value(name) AS cname FROM read_parquet('${WORK}/contacts.parquet') GROUP BY 1;
    -- The page's contact: its creator row in the 7/30/90-day file, else the
    -- contact holding most of its channels (then the most followers).
    CREATE TEMP TABLE am AS
      SELECT a.canonical, s.contact_id, count(*) AS n, sum(coalesce(s.reach, 0)) AS r
      FROM acc a JOIN spc s ON s.platform = a.platform AND s.user_id = a.user_id
      WHERE a.canonical IN (SELECT id FROM prof) GROUP BY 1, 2;
    CREATE TEMP TABLE pc AS
      WITH l AS (SELECT * FROM live WHERE canonical IN (SELECT id FROM prof)),
      cand AS (
        SELECT coalesce(l.canonical, am.canonical) AS canonical, coalesce(l.contact_id, am.contact_id) AS contact_id,
               l.contact_id IS NOT NULL AS is_live, coalesce(am.n, 0) AS n, coalesce(am.r, 0) AS r
        FROM l FULL JOIN am ON am.canonical = l.canonical AND am.contact_id = l.contact_id)
      SELECT canonical, arg_max(contact_id, (CASE WHEN is_live THEN 1e15 ELSE 0 END) + n * 1e12 + r) AS contact_id
      FROM cand GROUP BY 1;
    CREATE TEMP TABLE kch AS
      SELECT s.*, row_number() OVER (PARTITION BY contact_id, platform ORDER BY reach DESC NULLS LAST, user_id) AS rk,
             sum(coalesce(reach, 0)) OVER (PARTITION BY contact_id, platform) AS ptotal
      FROM spc s WHERE platform IN (${list}) AND contact_id IN (SELECT contact_id FROM pc);
    COPY (
      SELECT p.id AS canonical, p.slug, p.state, p.user_id AS owner_user, pc.contact_id, cn.cname AS contact_name, b.platform,
        s.id AS shown_acc, s.user_id AS shown_id, s.username AS shown_name, s.follower_count AS shown_count,
        s.source AS shown_source, s.oauth AS shown_oauth,
        EXISTS (SELECT 1 FROM spc x WHERE x.contact_id = pc.contact_id AND x.platform = s.platform AND x.user_id = s.user_id) AS shown_in_contact,
        (SELECT count(*) FROM spc x WHERE x.platform = s.platform AND x.user_id = s.user_id) AS shown_contacts,
        (SELECT string_agg(DISTINCT c2.cname, ' | ') FROM spc x JOIN cn c2 ON c2.contact_id = x.contact_id
           WHERE x.platform = s.platform AND x.user_id = s.user_id) AS shown_contact_names,
        b.user_id AS big_id, b.username AS big_name, b.raw_url AS big_url, b.reach AS big_reach,
        b.ptotal - coalesce(b.reach, 0) AS big_other,
        ba.id AS big_acc, ba.profile_id AS big_profile, ba.canonical AS big_canonical, ba.follower_count AS big_count,
        ba.source AS big_source, ba.oauth AS big_oauth
      FROM prof p JOIN pc ON pc.canonical = p.id
      JOIN kch b ON b.contact_id = pc.contact_id AND b.rk = 1
      JOIN acc s ON s.profile_id = p.id AND s.platform = b.platform
      LEFT JOIN acc ba ON ba.platform = b.platform AND ba.user_id = b.user_id
      LEFT JOIN cn ON cn.contact_id = pc.contact_id
      WHERE s.user_id <> b.user_id
    ) TO '${WORK}/hc-plan.csv' (HEADER);`);
  return readCsv(`${WORK}/hc-plan.csv`);
}

/** Letters and digits of a name, any script. */
const fold = (v: string | null | undefined) =>
  (v ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

/** One name contains the other (whole, 4+ characters), or they are equal. */
function sameName(a: string | null | undefined, b: string | null | undefined) {
  const x = fold(a);
  const y = fold(b);
  if (!x || !y) return false;
  if (x.length < 4 || y.length < 4) return x === y;
  return x.includes(y) || y.includes(x);
}

/** A slug without the suffixes the catalog adds when a name is taken. */
function slugName(slug: string): string | null {
  if (/^(youtube|twitch|kick)-[0-9a-f]{6,}$/.test(slug)) return null;
  return slug.replace(/(-[0-9a-f]{6,})+$/, "").replace(/-\d{1,3}$/, "");
}

type PlanRow = Record<string, string>;
type Decision = PlanRow & { kind: string; where: string; decision: string };

function decide(r: PlanRow): Decision {
  const kind =
    r.shown_in_contact === "true"
      ? "smaller"
      : Number(r.shown_contacts) > 0
        ? "other-contact"
        : "no-contact";
  const where = !r.big_acc
    ? "nowhere"
    : r.big_canonical === r.canonical
      ? "own-copy"
      : "other-profile";
  const name = slugName(r.slug!);
  const shownCount = Number(r.shown_count || 0);
  const bigCount = Number(r.big_count || r.big_reach || 0);
  let decision = "promote";
  if (r.owner_user || r.state === "claimed" || r.state === "premium")
    decision = "skip: claimed";
  else if (r.shown_oauth === "t" || r.big_oauth === "t")
    decision = "skip: OAuth-connected";
  else if (kind === "smaller" && !(INCLUDE_SMALLER && where === "own-copy"))
    decision = "keep: the shown channel is the contact's";
  else if (where === "other-profile")
    decision = "skip: the contact's channel is on another profile";
  else if (WRONG_MERGES.has(r.slug!)) decision = "skip: judged a wrong merge";
  else if (!sameName(name, r.contact_name) && !sameName(name, r.big_name))
    decision = "skip: the contact does not carry the page's name";
  else if (
    kind === "other-contact" &&
    (sameName(r.shown_name, r.big_name) ||
      (r.shown_contact_names ?? "")
        .split(" | ")
        .some((n) => sameName(n, name) || sameName(n, r.contact_name)))
  )
    decision = "skip: shown channel under a same-name contact (SH duplicate)";
  else if (
    r.platform === "kick" &&
    fold(r.shown_name) === fold(r.big_name) &&
    !r.shown_source
  )
    // One Kick channel under two ids (Stream Hatchet's "<id>sh" and Kick's
    // channel id): same handle on the header either way, and the daily
    // import keys on the id we hold (sh-kick-followers.ts moves the count).
    decision = "skip: same Kick channel under another id";
  else if (bigCount < TINY && shownCount > bigCount)
    decision = "skip: the contact's channel is a placeholder";
  return { ...r, kind, where, decision };
}

async function main() {
  await exportDb();
  const plan = buildPlan().filter((r) => !SLUGS || SLUGS.has(r.slug!));
  const decisions = plan.map(decide);
  const columns = [
    "decision",
    "kind",
    "where",
    "slug",
    "platform",
    "shown_name",
    "shown_count",
    "shown_source",
    "shown_contact_names",
    "contact_id",
    "contact_name",
    "big_name",
    "big_reach",
    "big_count",
    "big_other",
    "canonical",
    "shown_acc",
    "big_acc",
  ];
  writeFileSync(
    `${WORK}/hc-decisions.csv`,
    [
      columns.join(","),
      ...decisions.map((d) =>
        columns.map((c) => csvCell((d as PlanRow)[c])).join(","),
      ),
    ].join("\n"),
  );
  const count: Record<string, number> = {};
  for (const d of decisions) {
    const k = `${d.kind} / ${d.where} / ${d.decision}`;
    count[k] = (count[k] ?? 0) + 1;
  }
  const promote = decisions.filter((d) => d.decision === "promote");
  log("Decisions", {
    candidates: decisions.length,
    promote: promote.length,
    creators: new Set(promote.map((d) => d.canonical)).size,
    count,
    file: `${WORK}/hc-decisions.csv`,
  });
  if (!WRITE) {
    log("Dry run — pass --write --export-date <day> to apply");
    return;
  }

  // ── Backup: every row changed, before any change ──────────────────────
  const backup: unknown[] = [];
  for (const d of promote) {
    const platform = d.platform as Platform;
    const shown = await prisma.platformAccount.findUnique({
      where: { id: d.shown_acc! },
    });
    const big = d.big_acc
      ? await prisma.platformAccount.findUnique({ where: { id: d.big_acc } })
      : null;
    const shownReadings = d.shown_source
      ? await prisma.metricSnapshot.findMany({
          where: { creatorProfileId: d.canonical!, platform },
        })
      : await prisma.metricSnapshot.findMany({
          where: { creatorProfileId: d.canonical!, platform },
          select: { id: true },
        });
    const bigReadings = big
      ? await prisma.metricSnapshot.findMany({
          where: { creatorProfileId: big.creatorProfileId, platform },
          select: { id: true },
        })
      : [];
    backup.push({ decision: d, shown, big, shownReadings, bigReadings });
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${BACKUP_DIR}/hc-backup-${stamp}.json`;
  writeFileSync(backupPath, json(backup));
  log("Backup written", { file: backupPath, rows: backup.length });

  const exportDate = new Date(`${EXPORT_DATE}T00:00:00.000Z`);
  const created: {
    slug: string;
    platform: string;
    stubId: string | null;
    accountId: string | null;
  }[] = [];
  const touched = new Set<string>();
  let failed = 0;
  for (const d of promote) {
    const platform = d.platform as Platform;
    const P = d.canonical!;
    const other = Math.max(0, Number(d.big_other || 0));
    try {
      const result = await prisma.$transaction(
        async (tx) => {
          let stubId: string | null = null;
          if (d.shown_source) {
            // A link row: in no contact, or another person's. Its readings
            // are this link's history only.
            await tx.metricSnapshot.deleteMany({
              where: {
                creatorProfileId: P,
                platform,
                extendedMetrics: {
                  path: ["SOURCE"],
                  equals: LINK_READINGS_SOURCE,
                },
              },
            });
            await tx.platformAccount.delete({ where: { id: d.shown_acc! } });
          } else {
            let slug = `${d.slug}-${platform}-${d
              .shown_id!.slice(-8)
              .toLowerCase()
              .replace(/[^a-z0-9]/g, "")}`;
            if (await tx.creatorProfile.findUnique({ where: { slug } }))
              slug = `${slug}-${stamp
                .slice(-8)
                .toLowerCase()
                .replace(/[^a-z0-9]/g, "")}`;
            const stub = await tx.creatorProfile.create({
              data: {
                displayName: d.shown_name || d.shown_id!,
                slug,
                primaryPlatform: platform,
                listed: false,
                catalogSource: "streamhatchet",
                mergedIntoId: P,
              },
              select: { id: true },
            });
            stubId = stub.id;
            await tx.platformAccount.update({
              where: { id: d.shown_acc! },
              data: {
                creatorProfileId: stub.id,
                otherChannelsFollowerCount: null,
              },
            });
            await tx.metricSnapshot.updateMany({
              where: { creatorProfileId: P, platform },
              data: { creatorProfileId: stub.id },
            });
          }
          let accountId: string | null = null;
          if (d.big_acc) {
            await tx.metricSnapshot.updateMany({
              where: { creatorProfileId: d.big_profile!, platform },
              data: { creatorProfileId: P },
            });
            // Its own count stays: a tracked one is fresher than the export.
            // An empty one takes the export's: accounts on merged copies are
            // not refreshed (107 of 335 on 2026-12-07, @pinkfong 85.5M among
            // them, showed only their other channels).
            await tx.platformAccount.update({
              where: { id: d.big_acc },
              data: {
                creatorProfileId: P,
                otherChannelsFollowerCount: other > 0 ? BigInt(other) : null,
                ...(!d.big_count && d.big_reach
                  ? {
                      followerCount: BigInt(d.big_reach),
                      lastSyncedAt: exportDate,
                    }
                  : {}),
              },
            });
          } else {
            const account = await tx.platformAccount.create({
              data: {
                creatorProfileId: P,
                platform,
                platformUserId: d.big_id!,
                platformUsername: d.big_name || d.big_id!,
                platformUrl: normalizePlatformUrlForStorage(
                  platform,
                  d.big_url || null,
                ),
                followerCount: d.big_reach ? BigInt(d.big_reach) : null,
                otherChannelsFollowerCount: other > 0 ? BigInt(other) : null,
                isOAuthConnected: false,
                discoverySource: LINK_SOURCE,
                lastSyncedAt: exportDate,
              },
              select: { id: true },
            });
            accountId = account.id;
          }
          return { stubId, accountId };
        },
        { timeout: 120_000 },
      );
      created.push({ slug: d.slug!, platform, ...result });
      touched.add(P);
      if (result.stubId) touched.add(result.stubId);
      if (d.big_profile && d.big_profile !== P) touched.add(d.big_profile);
    } catch (error) {
      failed++;
      log("Failed", {
        slug: d.slug,
        platform,
        error:
          error instanceof Error ? error.message.slice(0, 300) : String(error),
      });
    }
  }
  writeFileSync(`${BACKUP_DIR}/hc-created-${stamp}.json`, json(created));
  const ids = [...touched];
  for (let i = 0; i < ids.length; i += 1000) {
    await recomputeCreatorAggregatesMany(ids.slice(i, i + 1000), {
      db: prisma,
    });
  }
  log("Done", {
    promoted: created.length,
    failed,
    stubsCreated: created.filter((c) => c.stubId).length,
    linksCreated: created.filter((c) => c.accountId).length,
    created: `${BACKUP_DIR}/hc-created-${stamp}.json`,
  });
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
