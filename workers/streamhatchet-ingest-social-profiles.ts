/**
 * StreamHatchet "social profiles" ingestion — the GROUND-TRUTH identity + enrichment feed.
 *
 * Source: the daily Parquet export SH drops in
 *   s3://streamhatchet-social-profiles-data/PostgreSQL-export/<snapshot>/partner_evaluator/
 * with two tables:
 *   - public.social_profiles : one row per social profile (twitch.tv/ibai, a
 *     youtube channel, a kick channel …). Key columns we use:
 *        type       -> platform ('TwitchProfile'|'YoutubeProfile'|'KickProfile'|…)
 *        user_id    -> the platform NATIVE id  == our PlatformAccount.platformUserId
 *        contact_id -> FK to contacts.id (nullable) == the creator this profile belongs to
 *   - public.contacts : one row per creator (name, country, gender, demographics, scores…)
 *
 * What this does (per snapshot):
 *   1. DuckDB streams social_profiles straight from S3 (KMS-decrypted via our
 *      creds), filtered to twitch/youtube/kick + non-empty user_id, projected to
 *      SAFE columns only (NEVER the OAuth token/secret/refresh_token columns).
 *   2. Exports our PlatformAccount(platform, platformUserId, creatorProfileId) to CSV.
 *   3. Joins the two: profiles whose user_id matches one of ours reveal which SH
 *      `contact_id`s touch our catalog; we then pull ALL sibling profiles of those
 *      contacts (the cross-platform group).
 *   4. Applies the group:
 *        - If ≥2 of OUR CreatorProfiles share a contact_id, they are the SAME
 *          creator → merge them under one canonical profile via the reversible
 *          IdentityLink merge (signal="contact_id", confidence 1.0). This is the
 *          authoritative replacement for the heuristic resolver.ts.
 *        - Enrich the surviving/only profile from the contacts row (country,
 *          gender, age, bio) — only filling EMPTY fields, and NEVER touching a
 *          claimed/premium/owned profile.
 *
 * Dry-run by default. Pass --write to mutate. Safe to re-run (merge is idempotent;
 * enrichment only fills blanks).
 *
 * Usage:
 *   pnpm worker:streamhatchet-social                         # dry run, latest daily snapshot
 *   pnpm worker:streamhatchet-social -- --sample             # dry run, first parquet part only (fast dev)
 *   pnpm worker:streamhatchet-social -- --snapshot sh-snapshot-export-2026-07-14-test --sample
 *   pnpm worker:streamhatchet-social -- --write --limit 500  # apply, capped to 500 contact groups
 *   pnpm worker:streamhatchet-social -- --write --skip-extract # resume: reuse local parquets, skip the S3 re-scan
 *
 *   pnpm worker:streamhatchet-social -- --social-links           # dry run: attach IG/TikTok/X/YouTube/Twitch/Kick links
 *   pnpm worker:streamhatchet-social -- --social-links --write   # apply link-only social accounts
 *
 *   pnpm worker:sh-refresh-followers                             # dry run: follower freshness sweep
 *   pnpm worker:sh-refresh-followers -- --write                  # apply refreshed counts
 *
 *   pnpm worker:sh-demographics                                  # dry run: audience demographics
 *   pnpm worker:sh-demographics -- --write                       # upsert AudienceDemographics rows
 *
 * --refresh-followers is the RECURRING freshness mode (run weekly): joins the
 * latest daily export's reach against the twitch/youtube/kick accounts the API
 * tier crons never touch (SH-catalog, unclaimed, no OAuth), updates changed
 * followerCounts, stamps lastSyncedAt on every match ("verified as of"), and
 * accrues one follower MetricSnapshot per changed account per export date so
 * catalog creators build real follower history over time. Only needs the
 * social_profiles extract (contacts is skipped). Re-running --social-links
 * against a fresh snapshot is the matching refresh for IG/TikTok/X links.
 *
 * --demographics is the RECURRING audience-demographics mode (run monthly):
 * reads the public.contact_demographics table (DemographicsPro reports of a
 * creator's SOCIAL audience — DP never profiles Twitch/Kick), keeps only the
 * trustworthy rows (provider demographics_pro + success + full report, latest
 * row per profile), joins social_profile_id -> contact -> our canonical
 * creator, zero-fills the bucket vocabularies (absent key = zero, per the SH
 * consumer guide), and upserts one AudienceDemographics row per
 * (creator, network). Full-replacement source + keyed upsert = the first run
 * IS the backfill and every re-run is the refresh.
 *
 *   pnpm worker:streamhatchet-social -- --merge-split-contacts           # dry run: plan only
 *   pnpm worker:streamhatchet-social -- --merge-split-contacts --write   # merge + re-link
 *
 * --merge-split-contacts is the RECURRING one-creator-one-page mode (weekly,
 * after --social-links): every contact whose channels, on any platform, sit
 * on 2+ of our canonical profiles is merged onto one, with guards against
 * contacts that hold someone else's account. See mergeSplitContacts().
 *
 * --social-links ends by removing link-only accounts whose channel is in no
 * contact of the export any more (removeLinksGoneFromExport). Alone, against
 * an export already in --work-dir:
 *   pnpm worker:streamhatchet-social -- --remove-gone-links --snapshot <name> [--backup <file>] [--write]
 *
 * Flags: --write --sample --snapshot <name> --limit <n> --work-dir <path>
 *        --aws-profile <name> --bio-max-len <n> --skip-extract --social-links
 *        --refresh-followers --demographics --merge-split-contacts
 *        --remove-gone-links --backup <file> --pairs-file <csv>
 *
 * NOTE: --social-links needs a FRESH extract (all 6 platforms). Don't combine it
 * with --skip-extract against a parquet extracted before social platforms existed.
 */

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { Prisma, prisma, type Platform } from "@twitchmetrics/database";
import {
  ClaimLockedError,
  followerEvidence,
  isClaimLocked,
  mergeProfiles,
  pickCanonical,
} from "../apps/web/src/server/services/identity/merge";
import { recomputeCreatorAggregatesMany } from "@twitchmetrics/core/creator-aggregates";
import { canonicalProfileId } from "../apps/web/src/server/services/identity/canonical-profile";
import { normalizePlatformUrlForStorage } from "../apps/web/src/lib/platform-profile-url";
import {
  assignContactChannels,
  otherChannelsFollowers,
  type OtherChannelAssignments,
} from "../apps/web/src/server/services/streamhatchet/other-channels";
import {
  findStrangers,
  handlesOverlap,
} from "../apps/web/src/server/services/streamhatchet/contact-strangers";

const args = process.argv.slice(2);
const BUCKET = "streamhatchet-social-profiles-data";
const EXPORT_PREFIX = "PostgreSQL-export";
const TABLE_SUBPATH = "partner_evaluator";

// SH social_profiles.type -> our Platform enum.
const TYPE_TO_PLATFORM: Record<string, Platform> = {
  TwitchProfile: "twitch",
  YoutubeProfile: "youtube",
  KickProfile: "kick",
  InstagramProfile: "instagram",
  TiktokProfile: "tiktok",
  TwitterProfile: "x",
};
const SP_TYPES = Object.keys(TYPE_TO_PLATFORM);

// Streaming platforms we hold metric-tracked accounts for — these drive the
// merge/enrich flow. The rest are link-only socials attached (handle + follower
// count) to already-matched creators via --social-links, marked discoverySource.
// YouTube joined in 2026-11: the catalog only holds YouTube channels that
// stream, so a Twitch streamer's video channel (xQc's @xqcow, 2.51M) was
// missing although Stream Hatchet's contact links it and BI shows it. A
// creator who already has a YouTube account keeps it (never touched).
//
// Twitch and Kick joined 2026-12-06: the catalog only holds channels seen in
// the session files, so a contact's Twitch channel that has not streamed
// since was missing from the page and the header total while BI counts it
// (sxb's shongxbong 1.74M, wilbur's wilbursoot 4.28M, egoistpati 81.8K;
// 5,574 listed creators with a 1K+ one). A link row also makes the daily
// import attach the channel's streams here, should it stream again. Only
// channels of STREAMING_LINK_MIN followers or a STREAMING_LINK_SHARE of the
// contact's largest account: Stream Hatchet files near-empty Kick
// placeholders under big contacts (kaicenatliv 171, live-caseoh 71).
const SOCIAL_LINK_PLATFORMS: Platform[] = [
  "instagram",
  "tiktok",
  "x",
  "youtube",
  "twitch",
  "kick",
];
const STREAMING_LINK_PLATFORMS = new Set<string>(["twitch", "kick"]);
const STREAMING_LINK_MIN = 1_000;
const STREAMING_LINK_SHARE = 0.1;
const DISCOVERY_SOURCE = "sh-social";

type Config = {
  snapshot: string | null; // explicit snapshot folder, else latest daily
  write: boolean;
  sample: boolean; // read only the first parquet part per table (fast dev)
  limit: number | null; // cap contact groups in the apply phase
  workDir: string;
  // Named AWS profile for S3/KMS access, or null to use ambient env
  // credentials (AWS_ACCESS_KEY_ID/…) — the CI path, where no profile exists.
  awsProfile: string | null;
  bioMaxLen: number;
  // Reuse the sp.parquet / contacts.parquet already in workDir instead of
  // re-scanning ~50GB from S3 — for cheaply resuming an interrupted run. The
  // PlatformAccount export + join + apply still re-run (they're fast + idempotent).
  skipExtract: boolean;
  // Attach-social-links mode: skip merge/enrich; instead attach IG/TikTok/X
  // link-only PlatformAccounts (handle + follower count) to already-matched
  // creators. Needs a fresh (6-platform) extract — do NOT pass --skip-extract
  // against a parquet that was extracted before social platforms were included.
  socialLinks: boolean;
  // With --social-links: also delete links attached on an earlier run that
  // the wrong-grouping test now rejects. Off by default, because the test
  // also rejects some genuine accounts under another handle; review
  // rejected-links.csv (attached_before = yes) first.
  removeRejectedLinks: boolean;
  // Only remove the links whose channel left every contact of the export
  // (the last step of --social-links), against --work-dir's sp.parquet.
  removeGoneLinks: boolean;
  // Limit the merge+enrich or --social-links run to these Stream Hatchet
  // contact ids (comma separated). The merge mode is hard to undo and some
  // contacts group unrelated creators, so merge a reviewed list, not all.
  contactIds: Set<number> | null;
  // Recurring freshness mode: refresh twitch/youtube/kick followerCounts from
  // the export's reach for accounts the API tier crons never touch.
  refreshFollowers: boolean;
  // Audience-demographics mode: upsert AudienceDemographics rows from the
  // contact_demographics table (DemographicsPro social-audience estimates).
  demographics: boolean;
  // One-creator-one-page mode: merge profiles that share a contact.
  mergeSplitContacts: boolean;
  // Where --merge-split-contacts writes its backup (merged pairs with their
  // IdentityLink ids, rows re-pointed). Default: in the work dir.
  backupPath: string | null;
  // With --merge-split-contacts: merge the pairs of this CSV instead of the
  // contacts of the export (Kick channels held twice, see readKickPairs).
  pairsFile: string | null;
};

function argValue(name: string): string | undefined {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
}

function parsePositiveInt(v: string | undefined, fallback: number): number {
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseConfig(): Config {
  return {
    snapshot: argValue("--snapshot") ?? null,
    write: args.includes("--write"),
    sample: args.includes("--sample"),
    limit: argValue("--limit")
      ? parsePositiveInt(argValue("--limit"), 0) || null
      : null,
    workDir: argValue("--work-dir") ?? "/tmp/sh-social",
    // Explicit flag wins; otherwise prefer env credentials when present
    // (CI runners), else the local named profile.
    awsProfile:
      argValue("--aws-profile") ??
      (process.env.AWS_ACCESS_KEY_ID ? null : "streamhatchet-readonly"),
    bioMaxLen: parsePositiveInt(argValue("--bio-max-len"), 500),
    skipExtract: args.includes("--skip-extract"),
    socialLinks: args.includes("--social-links"),
    removeRejectedLinks: args.includes("--remove-rejected-links"),
    removeGoneLinks: args.includes("--remove-gone-links"),
    contactIds: argValue("--contact-ids")
      ? new Set(
          (argValue("--contact-ids") as string)
            .split(",")
            .map((v) => Number.parseInt(v.trim(), 10))
            .filter((v) => Number.isFinite(v)),
        )
      : null,
    refreshFollowers: args.includes("--refresh-followers"),
    demographics: args.includes("--demographics"),
    mergeSplitContacts: args.includes("--merge-split-contacts"),
    backupPath: argValue("--backup") ?? null,
    pairsFile: argValue("--pairs-file") ?? null,
  };
}

function log(
  level: "info" | "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
) {
  const ts = new Date().toISOString();
  const extra = data
    ? ` ${JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`
    : "";
  console[level](`[${ts}] [sh-social-ingest] ${message}${extra}`);
}

function awsEnv(profile: string | null): NodeJS.ProcessEnv {
  return profile ? { ...process.env, AWS_PROFILE: profile } : process.env;
}

function aws(argv: string[], profile: string | null): string {
  return execFileSync("aws", argv, {
    env: awsEnv(profile),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

function duckdb(sql: string, profile: string | null): string {
  return execFileSync("duckdb", ["-c", sql], {
    env: awsEnv(profile),
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
}

/** Run a single-value query and return the raw scalar (no ASCII-box framing). */
function duckdbScalar(sql: string, profile: string | null): string {
  return execFileSync("duckdb", ["-noheader", "-csv", "-c", sql], {
    env: awsEnv(profile),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

// Without a named profile, credential_chain falls through to env credentials.
const S3_SETUP = (profile: string | null) =>
  `INSTALL httpfs; LOAD httpfs; SET s3_region='us-east-1';
   CREATE SECRET (TYPE s3, PROVIDER credential_chain${profile ? `, PROFILE '${profile}'` : ""});`;

/** Phase 0 — pick the snapshot folder (explicit, or the latest daily that has both tables). */
function resolveSnapshot(config: Config): string {
  if (config.snapshot) return config.snapshot;
  const out = aws(
    ["s3", "ls", `s3://${BUCKET}/${EXPORT_PREFIX}/`],
    config.awsProfile,
  );
  const folders = out
    .split("\n")
    .map((l) => l.trim().match(/PRE (sh-snapshot-export-[^/]+)\//)?.[1])
    .filter((x): x is string => Boolean(x))
    // recurring daily folders only — skip -test / -manual one-offs
    .filter((name) => /^sh-snapshot-export-\d{4}-\d{2}-\d{2}$/.test(name))
    .sort();
  const latest = folders.at(-1);
  if (!latest) {
    throw new Error(
      "No daily snapshot folder found (looked for sh-snapshot-export-YYYY-MM-DD). Pass --snapshot explicitly.",
    );
  }
  return latest;
}

function tableGlob(snapshot: string, table: string, sample: boolean): string {
  const base = `s3://${BUCKET}/${EXPORT_PREFIX}/${snapshot}/${TABLE_SUBPATH}/public.${table}`;
  // Real runs read every part; --sample reads only the first part per table.
  return sample ? `${base}/**/part-00000-*.parquet` : `${base}/**/*.parquet`;
}

/** Phase 1a — filtered, SAFE-columns-only extract of social_profiles to a local parquet. */
function extractSocialProfiles(config: Config, snapshot: string): void {
  const glob = tableGlob(snapshot, "social_profiles", config.sample);
  const typeList = SP_TYPES.map((t) => `'${t}'`).join(",");
  // Derive the type->platform CASE from the map so it can't drift out of sync.
  const platformCase = `CASE type ${SP_TYPES.map(
    (t) => `WHEN '${t}' THEN '${TYPE_TO_PLATFORM[t]}'`,
  ).join(" ")} END`;
  const sql = `${S3_SETUP(config.awsProfile)}
    COPY (
      SELECT
        TRY_CAST(id AS BIGINT)              AS id,
        TRY_CAST(contact_id AS BIGINT)      AS contact_id,
        type,
        ${platformCase}                      AS platform,
        CAST(user_id AS VARCHAR)             AS user_id,
        CAST(username AS VARCHAR)            AS username,
        CAST(raw_url AS VARCHAR)             AS raw_url,
        TRY_CAST(reach AS BIGINT)            AS reach,
        verified_profile
      FROM read_parquet('${glob}')
      WHERE type IN (${typeList})
        AND user_id IS NOT NULL AND user_id <> ''
    ) TO '${config.workDir}/sp.parquet' (FORMAT parquet);`;
  duckdb(sql, config.awsProfile);
  const rows = duckdbScalar(
    `SELECT count(*) FROM read_parquet('${config.workDir}/sp.parquet');`,
    config.awsProfile,
  );
  log("info", "Extracted social_profiles (safe cols)", {
    rows: Number(rows),
    sample: config.sample,
  });
}

/** Phase 1b — SAFE-columns-only extract of contacts to a local parquet. */
function extractContacts(config: Config, snapshot: string): void {
  const glob = tableGlob(snapshot, "contacts", config.sample);
  const sql = `${S3_SETUP(config.awsProfile)}
    COPY (
      SELECT
        TRY_CAST(id AS BIGINT)              AS contact_id,
        CAST(name AS VARCHAR)               AS name,
        CAST(country AS VARCHAR)            AS country,
        CAST(gender AS VARCHAR)             AS gender,
        CAST(lang AS VARCHAR)               AS lang,
        TRY_CAST(birth_year AS INTEGER)     AS birth_year,
        CAST(description AS VARCHAR)         AS bio,
        CAST(audience_age AS VARCHAR)       AS audience_age,
        CAST(audience_country AS VARCHAR)   AS audience_country,
        CAST(audience_gender AS VARCHAR)    AS audience_gender,
        TRY_CAST(influence_score AS DOUBLE) AS influence_score
      FROM read_parquet('${glob}')
    ) TO '${config.workDir}/contacts.parquet' (FORMAT parquet);`;
  duckdb(sql, config.awsProfile);
  log("info", "Extracted contacts (safe cols)");
}

/**
 * Phase 2 — export our PlatformAccount rows for the 3 platforms to CSV for the
 * join. Accounts left on merge redirect stubs are attributed to their canonical
 * creator so one Stream Hatchet contact does not look falsely ambiguous.
 */
async function exportOurAccounts(config: Config): Promise<number> {
  const path = `${config.workDir}/accounts.csv`;
  const platforms: Platform[] = ["twitch", "youtube", "kick"];
  const pageSize = 50_000;
  let cursor: string | null = null;
  let total = 0;
  // link_only: an account this job attached itself (--social-links), which
  // the wrong-grouping test must not take for the creator's own channel.
  // via_merge: an account sitting on a merged-away profile, shown here under
  // the profile it was merged into.
  const lines: string[] = [
    "platform,user_id,creator_profile_id,link_only,via_merge",
  ];
  for (;;) {
    const rows: {
      id: string;
      platform: Platform;
      platformUserId: string;
      discoverySource: string | null;
      isOAuthConnected: boolean;
      creatorProfile: {
        id: string;
        mergedIntoId: string | null;
      };
    }[] = await prisma.platformAccount.findMany({
      where: { platform: { in: platforms } },
      select: {
        id: true,
        platform: true,
        platformUserId: true,
        discoverySource: true,
        isOAuthConnected: true,
        creatorProfile: {
          select: {
            id: true,
            mergedIntoId: true,
          },
        },
      },
      orderBy: { id: "asc" },
      take: pageSize,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (rows.length === 0) break;
    for (const r of rows) {
      // user_id is an opaque platform id; escape only the (rare) comma/quote.
      const uid = /[",]/.test(r.platformUserId)
        ? `"${r.platformUserId.replace(/"/g, '""')}"`
        : r.platformUserId;
      lines.push(
        `${r.platform},${uid},${canonicalProfileId(r.creatorProfile)},${
          r.discoverySource === DISCOVERY_SOURCE && !r.isOAuthConnected ? 1 : 0
        },${r.creatorProfile.mergedIntoId ? 1 : 0}`,
      );
    }
    total += rows.length;
    cursor = rows[rows.length - 1]!.id;
    if (rows.length < pageSize) break;
  }
  writeFileSync(path, lines.join("\n"));
  log("info", "Exported our PlatformAccounts", { rows: total });
  return total;
}

// Shape matching PROFILE_SELECT in merge.ts, so pickCanonical/mergeProfiles
// accept these structurally (the type itself is module-private there).
type LiveProfile = {
  id: string;
  state: string;
  userId: string | null;
  totalFollowers: bigint;
  lastStreamAt: Date | null;
  listed: boolean;
  mergedIntoId: string | null;
  platformAccounts: {
    id: string;
    platform: Platform;
    platformUserId: string;
    followerCount: bigint | null;
    subscriberCount: bigint | null;
    discoverySource: string | null;
  }[];
};

/**
 * A file's lines, split on "\n" only. node:readline also breaks lines at
 * U+2028/U+2029, and Stream Hatchet bios contain them (676 in the 2026-11-09
 * export), so a plan.json line was cut in half: "Unterminated string in JSON".
 * Streams chunk by chunk, so files over Node's ~512MB string cap still work.
 */
async function* readLines(path: string): AsyncGenerator<string> {
  let rest = "";
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    const parts = (rest + (chunk as string)).split("\n");
    rest = parts.pop() ?? "";
    for (const part of parts)
      yield part.endsWith("\r") ? part.slice(0, -1) : part;
  }
  if (rest) yield rest;
}

type PlanMember = {
  platform: string;
  user_id: string;
  username: string | null;
  raw_url: string | null;
  in_catalog: boolean;
  /** Ours, but only as a link attached by --social-links. */
  link_only: boolean;
  /** Ours through a merged-away profile, not on the creator's own. */
  via_merge: boolean;
  creator_profile_id: string | null;
  reach: number | null;
};
type PlanGroup = {
  contact_id: number;
  members: PlanMember[];
  name: string | null;
  country: string | null;
  gender: string | null;
  birth_year: number | null;
  bio: string | null;
};

/** Phase 3 — DuckDB join → plan.json (one row per contact that touches our catalog). */
async function buildPlan(config: Config): Promise<PlanGroup[]> {
  const path = `${config.workDir}/plan.json`;
  const sql = `
    CREATE TEMP TABLE acc AS
      SELECT platform, CAST(user_id AS VARCHAR) AS user_id, creator_profile_id,
             (link_only = '1') AS link_only, (via_merge = '1') AS via_merge
      FROM read_csv('${config.workDir}/accounts.csv', header=true, all_varchar=true);
    CREATE TEMP TABLE sp AS
      SELECT * FROM read_parquet('${config.workDir}/sp.parquet');

    -- contacts that have at least one profile matching one of OUR accounts
    CREATE TEMP TABLE coi AS
      SELECT DISTINCT sp.contact_id
      FROM sp JOIN acc ON acc.platform = sp.platform AND acc.user_id = sp.user_id
      WHERE sp.contact_id IS NOT NULL;

    -- every sibling profile of those contacts, tagged with our profile id when known
    CREATE TEMP TABLE members AS
      SELECT sp.contact_id, sp.platform, sp.user_id, sp.username, sp.raw_url, sp.reach,
             acc.creator_profile_id, COALESCE(acc.link_only, false) AS link_only,
             COALESCE(acc.via_merge, false) AS via_merge
      FROM sp JOIN coi USING (contact_id)
      LEFT JOIN acc ON acc.platform = sp.platform AND acc.user_id = sp.user_id;

    COPY (
      SELECT
        g.contact_id,
        g.members,
        c.name, c.country, c.gender, c.birth_year, c.bio
      FROM (
        SELECT contact_id,
          list(struct_pack(
            platform := platform,
            user_id := user_id,
            username := username,
            raw_url := raw_url,
            in_catalog := (creator_profile_id IS NOT NULL),
            link_only := link_only,
            via_merge := via_merge,
            creator_profile_id := creator_profile_id,
            reach := reach
          )) AS members
        FROM members
        GROUP BY contact_id
      ) g
      LEFT JOIN read_parquet('${config.workDir}/contacts.parquet') c USING (contact_id)
    ) TO '${path}' (FORMAT json);`; // newline-delimited (one contact per line)
  duckdb(sql, config.awsProfile);

  // Stream-parse line by line: with 6 platforms plan.json can exceed Node's
  // ~512MB single-string cap, so we never read the whole file into one string.
  const plan: PlanGroup[] = [];
  let mergeable = 0;
  for await (const line of readLines(path)) {
    if (!line.trim()) continue;
    const g = JSON.parse(line) as PlanGroup;
    plan.push(g);
    const owners = new Set(
      g.members
        .filter((m) => m.in_catalog && m.creator_profile_id)
        .map((m) => m.creator_profile_id),
    );
    if (owners.size >= 2) mergeable++;
  }
  log("info", "Built ingestion plan", {
    contactsTouchingCatalog: plan.length,
    contactsNeedingMerge: mergeable,
  });
  return plan;
}

function ageFromBirthYear(birthYear: number | null): number | null {
  if (!birthYear) return null;
  const age = new Date().getUTCFullYear() - birthYear;
  return age >= 13 && age <= 100 ? age : null;
}

type EnrichData = {
  country?: string;
  gender?: string;
  age?: number;
  bio?: string;
};

// The columns the enrichment pass reads per profile (matches the select below).
type EnrichProfileRow = {
  id: string;
  state: string;
  userId: string | null;
  mergedIntoId: string | null;
  country: string | null;
  gender: string | null;
  age: number | null;
  bio: string | null;
};

/**
 * Which EMPTY enrichment fields to fill from the contact — PURE (no DB) so the
 * apply phase can batch-read profiles and compute fills in memory instead of one
 * round-trip per contact. Only ever fills blanks; never overwrites existing data.
 */
function computeEnrichment(
  p: {
    country: string | null;
    gender: string | null;
    age: number | null;
    bio: string | null;
  },
  group: PlanGroup,
  config: Config,
): EnrichData {
  const data: EnrichData = {};
  if (!p.country && group.country?.trim())
    data.country = group.country.trim().slice(0, 100);
  if (!p.gender && group.gender?.trim())
    data.gender = group.gender.trim().toLowerCase().slice(0, 32);
  if (p.age == null) {
    const age = ageFromBirthYear(group.birth_year);
    if (age != null) data.age = age;
  }
  if (!p.bio && group.bio?.trim())
    data.bio = group.bio.trim().slice(0, config.bioMaxLen);
  return data;
}

/** Run `fn` over `items` with bounded concurrency (latency-bound work needs parallelism). */
async function runLimited<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let idx = 0;
  const worker = async () => {
    while (idx < items.length) {
      const item = items[idx++]!;
      await fn(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker),
  );
}

// The apply phase is latency-bound over ~776k contacts, so read profiles in
// chunks (one findMany per chunk) instead of one findUnique per group, and run
// enrichment writes with bounded concurrency. This is the difference between a
// couple of minutes and a full day.
const READ_CHUNK = 1000;
const WRITE_CONCURRENCY = 20;
// Merges are latency-bound (~8 round-trips each) and touch DISJOINT profiles
// (a solo profile maps to exactly one contact), so they parallelize safely.
// Kept well under Prisma's default pool so we never starve connections.
const MERGE_CONCURRENCY = 8;
const MERGE_MAX_RETRIES = 5;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Neon periodically recycles connections ("Server has closed the connection")
// and a contended transaction can exceed its timeout — both transient. Since a
// merge is idempotent, retrying on a fresh connection recovers it instead of
// skipping (which is what left stragglers to mop up before).
function isRetryableDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Server has closed the connection|Transaction already closed|Can't reach database server|Timed out fetching a new connection|connection pool|ECONNRESET|Response from the Engine was empty/i.test(
    msg,
  );
}

/** Retry any idempotent DB op on transient Neon connection/timeout errors. */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = MERGE_MAX_RETRIES,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!isRetryableDbError(e) || attempt > maxRetries) throw e;
      await sleep(1000 * attempt);
    }
  }
}

/**
 * Strip NUL + control chars Postgres text can't store (the source of the
 * "unexpected end of hex escape" write failures), trim, and cap length.
 */
function sanitizeText(
  s: string | null | undefined,
  max: number,
): string | null {
  if (!s) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = s.replace(/[\x00-\x1F\x7F]/g, "").trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

/** mergeProfiles with retry on transient Neon connection/timeout errors. */
async function mergeWithRetry(
  contactId: number,
  canonicalId: string,
  otherId: string,
  decidedBy = "sh-social-ingest",
  link?: { signal: "handle_match"; evidence: Record<string, unknown> },
): Promise<Awaited<ReturnType<typeof mergeProfiles>>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await mergeProfiles({
        canonicalId,
        otherId,
        signal: link?.signal ?? "contact_id",
        confidence: 1,
        decidedBy,
        evidence: link?.evidence ?? {
          contactId,
          source: "streamhatchet-social-profiles",
        },
      });
    } catch (e) {
      if (!isRetryableDbError(e) || attempt > MERGE_MAX_RETRIES) throw e;
      await sleep(1000 * attempt);
    }
  }
}

type ResolvedGroup = { group: PlanGroup; ourProfileIds: string[] };

/** Phase 4 — apply merges + enrichment (batched reads, bounded-concurrency writes). */
async function applyPlan(plan: PlanGroup[], config: Config): Promise<void> {
  const groups = config.limit ? plan.slice(0, config.limit) : plan;

  // Resolve each group's distinct in-catalog profile ids up front (pure, no DB).
  const resolved: ResolvedGroup[] = [];
  for (const group of groups) {
    const ourProfileIds = [
      ...new Set(
        group.members
          .filter((m) => m.in_catalog && m.creator_profile_id)
          .map((m) => m.creator_profile_id as string),
      ),
    ];
    if (ourProfileIds.length > 0) resolved.push({ group, ourProfileIds });
  }
  const mergeGroups = resolved.filter((r) => r.ourProfileIds.length >= 2);
  const singleGroups = resolved.filter((r) => r.ourProfileIds.length === 1);

  let mergedPairs = 0;
  let claimLockedSkips = 0;
  let groupErrors = 0;

  // ---- PHASE 1: MERGES (only groups with >=2 of our profiles) ----
  // Batch-read every profile these groups touch, then decide + merge in memory.
  // Contact groups are disjoint (a solo profile maps to exactly one contact), so
  // this snapshot stays valid across the phase even as merges mutate other rows.
  const mergeIds = [...new Set(mergeGroups.flatMap((r) => r.ourProfileIds))];
  const profById = new Map<string, LiveProfile>();
  for (let i = 0; i < mergeIds.length; i += READ_CHUNK) {
    const profs: LiveProfile[] = await prisma.creatorProfile.findMany({
      where: { id: { in: mergeIds.slice(i, i + READ_CHUNK) } },
      select: {
        id: true,
        state: true,
        userId: true,
        totalFollowers: true,
        lastStreamAt: true,
        listed: true,
        mergedIntoId: true,
        platformAccounts: {
          select: {
            id: true,
            platform: true,
            platformUserId: true,
            followerCount: true,
            subscriberCount: true,
            discoverySource: true,
          },
        },
      },
    });
    for (const p of profs) profById.set(p.id, p);
  }

  // Groups still needing enrichment after their (possible) merge.
  const enrichTargets: { group: PlanGroup; canonicalId: string }[] = [];
  let mergeProcessed = 0;

  // Run the disjoint merge groups with bounded concurrency (sequential was ~8
  // round-trips × one-at-a-time = hours; parallelism turns it into ~an hour).
  await runLimited(
    mergeGroups,
    MERGE_CONCURRENCY,
    async ({ group, ourProfileIds }) => {
      try {
        const live = ourProfileIds
          .map((id) => profById.get(id))
          .filter((p): p is LiveProfile => p != null && !p.mergedIntoId);
        if (live.length === 0) return; // all already-merged stubs — nothing to do
        let canonical = live[0]!;
        for (let i = 1; i < live.length; i++) {
          canonical = pickCanonical(canonical, live[i]!).canonical;
        }
        const canonicalId = canonical.id;
        for (const other of live) {
          if (other.id === canonicalId) continue;
          if (!config.write) {
            mergedPairs++;
            continue;
          }
          try {
            const res = await mergeWithRetry(
              group.contact_id,
              canonicalId,
              other.id,
            );
            if (res.merged) mergedPairs++;
          } catch (err) {
            // Two claimed profiles for one contact: keep both, don't abort.
            if (err instanceof ClaimLockedError) claimLockedSkips++;
            else throw err;
          }
        }
        enrichTargets.push({ group, canonicalId });
      } catch (err) {
        groupErrors++;
        log("error", "Merge group failed — skipping", {
          contactId: group.contact_id,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (++mergeProcessed % 2000 === 0) {
          log("info", "Merge progress", {
            processed: mergeProcessed,
            total: mergeGroups.length,
            mergedPairs,
            groupErrors,
          });
        }
      }
    },
  );
  log("info", "Merge phase complete", {
    write: config.write,
    mergeGroups: mergeGroups.length,
    mergedPairs,
    claimLockedSkips,
    groupErrors,
  });

  // Single-profile groups need no merge — enrich their one profile directly.
  for (const { group, ourProfileIds } of singleGroups) {
    enrichTargets.push({ group, canonicalId: ourProfileIds[0]! });
  }

  // ---- PHASE 2: ENRICHMENT (chunked reads, bounded-concurrency writes) ----
  let enrichedProfiles = 0;
  let enrichedFields = 0;
  let updateErrors = 0;
  let processed = 0;

  for (let i = 0; i < enrichTargets.length; i += READ_CHUNK) {
    const chunk = enrichTargets.slice(i, i + READ_CHUNK);
    try {
      const ids = [...new Set(chunk.map((c) => c.canonicalId))];
      const profs: EnrichProfileRow[] = await prisma.creatorProfile.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          state: true,
          userId: true,
          mergedIntoId: true,
          country: true,
          gender: true,
          age: true,
          bio: true,
        },
      });
      const byId = new Map(profs.map((p) => [p.id, p]));

      const updates: { id: string; data: EnrichData }[] = [];
      for (const { group, canonicalId } of chunk) {
        const p = byId.get(canonicalId);
        // never enrich a missing profile, a merged redirect stub, or a claimed one
        if (!p || p.mergedIntoId || isClaimLocked(p)) continue;
        const data = computeEnrichment(p, group, config);
        const fieldCount = Object.keys(data).length;
        if (fieldCount === 0) continue;
        enrichedProfiles++;
        enrichedFields += fieldCount;
        if (config.write) updates.push({ id: canonicalId, data });
      }

      if (config.write && updates.length > 0) {
        await runLimited(updates, WRITE_CONCURRENCY, async (u) => {
          try {
            await prisma.creatorProfile.update({
              where: { id: u.id },
              data: u.data,
            });
          } catch (err) {
            updateErrors++;
            if (updateErrors <= 10) {
              log("error", "Enrich update failed", {
                id: u.id,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        });
      }
    } catch (err) {
      // A whole chunk's read failed (e.g. dropped connection); skip + continue.
      // Idempotent, so a re-run picks these up.
      groupErrors += chunk.length;
      log("error", "Enrich chunk failed — skipping", {
        from: i,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    processed += chunk.length;
    log("info", "Enrich progress", {
      processed,
      total: enrichTargets.length,
      enrichedProfiles,
      updateErrors,
    });
  }

  log("info", "Apply complete", {
    write: config.write,
    contactsTouchingCatalog: resolved.length,
    mergeGroups: mergeGroups.length,
    mergedPairs,
    claimLockedSkips,
    enrichedProfiles,
    enrichedFields,
    groupErrors,
    updateErrors,
  });
}

type SocialLink = {
  platform: Platform;
  user_id: string;
  username: string | null;
  raw_url: string | null;
  reach: number | null;
};
type AttachTarget = {
  canonicalId: string;
  /** Empty for a profile that only takes part in the other-channels pass. */
  links: SocialLink[];
};
type SocialAccountCreate = {
  creatorProfileId: string;
  platform: Platform;
  platformUserId: string;
  platformUsername: string;
  platformUrl: string | null;
  followerCount: bigint | null;
  isOAuthConnected: boolean;
  discoverySource: string;
  lastSyncedAt: Date;
};

/**
 * With --remove-rejected-links: takes off links this job attached on an
 * earlier run and now rejects as another person's, with the follower history it wrote for them. Only
 * link-only rows of this job; a tracked or OAuth account is never touched.
 * Totals of the profiles concerned are recomputed.
 */
async function removeStaleLinks(
  links: {
    creatorProfileId: string;
    platform: Platform;
    platformUserId: string;
  }[],
  config: Config,
): Promise<void> {
  if (!config.write || !config.removeRejectedLinks || links.length === 0)
    return;
  let removed = 0;
  const profileIds = new Set<string>();
  for (const link of links) {
    const where = {
      creatorProfileId: link.creatorProfileId,
      platform: link.platform,
      platformUserId: link.platformUserId,
      discoverySource: DISCOVERY_SOURCE,
      isOAuthConnected: false,
    };
    const res = await withRetry<{ count: number }>(() =>
      prisma.platformAccount.deleteMany({ where }),
    );
    if (res.count === 0) continue;
    removed += res.count;
    profileIds.add(link.creatorProfileId);
    await withRetry(() =>
      prisma.metricSnapshot.deleteMany({
        where: {
          creatorProfileId: link.creatorProfileId,
          platform: link.platform,
          extendedMetrics: {
            path: ["SOURCE"],
            equals: SOCIAL_LINKS_SNAPSHOT_SOURCE,
          },
        },
      }),
    );
  }
  const ids = [...profileIds];
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    await withRetry(() =>
      recomputeCreatorAggregatesMany(ids.slice(i, i + READ_CHUNK)),
    );
  }
  log("info", "Links attached before and now rejected: removed", { removed });
}

/** Above this share of all link rows, the export looks cut short: remove none. */
const GONE_LINKS_MAX_SHARE = 0.02;

/**
 * Link-only accounts whose channel is in no contact of the export any more,
 * with the follower readings this job wrote for them.
 *
 * WHY (identity check of 2026-12-05): the weekly run refreshes a link while
 * the creator's contact still lists a channel on that platform, and left it
 * in place forever once the contact dropped it. BI lists only the contact's
 * channels, so these inflated our header totals: 1,372 links on listed
 * creators in the 2026-12-05 export (frei-gilson-som-do-monte-oficial's
 * TikTok freigilson_ 407,700, windah-basudara's clip account
 * windahbasudara_klip 25,000; 785 last copied 2026-09-01). A channel filed
 * under another contact stays (Stream Hatchet's duplicate contacts: telefe's
 * TikTok sits under its Gran Hermano contact).
 *
 * Runs after the links are refreshed, so a link moved to the contact's new
 * channel is kept. Only on a full run (not --sample, --limit or
 * --contact-ids), and not when more than GONE_LINKS_MAX_SHARE of all links
 * would go. With --write, every removed row and reading is saved first
 * (--backup, else <work-dir>/links-gone-backup-<time>.json).
 */
async function removeLinksGoneFromExport(config: Config): Promise<void> {
  if (config.sample || config.limit || config.contactIds) {
    log("info", "Links gone from the export: not checked on a partial run");
    return;
  }
  const linksPath = `${config.workDir}/link-accounts.csv`;
  const lines = ["id,platform,user_id"];
  let cursor: string | null = null;
  for (;;) {
    const after: string | null = cursor;
    const rows: { id: string; platform: Platform; platformUserId: string }[] =
      await withRetry(() =>
        prisma.platformAccount.findMany({
          where: { discoverySource: DISCOVERY_SOURCE, isOAuthConnected: false },
          select: { id: true, platform: true, platformUserId: true },
          orderBy: { id: "asc" },
          take: 50_000,
          ...(after ? { skip: 1, cursor: { id: after } } : {}),
        }),
      );
    if (rows.length === 0) break;
    for (const r of rows) {
      lines.push(
        `${r.id},${r.platform},"${r.platformUserId.replace(/"/g, '""').replace(/[\r\n]/g, " ")}"`,
      );
    }
    cursor = rows[rows.length - 1]!.id;
    if (rows.length < 50_000) break;
  }
  writeFileSync(linksPath, lines.join("\n"));
  const total = lines.length - 1;
  const gonePath = `${config.workDir}/links-gone.csv`;
  duckdb(
    `SET temp_directory = '${config.workDir}/duckdb-tmp';
    COPY (
      SELECT l.id FROM read_csv('${linksPath}', header = true, all_varchar = true) l
      WHERE NOT EXISTS (
        SELECT 1 FROM read_parquet('${config.workDir}/sp.parquet') s
        WHERE s.contact_id IS NOT NULL AND s.platform = l.platform AND s.user_id = l.user_id)
    ) TO '${gonePath}' (HEADER);`,
    config.awsProfile,
  );
  const goneIds = readFileSync(gonePath, "utf8")
    .split("\n")
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean);
  if (goneIds.length > GONE_LINKS_MAX_SHARE * total) {
    log("warn", "Links gone from the export: too many, none removed", {
      links: total,
      gone: goneIds.length,
    });
    return;
  }
  const gone: Prisma.PlatformAccountGetPayload<object>[] = [];
  for (let i = 0; i < goneIds.length; i += READ_CHUNK) {
    const ids = goneIds.slice(i, i + READ_CHUNK);
    gone.push(
      ...(await withRetry(() =>
        prisma.platformAccount.findMany({ where: { id: { in: ids } } }),
      )),
    );
  }
  const readingsWhere = (rows: typeof gone) => ({
    OR: rows.map((r) => ({
      creatorProfileId: r.creatorProfileId,
      platform: r.platform,
    })),
    extendedMetrics: {
      path: ["SOURCE"],
      equals: SOCIAL_LINKS_SNAPSHOT_SOURCE,
    },
  });
  const byPlatform: Record<string, number> = {};
  for (const r of gone)
    byPlatform[r.platform] = (byPlatform[r.platform] ?? 0) + 1;
  log("info", "Links gone from the export", {
    links: total,
    gone: gone.length,
    byPlatform,
    examples: gone
      .slice(0, 10)
      .map((r) => `${r.platform} ${r.platformUsername} (${r.followerCount})`),
    file: gonePath,
  });
  if (!config.write || gone.length === 0) return;

  const readings: Prisma.MetricSnapshotGetPayload<object>[] = [];
  for (let i = 0; i < gone.length; i += 500) {
    readings.push(
      ...(await withRetry(() =>
        prisma.metricSnapshot.findMany({
          where: readingsWhere(gone.slice(i, i + 500)),
        }),
      )),
    );
  }
  const backupPath =
    config.backupPath ??
    `${config.workDir}/links-gone-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(
    backupPath,
    JSON.stringify({ accounts: gone, readings }, (_k, v) =>
      typeof v === "bigint" ? v.toString() : v,
    ),
  );
  let removed = 0;
  let readingsRemoved = 0;
  for (let i = 0; i < gone.length; i += 500) {
    const batch = gone.slice(i, i + 500);
    const [r, a] = await withRetry(() =>
      prisma.$transaction([
        prisma.metricSnapshot.deleteMany({ where: readingsWhere(batch) }),
        prisma.platformAccount.deleteMany({
          where: {
            id: { in: batch.map((b) => b.id) },
            discoverySource: DISCOVERY_SOURCE,
            isOAuthConnected: false,
          },
        }),
      ]),
    );
    readingsRemoved += r.count;
    removed += a.count;
  }
  const profileIds = [...new Set(gone.map((r) => r.creatorProfileId))];
  for (let i = 0; i < profileIds.length; i += READ_CHUNK) {
    await withRetry(() =>
      recomputeCreatorAggregatesMany(profileIds.slice(i, i + READ_CHUNK)),
    );
  }
  log("info", "Links gone from the export: removed", {
    removed,
    readingsRemoved,
    profiles: profileIds.length,
    backup: backupPath,
  });
}

function reachToBigInt(reach: number | null): bigint | null {
  if (reach == null || !Number.isFinite(reach)) return null;
  return BigInt(Math.max(0, Math.trunc(reach)));
}

/**
 * Phase 4b (--social-links) — attach IG/TikTok/X/YouTube (and, for a channel
 * of some size, Twitch/Kick) link-only PlatformAccounts to
 * already-matched creators. For each contact touching our catalog, take its best
 * (highest-reach) social profile per platform and upsert it onto the canonical
 * creator as a link-only account (handle + follower count, discoverySource set).
 * Never touches a real OAuth/tracked account. Idempotent (refreshes on re-run).
 *
 * Follower history: after the writes, every link account this export wrote
 * gets a MetricSnapshot at the export date when its count changed or it has
 * no social follower history yet (seeds the series). Totals count link-only
 * accounts and other channels, so each chunk ends with an aggregate recompute.
 *
 * Other channels (otherChannelsFollowerCount) cover every contact, also one
 * that maps to several of our profiles: see services/streamhatchet/
 * other-channels.ts for who gets them. Links stay limited to contacts with a
 * single profile. Every changed value is listed in
 * <work-dir>/other-channels-changes.csv, on a dry run too.
 */
async function attachSocialLinks(
  plan: PlanGroup[],
  config: Config,
  snapshot: string,
): Promise<void> {
  const groups = config.limit ? plan.slice(0, config.limit) : plan;
  const socialSet = new Set<string>(SOCIAL_LINK_PLATFORMS);
  // Stamp with the export's as-of date so the UI can say how fresh a
  // link-only follower count actually is.
  const syncedAt = snapshotExportDate(snapshot);

  // Resolve each contact to its single canonical creator + best link per platform.
  const targets: AttachTarget[] = [];
  const otherChannels: OtherChannelAssignments = new Map();
  const sharedContactProfiles = new Set<string>();
  const rejectedLinks: string[] = [
    "contact_id,creator_profile_id,own_channels,own_largest,rule,platform,rejected_handle,rejected_followers,attached_before",
  ];
  const staleLinks: {
    creatorProfileId: string;
    platform: Platform;
    platformUserId: string;
  }[] = [];
  for (const group of groups) {
    // Stream Hatchet sometimes groups a stranger's accounts with a creator
    // (contact-strangers.ts). They are left out of the links and of the
    // other-channels total alike.
    const { strangers, reason, ownMax } = findStrangers(
      group.members.map((m) => ({
        platform: m.platform,
        username: m.username,
        reach: m.reach,
        tracked: m.in_catalog && !m.link_only && !m.via_merge,
        member: m,
      })),
      group.name,
    );
    const strangerMembers = new Set(strangers.map((s) => s.member));
    const members = group.members.filter((m) => !strangerMembers.has(m));
    assignContactChannels(
      otherChannels,
      members.map((m) => ({
        platform: m.platform,
        userId: m.user_id,
        reach: m.reach,
        creatorProfileId:
          m.in_catalog && m.creator_profile_id ? m.creator_profile_id : null,
      })),
    );
    const canonicalIds = [
      ...new Set(
        members
          .filter((m) => m.in_catalog && m.creator_profile_id)
          .map((m) => m.creator_profile_id as string),
      ),
    ];
    if (reason) {
      const ownHandles = group.members
        .filter((m) => m.in_catalog && !m.link_only && !m.via_merge)
        .map((m) => m.username ?? "")
        .join(" / ");
      for (const m of strangerMembers) {
        rejectedLinks.push(
          [
            group.contact_id,
            canonicalIds.join(" / "),
            ownHandles,
            ownMax,
            reason,
            m.platform,
            m.username ?? "",
            m.reach ?? "",
            m.link_only ? "yes" : "",
          ]
            .map((v) => `"${String(v).replace(/"/g, '""')}"`)
            .join(","),
        );
        // A link attached before this test existed comes off the profile.
        if (m.link_only && m.creator_profile_id && m.user_id) {
          staleLinks.push({
            creatorProfileId: m.creator_profile_id,
            platform: m.platform as Platform,
            platformUserId: m.user_id,
          });
        }
      }
    }
    // Post-merge, a contact maps to exactly one canonical. If not (a merge was
    // skipped), don't guess which creator owns the socials: no links, only
    // the other-channels pass below.
    if (canonicalIds.length !== 1) {
      for (const id of canonicalIds) sharedContactProfiles.add(id);
      continue;
    }
    const canonicalId = canonicalIds[0]!;

    const bestByPlatform = new Map<string, SocialLink>();
    const contactMax = Math.max(0, ...members.map((m) => m.reach ?? 0));
    for (const m of members) {
      if (!socialSet.has(m.platform) || !m.user_id) continue;
      if (STREAMING_LINK_PLATFORMS.has(m.platform)) {
        const reach = m.reach ?? 0;
        if (
          reach <= 0 ||
          (reach < STREAMING_LINK_MIN &&
            reach < STREAMING_LINK_SHARE * contactMax)
        )
          continue;
      }
      const prev = bestByPlatform.get(m.platform);
      if (!prev || (m.reach ?? 0) > (prev.reach ?? 0)) {
        bestByPlatform.set(m.platform, {
          platform: m.platform as Platform,
          user_id: m.user_id,
          username: m.username,
          raw_url: m.raw_url,
          reach: m.reach,
        });
      }
    }
    targets.push({
      canonicalId,
      links: [...bestByPlatform.values()],
    });
  }
  const rejectedPath = `${config.workDir}/rejected-links.csv`;
  writeFileSync(rejectedPath, rejectedLinks.join("\n"));
  log("info", "Accounts rejected as another person's", {
    accounts: rejectedLinks.length - 1,
    attachedBefore: staleLinks.length,
    file: rejectedPath,
  });
  await removeStaleLinks(staleLinks, config);
  const linkTargetIds = new Set(targets.map((t) => t.canonicalId));
  let otherChannelsOnlyProfiles = 0;
  for (const canonicalId of sharedContactProfiles) {
    if (linkTargetIds.has(canonicalId)) continue;
    targets.push({ canonicalId, links: [] });
    otherChannelsOnlyProfiles++;
  }

  log("info", "Social-link targets resolved", {
    contactsWithLinks: targets.length - otherChannelsOnlyProfiles,
    otherChannelsOnlyProfiles,
    totalLinks: targets.reduce((n, t) => n + t.links.length, 0),
  });

  let created = 0;
  let updated = 0;
  let skippedExisting = 0;
  let skippedFresher = 0;
  let errors = 0;
  let processed = 0;
  let snapshotsPlanned = 0;
  let snapshotsCreated = 0;
  let youtubeLinksPlanned = 0;
  let streamingLinksPlanned = 0;
  let otherChannelsChanged = 0;
  let otherChannelsSet = 0;
  const otherChannelsChanges: string[] = [
    "creator_profile_id,platform,username,followers,other_before,other_after",
  ];

  for (let i = 0; i < targets.length; i += READ_CHUNK) {
    const chunk = targets.slice(i, i + READ_CHUNK);
    try {
      const canonIds = chunk.map((t) => t.canonicalId);
      // What these creators already have on the social platforms (so we never
      // clobber a real OAuth-connected account, and refresh our own links).
      const existing: {
        creatorProfileId: string;
        platform: Platform;
        platformUserId: string;
        discoverySource: string | null;
        followerCount: bigint | null;
        lastSyncedAt: Date | null;
      }[] = await withRetry(() =>
        prisma.platformAccount.findMany({
          where: {
            creatorProfileId: { in: canonIds },
            platform: { in: SOCIAL_LINK_PLATFORMS },
          },
          select: {
            creatorProfileId: true,
            platform: true,
            platformUserId: true,
            discoverySource: true,
            followerCount: true,
            lastSyncedAt: true,
          },
        }),
      );
      const key = (cid: string, p: string) => `${cid}:${p}`;
      const existingSource = new Map<string, string | null>();
      // Pre-write counts of our own link accounts, to detect changes below.
      const previousCount = new Map<string, bigint | null>();
      // Link accounts checked after this export, by channel. The daily YouTube
      // sweep reads linked YouTube channels from the API since 2026-12-06
      // (one-n-only-tv: export 156,000, YouTube 392,000), and this weekly run
      // put the export's older figure back over it. Same rule as
      // refresh-followers: an older export never replaces a newer check.
      const checkedAfterExport = new Map<string, string>();
      for (const e of existing) {
        existingSource.set(
          key(e.creatorProfileId, e.platform),
          e.discoverySource,
        );
        if (e.discoverySource === DISCOVERY_SOURCE) {
          previousCount.set(
            key(e.creatorProfileId, e.platform),
            e.followerCount,
          );
          if (e.lastSyncedAt && e.lastSyncedAt > syncedAt) {
            checkedAfterExport.set(
              key(e.creatorProfileId, e.platform),
              e.platformUserId,
            );
          }
        }
      }

      const toCreate: SocialAccountCreate[] = [];
      const toUpdate: { canonicalId: string; link: SocialLink }[] = [];
      for (const t of chunk) {
        for (const link of t.links) {
          const k = key(t.canonicalId, link.platform);
          if (!existingSource.has(k)) {
            toCreate.push({
              creatorProfileId: t.canonicalId,
              platform: link.platform,
              platformUserId: link.user_id,
              platformUsername:
                sanitizeText(link.username, 200) ?? link.user_id,
              platformUrl: normalizePlatformUrlForStorage(
                link.platform,
                sanitizeText(link.raw_url, 500),
              ),
              followerCount: reachToBigInt(link.reach),
              isOAuthConnected: false,
              discoverySource: DISCOVERY_SOURCE,
              lastSyncedAt: syncedAt,
            });
          } else if (existingSource.get(k) === DISCOVERY_SOURCE) {
            // Same channel, checked after the export: keep the newer count.
            if (checkedAfterExport.get(k) === link.user_id) {
              skippedFresher++;
              continue;
            }
            toUpdate.push({ canonicalId: t.canonicalId, link });
          } else {
            skippedExisting++; // real OAuth/tracked account — never touch
          }
        }
      }

      youtubeLinksPlanned += toCreate.filter(
        (c) => c.platform === "youtube",
      ).length;
      streamingLinksPlanned += toCreate.filter((c) =>
        STREAMING_LINK_PLATFORMS.has(c.platform),
      ).length;

      // Other channels per platform, on every account these creators hold
      // (tracked ones included: only this column is written, never the
      // polled followerCount). Computed before the link writes, so a link
      // created in this chunk is picked up on the next monthly run.
      const accounts = await withRetry(() =>
        prisma.platformAccount.findMany({
          where: { creatorProfileId: { in: canonIds } },
          select: {
            id: true,
            creatorProfileId: true,
            platform: true,
            platformUserId: true,
            platformUsername: true,
            followerCount: true,
            otherChannelsFollowerCount: true,
          },
        }),
      );
      // Links about to be created count as held, so their siblings are known.
      const pendingLinks = toCreate.map((c) => ({
        id: null as string | null,
        creatorProfileId: c.creatorProfileId,
        platform: c.platform,
        platformUserId: c.platformUserId,
        platformUsername: c.platformUsername,
        followerCount: c.followerCount,
        otherChannelsFollowerCount: null as bigint | null,
      }));
      const otherUpdates: {
        id: string | null;
        creatorProfileId: string;
        platform: Platform;
        value: bigint | null;
      }[] = [];
      for (const a of [...accounts, ...pendingLinks]) {
        const value = otherChannelsFollowers(
          otherChannels,
          a.creatorProfileId,
          a.platform,
          a.platformUserId,
        );
        if (value !== a.otherChannelsFollowerCount) {
          otherChannelsChanges.push(
            [
              a.creatorProfileId,
              a.platform,
              `"${a.platformUsername.replace(/"/g, '""')}"`,
              a.followerCount ?? "",
              a.otherChannelsFollowerCount ?? "",
              value ?? "",
            ].join(","),
          );
          otherUpdates.push({
            id: a.id,
            creatorProfileId: a.creatorProfileId,
            platform: a.platform,
            value,
          });
        }
      }
      otherChannelsChanged += otherUpdates.length;
      otherChannelsSet += otherUpdates.filter((u) => u.value !== null).length;

      if (!config.write) {
        created += toCreate.length;
        updated += toUpdate.length;
        // Estimate only: ignores the "no history yet" seeding rule.
        snapshotsPlanned +=
          toCreate.filter(
            (c) =>
              c.followerCount !== null &&
              !STREAMING_LINK_PLATFORMS.has(c.platform),
          ).length +
          toUpdate.filter((u) => {
            const next = reachToBigInt(u.link.reach);
            return (
              next !== null &&
              previousCount.get(key(u.canonicalId, u.link.platform)) !== next
            );
          }).length;
      } else {
        if (toCreate.length > 0) {
          // skipDuplicates absorbs the global @@unique([platform, platformUserId])
          // (a social user_id already linked to a different creator).
          const res = await withRetry<{ count: number }>(() =>
            prisma.platformAccount.createMany({
              data: toCreate,
              skipDuplicates: true,
            }),
          );
          created += res.count;
        }
        if (toUpdate.length > 0) {
          await runLimited(toUpdate, WRITE_CONCURRENCY, async (u) => {
            try {
              await withRetry(() =>
                prisma.platformAccount.update({
                  where: {
                    creatorProfileId_platform: {
                      creatorProfileId: u.canonicalId,
                      platform: u.link.platform,
                    },
                  },
                  data: {
                    platformUserId: u.link.user_id,
                    platformUsername:
                      sanitizeText(u.link.username, 200) ?? u.link.user_id,
                    platformUrl: normalizePlatformUrlForStorage(
                      u.link.platform,
                      sanitizeText(u.link.raw_url, 500),
                    ),
                    followerCount: reachToBigInt(u.link.reach),
                    lastSyncedAt: syncedAt,
                  },
                }),
              );
              updated++;
            } catch (err) {
              errors++;
              if (errors <= 10)
                log("error", "Social-link update failed", {
                  canonicalId: u.canonicalId,
                  platform: u.link.platform,
                  error: err instanceof Error ? err.message : String(err),
                });
            }
          });
        }

        // Re-read what this export actually wrote (createMany may have
        // skipped rows owned by another creator) and accrue history.
        const written = await withRetry(() =>
          prisma.platformAccount.findMany({
            where: {
              creatorProfileId: { in: canonIds },
              platform: { in: SOCIAL_LINK_PLATFORMS },
              discoverySource: DISCOVERY_SOURCE,
              lastSyncedAt: syncedAt,
              followerCount: { not: null },
            },
            select: {
              creatorProfileId: true,
              platform: true,
              followerCount: true,
            },
          }),
        );
        if (written.length > 0) {
          const withHistory = await withRetry(() =>
            prisma.metricSnapshot.findMany({
              where: {
                creatorProfileId: {
                  in: [...new Set(written.map((w) => w.creatorProfileId))],
                },
                platform: { in: SOCIAL_LINK_PLATFORMS },
                followerCount: { not: null },
              },
              distinct: ["creatorProfileId", "platform"],
              select: { creatorProfileId: true, platform: true },
            }),
          );
          const hasHistory = new Set(
            withHistory.map((h) => key(h.creatorProfileId, h.platform)),
          );
          // Twitch and Kick links get no export-dated points: a channel's
          // history comes from the daily file when it streams, and the
          // export's figure is months old (lulu_panzona 913 against 6,311).
          const toAccrue = written.filter((w) => {
            if (STREAMING_LINK_PLATFORMS.has(w.platform)) return false;
            const k = key(w.creatorProfileId, w.platform);
            return (
              previousCount.get(k) !== w.followerCount || !hasHistory.has(k)
            );
          });
          snapshotsPlanned += toAccrue.length;
          snapshotsCreated += await accrueFollowerSnapshots(
            toAccrue.map((w) => ({
              creatorProfileId: w.creatorProfileId,
              platform: w.platform,
              followerCount: w.followerCount!,
            })),
            syncedAt,
            SOCIAL_LINKS_SNAPSHOT_SOURCE,
          );
        }
        // Other channels: by (creator, platform), which also reaches the
        // links created above.
        for (let j = 0; j < otherUpdates.length; j += UPDATE_BATCH) {
          const batch = otherUpdates.slice(j, j + UPDATE_BATCH);
          const tuples = Prisma.join(
            batch.map(
              (u) =>
                Prisma.sql`(${u.creatorProfileId}::uuid, ${u.platform}::"Platform", ${u.value === null ? null : u.value.toString()}::bigint)`,
            ),
          );
          await withRetry(() =>
            prisma.$executeRaw(Prisma.sql`
              UPDATE "PlatformAccount" AS a
              SET "otherChannelsFollowerCount" = v.other
              FROM (VALUES ${tuples}) AS v(cid, platform, other)
              WHERE a."creatorProfileId" = v.cid AND a.platform = v.platform
            `),
          );
        }
        // totalFollowers adds up link-only accounts and other channels too
        // (creator-aggregates.ts), so refresh it for every creator here.
        await withRetry(() => recomputeCreatorAggregatesMany(canonIds));
      }
    } catch (err) {
      errors += chunk.length;
      log("error", "Social-link chunk failed — skipping", {
        from: i,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    processed += chunk.length;
    log("info", "Social-link progress", {
      processed,
      total: targets.length,
      created,
      updated,
      skippedExisting,
      skippedFresher,
      errors,
      snapshotsPlanned,
      snapshotsCreated,
      youtubeLinksPlanned,
      streamingLinksPlanned,
      otherChannelsChanged,
    });
  }

  const changesPath = `${config.workDir}/other-channels-changes.csv`;
  writeFileSync(changesPath, otherChannelsChanges.join("\n"));

  log("info", "Social-link attach complete", {
    write: config.write,
    contactsWithLinks: targets.length - otherChannelsOnlyProfiles,
    otherChannelsOnlyProfiles,
    otherChannelsChangesFile: changesPath,
    created,
    updated,
    skippedExisting,
    skippedFresher,
    errors,
    snapshotsPlanned,
    snapshotsCreated,
    youtubeLinksPlanned,
    streamingLinksPlanned,
    otherChannelsChanged,
    otherChannelsSet,
  });
}

// ─── Refresh-followers mode ──────────────────────────────────────────────────
//
// The recurring complement to the one-time catalog build: every SH daily export
// carries a fresh `reach` per profile, so a weekly sweep keeps the ~1M
// SH-catalog twitch/youtube/kick follower counts honest. Scope is strictly the
// accounts the API tier crons never touch — SH-catalog, unclaimed, no user, no
// OAuth anywhere on the profile — so the two supply lines can never fight over
// the same row. Changed counts also accrue one MetricSnapshot per account per
// export date (deterministic timestamp → idempotent re-runs), which is what
// eventually lights up follower history and growth for catalog creators.

const REFRESH_PLATFORMS: Platform[] = ["twitch", "youtube", "kick"];
const REFRESH_SNAPSHOT_SOURCE = "streamhatchet_social_profiles";
const SOCIAL_LINKS_SNAPSHOT_SOURCE = "streamhatchet_social_links";
const UPDATE_BATCH = 1000;
const TOUCH_BATCH = 5000;
/** Twitch channels live this recently get their count from the daily file. */
const TWITCH_FILE_DAYS = 35;

/** The export folder name carries the data's as-of date — stamp with that, not now. */
function snapshotExportDate(snapshot: string): Date {
  const m = snapshot.match(/(\d{4}-\d{2}-\d{2})/);
  if (m) return new Date(`${m[1]}T00:00:00.000Z`);
  log("warn", "Snapshot name has no date — stamping freshness with now", {
    snapshot,
  });
  return new Date();
}

/** Phase R2 — export the refresh-eligible accounts (the API crons' complement). */
async function exportRefreshAccounts(config: Config): Promise<number> {
  const path = `${config.workDir}/refresh-accounts.csv`;
  const pageSize = 50_000;
  let cursor: string | null = null;
  let total = 0;
  const lines: string[] = [
    "id,platform,user_id,creator_profile_id,follower_count",
  ];
  for (;;) {
    const rows: {
      id: string;
      platform: Platform;
      platformUserId: string;
      creatorProfileId: string;
      followerCount: bigint | null;
    }[] = await prisma.platformAccount.findMany({
      where: {
        discoverySource: null,
        OR: [
          {
            platform: { in: REFRESH_PLATFORMS },
            isOAuthConnected: false,
            creatorProfile: {
              catalogSource: "streamhatchet",
              state: { notIn: ["claimed", "premium"] },
              userId: null,
              mergedIntoId: null,
              platformAccounts: { none: { isOAuthConnected: true } },
            },
          },
          // Every Kick account, whatever the profile's origin: no Kick API
          // gives follower counts (OAuth included) and /live's run stale, so
          // this export is the only Kick source. Before 2026-11, 2,407 listed
          // non-catalog profiles (xQc among them) had no or months-old counts.
          { platform: "kick", creatorProfile: { mergedIntoId: null } },
        ],
      },
      select: {
        id: true,
        platform: true,
        platformUserId: true,
        creatorProfileId: true,
        followerCount: true,
      },
      orderBy: { id: "asc" },
      take: pageSize,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (rows.length === 0) break;
    for (const r of rows) {
      const uid = /[",]/.test(r.platformUserId)
        ? `"${r.platformUserId.replace(/"/g, '""')}"`
        : r.platformUserId;
      lines.push(
        `${r.id},${r.platform},${uid},${r.creatorProfileId},${r.followerCount?.toString() ?? ""}`,
      );
    }
    total += rows.length;
    cursor = rows[rows.length - 1]!.id;
    if (rows.length < pageSize) break;
  }
  writeFileSync(path, lines.join("\n"));
  log("info", "Exported refresh-eligible accounts", { rows: total });
  return total;
}

type RefreshRow = {
  accountId: string;
  creatorProfileId: string;
  platform: Platform;
  reach: string; // bigint-as-string, straight into a ::bigint cast
  current: string | null;
};

/** Phase R3 — DuckDB join of export reach against our eligible accounts. */
async function buildRefreshPlan(
  config: Config,
): Promise<{ changed: RefreshRow[]; unchangedIds: string[] }> {
  const planPath = `${config.workDir}/refresh-plan.csv`;
  const platformList = REFRESH_PLATFORMS.map((p) => `'${p}'`).join(",");
  duckdb(
    `COPY (
      WITH sp AS (
        SELECT platform, user_id, MAX(reach) AS reach
        FROM read_parquet('${config.workDir}/sp.parquet')
        WHERE platform IN (${platformList})
          AND reach IS NOT NULL AND reach >= 0
          -- Kick reach 0 is "not known" (52,668 of 52,726 "<user id>sh"
          -- profiles, 2026-12-06), and workers/sh-kick-followers.ts fills
          -- those channels from their channel-id profile: never write 0 back.
          AND NOT (platform = 'kick' AND reach = 0)
        GROUP BY platform, user_id
      )
      SELECT a.id AS account_id, a.creator_profile_id, a.platform,
             sp.reach AS reach, a.follower_count AS current_count
      FROM read_csv('${config.workDir}/refresh-accounts.csv', header=true, all_varchar=true) a
      JOIN sp ON sp.platform = a.platform AND sp.user_id = a.user_id
    ) TO '${planPath}' (FORMAT csv, HEADER);`,
    config.awsProfile,
  );

  const changed: RefreshRow[] = [];
  const unchangedIds: string[] = [];
  let header = true;
  for await (const line of readLines(planPath)) {
    if (header) {
      header = false;
      continue;
    }
    if (!line.trim()) continue;
    // All five output columns are comma-free (uuids, platform, digits).
    const parts = line.split(",");
    if (parts.length < 5) continue;
    const [accountId, creatorProfileId, platform, reach, current] = parts as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (!/^\d+$/.test(reach)) continue;
    if (current !== "" && BigInt(current) === BigInt(reach)) {
      unchangedIds.push(accountId);
    } else {
      changed.push({
        accountId,
        creatorProfileId,
        platform: platform as Platform,
        reach,
        current: current === "" ? null : current,
      });
    }
  }
  return { changed, unchangedIds };
}

/**
 * Follower history — at most one snapshot per (creator, platform) per
 * snapshotAt. Callers pass a deterministic snapshotAt (the export date), so
 * the existence check makes re-runs idempotent (MetricSnapshot has no unique
 * key). Callers decide WHICH accounts deserve a point. Returns rows created.
 */
async function accrueFollowerSnapshots(
  rows: {
    creatorProfileId: string;
    platform: Platform;
    followerCount: bigint;
  }[],
  snapshotAt: Date,
  source: string,
): Promise<number> {
  let created = 0;
  for (let i = 0; i < rows.length; i += UPDATE_BATCH) {
    const chunk = rows.slice(i, i + UPDATE_BATCH);
    const existing = await withRetry(() =>
      prisma.metricSnapshot.findMany({
        where: {
          snapshotAt,
          creatorProfileId: { in: chunk.map((r) => r.creatorProfileId) },
          platform: { in: [...new Set(chunk.map((r) => r.platform))] },
        },
        select: { creatorProfileId: true, platform: true },
      }),
    );
    const seen = new Set(
      existing.map((s) => `${s.creatorProfileId}:${s.platform}`),
    );
    const data = chunk
      .filter((r) => !seen.has(`${r.creatorProfileId}:${r.platform}`))
      .map((r) => ({
        creatorProfileId: r.creatorProfileId,
        platform: r.platform,
        snapshotAt,
        followerCount: r.followerCount,
        extendedMetrics: { SOURCE: source },
      }));
    if (data.length > 0) {
      const res = await withRetry(() =>
        prisma.metricSnapshot.createMany({ data }),
      );
      created += res.count;
    }
  }
  return created;
}

/** Phase R4 — apply: changed counts, freshness stamps, snapshots, aggregates. */
async function refreshFollowersFromExport(
  config: Config,
  snapshot: string,
): Promise<void> {
  const snapshotAt = snapshotExportDate(snapshot);
  await exportRefreshAccounts(config);
  const { changed: allChanged, unchangedIds } = await buildRefreshPlan(config);
  const changed = config.limit ? allChanged.slice(0, config.limit) : allChanged;

  log("info", "Refresh plan built", {
    matched: allChanged.length + unchangedIds.length,
    changed: allChanged.length,
    unchanged: unchangedIds.length,
    applying: changed.length,
    snapshotDate: snapshotAt.toISOString(),
    examples: changed.slice(0, 5).map((r) => ({
      platform: r.platform,
      current: r.current,
      fresh: r.reach,
    })),
  });

  if (!config.write) return;

  // 1. Changed counts — set-based batches. The lastSyncedAt guard means an
  // older export can never clobber a value something fresher (the Twitch /
  // YouTube live-channels harvest) wrote after the export date. Kick has no
  // fresher source (kick-channel-snapshot bumps lastSyncedAt without a
  // count), so Kick skips the guard and lastSyncedAt never moves backwards.
  //
  // Twitch: a channel live in the last TWITCH_FILE_DAYS days gets its count
  // every day from Stream Hatchet's daily channel file
  // (workers/sh-twitch-followers.ts), which equals Twitch and BI. The
  // export's Twitch figure is weeks or months old (lulu_panzona 913 against
  // 6,311, 2026-12-02) and must not replace it. The export stays the source
  // for Twitch channels the file has not seen lately.
  const twitchFileDays: string[] = [];
  for (let i = 0; i < TWITCH_FILE_DAYS; i += 1) {
    twitchFileDays.push(
      new Date(snapshotAt.getTime() - i * 86_400_000)
        .toISOString()
        .slice(0, 10),
    );
  }
  let updatedRows = 0;
  const appliedIds = new Set<string>();
  for (let i = 0; i < changed.length; i += UPDATE_BATCH) {
    const chunk = changed.slice(i, i + UPDATE_BATCH);
    const tuples = Prisma.join(
      chunk.map((r) => Prisma.sql`(${r.accountId}::uuid, ${r.reach}::bigint)`),
    );
    const applied = await withRetry(() =>
      prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
        UPDATE "PlatformAccount" AS a
        SET "followerCount" = v.reach,
            "lastSyncedAt" = GREATEST(COALESCE(a."lastSyncedAt", ${snapshotAt}), ${snapshotAt})
        FROM (VALUES ${tuples}) AS v(id, reach)
        WHERE a."id" = v.id
          AND (a.platform = 'kick' OR a."lastSyncedAt" IS NULL OR a."lastSyncedAt" < ${snapshotAt})
          AND NOT (
            a.platform = 'twitch'
            AND EXISTS (
              SELECT 1 FROM "ShChannelDaily" d
              WHERE d.platform = 'twitch'
                AND d.date = ANY(${twitchFileDays}::date[])
                AND d."platformUserId" = a."platformUserId"
                AND d.followers IS NOT NULL AND d.followers > 0
            )
          )
        RETURNING a."id"::text AS id
      `),
    );
    for (const row of applied) appliedIds.add(row.id);
    updatedRows += applied.length;
    log("info", "Follower updates applied", {
      processed: Math.min(i + UPDATE_BATCH, changed.length),
      total: changed.length,
      updatedRows,
    });
  }

  // 2. Follower history — one snapshot per changed (creator, platform) at the
  // export date (the DuckDB plan already filtered to changed counts). Only
  // where the count was applied: an account something fresher had already
  // updated kept its count, and writing the export's older figure as a point
  // anyway drew drops and spikes on the Follower Growth chart (61,171 YouTube
  // points over 30 % away from the account's count on 2026-11-30).
  const snapshotsCreated = await accrueFollowerSnapshots(
    changed
      .filter((r) => appliedIds.has(r.accountId))
      .map((r) => ({
        creatorProfileId: r.creatorProfileId,
        platform: r.platform,
        followerCount: BigInt(r.reach),
      })),
    snapshotAt,
    REFRESH_SNAPSHOT_SOURCE,
  );
  log("info", "Follower snapshots accrued", { snapshotsCreated });

  // 3. Unchanged matches — stamp "verified as of" without touching the value.
  let touched = 0;
  for (let i = 0; i < unchangedIds.length; i += TOUCH_BATCH) {
    const ids = unchangedIds.slice(i, i + TOUCH_BATCH);
    const res = await withRetry(() =>
      prisma.platformAccount.updateMany({
        where: {
          id: { in: ids },
          OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: snapshotAt } }],
        },
        data: { lastSyncedAt: snapshotAt },
      }),
    );
    touched += res.count;
  }
  log("info", "Freshness stamped on unchanged matches", { touched });

  // 4. Profile aggregates for changed creators (shared set-based recompute;
  // link-only accounts never count).
  const profileIds = [...new Set(changed.map((r) => r.creatorProfileId))];
  for (let i = 0; i < profileIds.length; i += UPDATE_BATCH) {
    const ids = profileIds.slice(i, i + UPDATE_BATCH);
    await withRetry(() => recomputeCreatorAggregatesMany(ids));
  }
  log("info", "Refresh complete", {
    updatedRows,
    snapshotsCreated,
    touched,
    profilesRecomputed: profileIds.length,
  });
}

// ─── Demographics mode ───────────────────────────────────────────────────────
//
// public.contact_demographics holds DemographicsPro reports: bucket→percent
// (0-100) JSON distributions of a creator's audience on ONE social network.
// DP never profiles Twitch/Kick — rows exist for IG/X/TikTok/YouTube/Facebook
// only (FB is skipped: not in our Platform enum). Per the SH consumer guide:
// only provider='demographics_pro' + status='success' + light_report=FALSE
// rows are usable (StatSocial rows use incompatible bucket vocabularies),
// ~1% of profiles have near-identical duplicate rows (keep latest created_at),
// and absent JSON keys mean ZERO, not missing — so we zero-fill each present
// column to the full bucket vocabulary before storing.

const DEMOGRAPHICS_PLATFORMS: Platform[] = [
  "instagram",
  "tiktok",
  "x",
  "youtube",
];
const DEMOGRAPHICS_SOURCE = "demographics_pro";

// Bucket vocabularies — complete and stable since Jan 2019 per the SH guide.
const AGE_BUCKETS = [
  "age 17 and under",
  "age 18 to 20",
  "age 21 to 24",
  "age 25 to 29",
  "age 30 to 34",
  "age 35 to 44",
  "age 45 to 54",
  "age 55 to 64",
  "age 65 and over",
];
const GENDER_BUCKETS = ["male", "female"];
const INCOME_BUCKETS = [
  "under $10,000",
  "$10,000 - $19,999",
  "$20,000 - $29,999",
  "$30,000 - $39,999",
  "$40,000 - $49,999",
  "$50,000 - $74,999",
  "$75,000 - $99,999",
  "over $100,000",
];
const ETHNICITY_BUCKETS = [
  "asian",
  "hispanic",
  "white/caucasian",
  "african american",
];

/**
 * Parse one bucket→percent JSON string, zero-filling `vocabulary` (absent key
 * = zero audience share, per the guide). Open vocabularies (countries) pass
 * [] and keep only the observed keys. Returns null for empty/absent columns —
 * an empty COLUMN genuinely means "no data", unlike a missing KEY.
 */
function parseDistribution(
  raw: string | null,
  vocabulary: string[],
): Record<string, number> | null {
  if (!raw || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const entries = Object.entries(parsed as Record<string, unknown>).filter(
    (e): e is [string, number] =>
      typeof e[1] === "number" && Number.isFinite(e[1]),
  );
  if (entries.length === 0) return null;
  const out: Record<string, number> = {};
  for (const key of vocabulary) out[key] = 0;
  for (const [key, value] of entries) {
    out[key] = Math.round(Math.max(0, value) * 1000) / 1000;
  }
  return out;
}

/** DP timestamps are "YYYY-MM-DD HH:MM:SS.ffffff" strings (UTC) — normalize. */
function parseDpTimestamp(raw: string | null): Date | null {
  if (!raw) return null;
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Phase D1 — extract the usable contact_demographics rows to a local parquet:
 * mandatory filter + latest-row-per-profile dedupe applied at the source.
 */
function extractDemographics(config: Config, snapshot: string): void {
  const glob = tableGlob(snapshot, "contact_demographics", config.sample);
  const sql = `${S3_SETUP(config.awsProfile)}
    COPY (
      SELECT social_profile_id, report_id, dp_updated_at,
             ages, genders, countries, income, ethnicities
      FROM (
        SELECT
          TRY_CAST(social_profile_id AS BIGINT) AS social_profile_id,
          CAST(report_id AS VARCHAR)            AS report_id,
          CAST(updated_at AS VARCHAR)           AS dp_updated_at,
          CAST(ages AS VARCHAR)                 AS ages,
          CAST(genders AS VARCHAR)              AS genders,
          CAST(countries AS VARCHAR)            AS countries,
          CAST(income AS VARCHAR)               AS income,
          CAST(ethnicities AS VARCHAR)          AS ethnicities,
          row_number() OVER (
            PARTITION BY social_profile_id ORDER BY created_at DESC
          ) AS rn
        FROM read_parquet('${glob}')
        WHERE provider = '${DEMOGRAPHICS_SOURCE}'
          AND status = 'success'
          AND light_report = FALSE
          AND social_profile_id IS NOT NULL
      ) WHERE rn = 1
    ) TO '${config.workDir}/demographics.parquet' (FORMAT parquet);`;
  duckdb(sql, config.awsProfile);
  const rows = duckdbScalar(
    `SELECT count(*) FROM read_parquet('${config.workDir}/demographics.parquet');`,
    config.awsProfile,
  );
  log("info", "Extracted contact_demographics (filtered + deduped)", {
    rows: Number(rows),
    sample: config.sample,
  });
}

type DemoPlanRow = {
  creator_profile_id: string;
  platform: string;
  reach: number | null;
  report_id: string | null;
  dp_updated_at: string | null;
  ages: string | null;
  genders: string | null;
  countries: string | null;
  income: string | null;
  ethnicities: string | null;
};

/**
 * Phase D2 — DuckDB join: demographics row -> its social profile -> contact ->
 * our canonical creator. Contacts matching >1 distinct creator (a merge was
 * skipped, e.g. two claimed profiles) are dropped rather than guessed at, and
 * one demographics row is kept per (creator, network): highest reach wins.
 */
function buildDemographicsPlan(config: Config): string {
  const path = `${config.workDir}/demographics-plan.json`;
  const platformList = DEMOGRAPHICS_PLATFORMS.map((p) => `'${p}'`).join(",");
  const sql = `
    CREATE TEMP TABLE acc AS
      SELECT platform, CAST(user_id AS VARCHAR) AS user_id, creator_profile_id
      FROM read_csv('${config.workDir}/accounts.csv', header=true, all_varchar=true);
    CREATE TEMP TABLE sp AS
      SELECT * FROM read_parquet('${config.workDir}/sp.parquet');

    -- contact -> our (single, unambiguous) canonical creator
    CREATE TEMP TABLE contact_creator AS
      SELECT sp.contact_id, MIN(acc.creator_profile_id) AS creator_profile_id
      FROM sp JOIN acc ON acc.platform = sp.platform AND acc.user_id = sp.user_id
      WHERE sp.contact_id IS NOT NULL
      GROUP BY sp.contact_id
      HAVING COUNT(DISTINCT acc.creator_profile_id) = 1;

    COPY (
      SELECT creator_profile_id, platform, reach, report_id, dp_updated_at,
             ages, genders, countries, income, ethnicities
      FROM (
        SELECT cc.creator_profile_id, sp.platform, sp.reach,
               cd.report_id, cd.dp_updated_at,
               cd.ages, cd.genders, cd.countries, cd.income, cd.ethnicities,
               row_number() OVER (
                 PARTITION BY cc.creator_profile_id, sp.platform
                 ORDER BY cd.dp_updated_at DESC NULLS LAST, sp.reach DESC NULLS LAST
               ) AS rn
        FROM read_parquet('${config.workDir}/demographics.parquet') cd
        JOIN sp ON sp.id = cd.social_profile_id
        JOIN contact_creator cc ON cc.contact_id = sp.contact_id
        WHERE sp.platform IN (${platformList})
      ) WHERE rn = 1
    ) TO '${path}' (FORMAT json);`; // newline-delimited
  duckdb(sql, config.awsProfile);
  return path;
}

/** Phase D3 — parse, zero-fill, and upsert one row per (creator, network). */
async function applyDemographics(
  config: Config,
  snapshot: string,
): Promise<void> {
  const planPath = buildDemographicsPlan(config);

  // DbNull (not undefined) for absent distributions, so a refreshed report
  // that dropped a column CLEARS the stale value on update instead of
  // silently keeping it.
  type JsonCol = Prisma.InputJsonValue | typeof Prisma.DbNull;
  type Upsert = {
    creatorProfileId: string;
    platform: Platform;
    ages: JsonCol;
    genders: JsonCol;
    countries: JsonCol;
    income: JsonCol;
    ethnicities: JsonCol;
    reach: bigint | null;
    reportId: string | null;
    dpUpdatedAt: Date | null;
  };
  const rows: Upsert[] = [];
  let emptyRows = 0;
  const platformSet = new Set<string>(DEMOGRAPHICS_PLATFORMS);
  for await (const line of readLines(planPath)) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as DemoPlanRow;
    if (!platformSet.has(r.platform)) continue;
    const ages = parseDistribution(r.ages, AGE_BUCKETS);
    const genders = parseDistribution(r.genders, GENDER_BUCKETS);
    const countries = parseDistribution(r.countries, []);
    const income = parseDistribution(r.income, INCOME_BUCKETS);
    const ethnicities = parseDistribution(r.ethnicities, ETHNICITY_BUCKETS);
    // A report with no usable distribution at all tells the UI nothing.
    if (!ages && !genders && !countries && !income && !ethnicities) {
      emptyRows++;
      continue;
    }
    rows.push({
      creatorProfileId: r.creator_profile_id,
      platform: r.platform as Platform,
      ages: ages ?? Prisma.DbNull,
      genders: genders ?? Prisma.DbNull,
      countries: countries ?? Prisma.DbNull,
      income: income ?? Prisma.DbNull,
      ethnicities: ethnicities ?? Prisma.DbNull,
      reach: reachToBigInt(r.reach),
      reportId: sanitizeText(r.report_id, 100),
      dpUpdatedAt: parseDpTimestamp(r.dp_updated_at),
    });
  }
  const limited = config.limit ? rows.slice(0, config.limit) : rows;

  // Classify create vs update (chunked reads) so the dry run is informative.
  const existingKeys = new Set<string>();
  const creatorIds = [...new Set(limited.map((r) => r.creatorProfileId))];
  for (let i = 0; i < creatorIds.length; i += READ_CHUNK) {
    const existing = await withRetry(() =>
      prisma.audienceDemographics.findMany({
        where: {
          creatorProfileId: { in: creatorIds.slice(i, i + READ_CHUNK) },
        },
        select: { creatorProfileId: true, platform: true },
      }),
    );
    for (const e of existing)
      existingKeys.add(`${e.creatorProfileId}:${e.platform}`);
  }
  const creates = limited.filter(
    (r) => !existingKeys.has(`${r.creatorProfileId}:${r.platform}`),
  );
  const updates = limited.filter((r) =>
    existingKeys.has(`${r.creatorProfileId}:${r.platform}`),
  );

  log("info", "Demographics plan built", {
    snapshot,
    planRows: rows.length,
    emptyRows,
    applying: limited.length,
    creators: creatorIds.length,
    wouldCreate: creates.length,
    wouldUpdate: updates.length,
    examples: limited.slice(0, 3).map((r) => ({
      platform: r.platform,
      reach: r.reach?.toString() ?? null,
      dpUpdatedAt: r.dpUpdatedAt?.toISOString() ?? null,
      genders: r.genders,
    })),
  });

  if (!config.write) return;

  let created = 0;
  let updated = 0;
  let errors = 0;
  // createMany for the bulk of the backfill (fast), per-row updates after.
  // A creator deleted between plan and apply would fail the whole createMany
  // batch on its FK, so fall back to per-row upserts for a failing batch.
  const CREATE_BATCH = 500;
  for (let i = 0; i < creates.length; i += CREATE_BATCH) {
    const chunk = creates.slice(i, i + CREATE_BATCH);
    try {
      const res = await withRetry(() =>
        prisma.audienceDemographics.createMany({
          data: chunk,
          skipDuplicates: true,
        }),
      );
      created += res.count;
    } catch {
      await runLimited(chunk, WRITE_CONCURRENCY, async (r) => {
        try {
          await withRetry(() =>
            prisma.audienceDemographics.upsert({
              where: {
                creatorProfileId_platform: {
                  creatorProfileId: r.creatorProfileId,
                  platform: r.platform,
                },
              },
              create: r,
              update: r,
            }),
          );
          created++;
        } catch (err) {
          errors++;
          if (errors <= 10)
            log("error", "Demographics create failed", {
              creatorProfileId: r.creatorProfileId,
              platform: r.platform,
              error: err instanceof Error ? err.message : String(err),
            });
        }
      });
    }
    if ((i / CREATE_BATCH) % 20 === 0 || i + CREATE_BATCH >= creates.length) {
      log("info", "Demographics create progress", {
        processed: Math.min(i + CREATE_BATCH, creates.length),
        total: creates.length,
        created,
      });
    }
  }
  await runLimited(updates, WRITE_CONCURRENCY, async (r) => {
    try {
      await withRetry(() =>
        prisma.audienceDemographics.update({
          where: {
            creatorProfileId_platform: {
              creatorProfileId: r.creatorProfileId,
              platform: r.platform,
            },
          },
          data: r,
        }),
      );
      updated++;
    } catch (err) {
      errors++;
      if (errors <= 10)
        log("error", "Demographics update failed", {
          creatorProfileId: r.creatorProfileId,
          platform: r.platform,
          error: err instanceof Error ? err.message : String(err),
        });
    }
  });

  log("info", "Demographics apply complete", {
    write: config.write,
    created,
    updated,
    errors,
  });
}

// ─── Split-contacts merge mode ───────────────────────────────────────────────
//
// Stream Hatchet BI groups everything by contact: all of a contact's channels
// show on one creator page, and its header total adds up every account it
// lists. On 2026-12-05, 5,353 contacts had channels on 2+ of our canonical
// profiles, 1,620 of them on 2+ listed ones: huahed's Twitch (212K) on
// `huahed` and its Kick on `huahed-2`; asmongold-clips and
// modder-clips-oficial listed as creators of their own; もえがみ's YouTube
// listed, its TikTok (80.8K) on an unlisted profile. The merge+enrich mode
// merged by contact once (July) and looks at Twitch, YouTube and Kick only,
// so profiles minted since (the weekly Kick catch-up) stayed apart. This
// mode looks at every platform and runs weekly, after --social-links.
//
// A contact sometimes holds someone else's account (identity check
// 2026-12-05: about 100 profiles show another person's channel), so a pair
// is left apart, and listed in split-contacts-plan.csv, when:
//   - stale-link: the profile is in the contact only through a link this job
//     attached, while its own channels sit under other contacts (a link from
//     an older export). The membership is ignored.
//   - claimed-both: two claimed profiles; their owners decide.
//   - profile-in-two-contacts: a profile split under two contacts would join
//     two groups into one.
//   - no-name-overlap: the absorbed profile has SPLIT_FOREIGN_MIN+ followers
//     and shares no name with the survivor (the "CRYPTO PALACE" contact
//     holds a Baptist church and SFU's Faculty of Science).
//   - brand-on-small-contact: the survivor is 1M+ and 100x the other, and the
//     contact's name is only the smaller one's (the "Team Secret" contact
//     holds a player's 2M channel).
// The survivor is pickCanonical's (claimed first, then follower evidence),
// as for every merge.
//
// After the merges: ShLiveMetric rows (the 7/30/90-day tiles read them by
// profile) and RankingEntry rows of absorbed profiles move to the survivor
// until the next import rebuilds them, "last streamed" takes the later of the
// two, header totals are recomputed, and the social-links pass runs again for
// the contacts concerned, so links and other channels land on the merged
// profile. Merges are reversible (IdentityLink.reversal + unmergeProfiles):
// the backup lists every pair with its link id.

const SPLIT_JOB_TYPE = "split-contacts-merge";
const SPLIT_DECIDED_BY = "sh-split-contacts";
const SPLIT_FOREIGN_MIN = 10_000n;
const SPLIT_BRAND_MIN = 1_000_000n;
const SPLIT_BRAND_RATIO = 100n;

type SplitAccount = {
  platform: string;
  username: string | null;
  reach: number | null;
  tracked: boolean;
};
type SplitMember = {
  profile_id: string;
  /** In the contact through a channel we track, not only a link. */
  tracked: boolean;
  accounts: SplitAccount[];
  /** Contacts of the profile's tracked channels (null: none). */
  tracked_contacts: number[] | null;
  /** Every contact the profile's accounts are in. */
  contacts: number[] | null;
};
type SplitGroup = {
  contact_id: number;
  name: string | null;
  members: SplitMember[];
  /** A pair from --pairs-file: not a contact, merged as a handle match. */
  evidence?: Record<string, unknown>;
};
type SplitProfile = Omit<LiveProfile, "platformAccounts"> & {
  slug: string;
  displayName: string;
  isActiveLast30d: boolean;
  platformAccounts: (LiveProfile["platformAccounts"][number] & {
    platformUsername: string;
  })[];
};
type SplitDecision = {
  contactId: number;
  contactName: string | null;
  action: "merge" | "skip" | "ignore";
  reason: string;
  canonical: SplitProfile | null;
  other: SplitProfile;
  otherAccounts: string;
};
type SplitMergeRecord = {
  contactId: number;
  contactName: string | null;
  canonicalId: string;
  canonicalSlug: string;
  otherId: string;
  otherSlug: string;
  identityLinkId: string;
  merged: boolean;
  movedAccounts: number;
  notMovedAccounts: string[];
  movedStreamSessions: number;
};

const SPLIT_PROFILE_SELECT = {
  id: true,
  slug: true,
  displayName: true,
  state: true,
  userId: true,
  totalFollowers: true,
  lastStreamAt: true,
  isActiveLast30d: true,
  listed: true,
  mergedIntoId: true,
  platformAccounts: {
    select: {
      id: true,
      platform: true,
      platformUserId: true,
      platformUsername: true,
      followerCount: true,
      subscriberCount: true,
      discoverySource: true,
    },
  },
} as const;

/** Every PlatformAccount on every platform, under its canonical profile. */
async function exportAllAccounts(config: Config): Promise<string> {
  const path = `${config.workDir}/split-accounts.csv`;
  const pageSize = 50_000;
  let cursor: string | null = null;
  let total = 0;
  const lines: string[] = ["platform,user_id,creator_profile_id,tracked"];
  for (;;) {
    const after = cursor;
    const rows: {
      id: string;
      platform: Platform;
      platformUserId: string;
      discoverySource: string | null;
      creatorProfile: { id: string; mergedIntoId: string | null };
    }[] = await withRetry(() =>
      prisma.platformAccount.findMany({
        select: {
          id: true,
          platform: true,
          platformUserId: true,
          discoverySource: true,
          creatorProfile: { select: { id: true, mergedIntoId: true } },
        },
        orderBy: { id: "asc" },
        take: pageSize,
        ...(after ? { skip: 1, cursor: { id: after } } : {}),
      }),
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      const uid = /[",\n]/.test(r.platformUserId)
        ? `"${r.platformUserId.replace(/"/g, '""').replace(/\n/g, " ")}"`
        : r.platformUserId;
      lines.push(
        `${r.platform},${uid},${canonicalProfileId(r.creatorProfile)},${r.discoverySource ? 0 : 1}`,
      );
    }
    total += rows.length;
    cursor = rows[rows.length - 1]!.id;
    if (rows.length < pageSize) break;
  }
  writeFileSync(path, lines.join("\n"));
  log("info", "Exported all PlatformAccounts", { rows: total });
  return path;
}

/** DuckDB: contacts whose channels sit on 2+ canonical profiles. */
async function buildSplitPlan(
  config: Config,
  accountsPath: string,
): Promise<SplitGroup[]> {
  const path = `${config.workDir}/split-plan.json`;
  duckdb(
    `SET temp_directory = '${config.workDir}/duckdb-tmp';
    CREATE TEMP TABLE acc AS
      SELECT platform, CAST(user_id AS VARCHAR) AS user_id,
             creator_profile_id AS canon, (tracked = '1') AS tracked
      FROM read_csv('${accountsPath}', header = true, all_varchar = true);
    CREATE TEMP TABLE spm AS
      SELECT sp.contact_id, sp.platform, sp.username, sp.reach, acc.canon, acc.tracked
      FROM read_parquet('${config.workDir}/sp.parquet') sp
      JOIN acc ON acc.platform = sp.platform AND acc.user_id = sp.user_id
      WHERE sp.contact_id IS NOT NULL;
    CREATE TEMP TABLE split AS
      SELECT contact_id FROM spm GROUP BY 1 HAVING count(DISTINCT canon) >= 2;
    CREATE TEMP TABLE m AS
      SELECT contact_id, canon, bool_or(tracked) AS tracked,
        list(struct_pack(platform := platform, username := username,
                         reach := reach, tracked := tracked)) AS accounts
      FROM spm WHERE contact_id IN (SELECT contact_id FROM split)
      GROUP BY 1, 2;
    CREATE TEMP TABLE tc AS
      SELECT canon,
        list(DISTINCT contact_id) AS contacts,
        list(DISTINCT contact_id) FILTER (WHERE tracked) AS tracked_contacts
      FROM spm WHERE canon IN (SELECT canon FROM m)
      GROUP BY 1;
    COPY (
      SELECT m.contact_id, any_value(c.name) AS name,
        list(struct_pack(profile_id := m.canon, tracked := m.tracked,
          accounts := m.accounts, tracked_contacts := tc.tracked_contacts,
          contacts := tc.contacts)) AS members
      FROM m JOIN tc USING (canon)
      LEFT JOIN (
        SELECT contact_id, name FROM read_parquet('${config.workDir}/contacts.parquet')
        WHERE contact_id IN (SELECT contact_id FROM split)
      ) c USING (contact_id)
      GROUP BY m.contact_id
    ) TO '${path}' (FORMAT json);`,
    config.awsProfile,
  );
  const groups: SplitGroup[] = [];
  for await (const line of readLines(path)) {
    if (line.trim()) groups.push(JSON.parse(line) as SplitGroup);
  }
  return groups;
}

function hasHandle(value: string | null | undefined): value is string {
  return Boolean(value) && !/^UC[\w-]{22}$/.test(value as string);
}

/** A slug without the hash suffix the catalog adds when a name is taken. */
function slugName(slug: string): string | null {
  if (/^(youtube|twitch|kick)-[0-9a-f]{6,}$/.test(slug)) return null;
  return slug.replace(/(-[0-9a-f]{6,})+$/, "");
}

const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * handlesOverlap, also for names in other scripts: it compares a-z and 0-9
 * only, so もえがみ, どぬく or 山田ハウス never matched themselves. Those
 * match on containment or a shared run of 3 (CJK) or 4 letters.
 */
function namesOverlap(a: string, b: string): boolean {
  if (handlesOverlap(a, b)) return true;
  const fold = (v: string) =>
    v
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, "");
  const x = fold(a);
  const y = fold(b);
  if (!/[^a-z0-9]/.test(x + y)) return false; // Latin: compared above
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length < 2) return false;
  if (long.includes(short)) return true;
  const run = CJK.test(short) ? 3 : 4;
  for (let i = 0; i + run <= short.length; i++) {
    if (long.includes(short.slice(i, i + run))) return true;
  }
  return false;
}

/**
 * The names a profile goes by. Its display name is left out when it is the
 * contact's name: profiles are renamed to it (2026-12-06, "STOCK___XY" became
 * "JORGITOO_TV"), and then every profile of a contact would match every
 * other. The contact's name is weighed on its own in splitForeignReason.
 */
function splitNames(
  profile: SplitProfile,
  member: SplitMember,
  contactName: string | null,
): string[] {
  const fold = (v: string | null) =>
    (v ?? "").normalize("NFKC").trim().toLowerCase();
  return [
    contactName && fold(profile.displayName) === fold(contactName)
      ? null
      : profile.displayName,
    slugName(profile.slug),
    ...profile.platformAccounts.map((a) => a.platformUsername),
    ...member.accounts.map((a) => a.username),
  ].filter(hasHandle);
}

/** Why a pair looks like two different people, or null. */
function splitForeignReason(
  canonical: SplitProfile,
  canonicalMember: SplitMember,
  other: SplitProfile,
  otherMember: SplitMember,
  contactName: string | null,
): string | null {
  const own = splitNames(canonical, canonicalMember, contactName);
  const theirs = splitNames(other, otherMember, contactName);
  const shareName = own.some((a) => theirs.some((b) => namesOverlap(a, b)));
  const nameOnCanonical =
    hasHandle(contactName) && own.some((a) => namesOverlap(contactName, a));
  const nameOnOther =
    hasHandle(contactName) && theirs.some((b) => namesOverlap(contactName, b));
  const canonicalSize = followerEvidence(canonical);
  const otherSize = followerEvidence(other);
  if (
    !shareName &&
    !(nameOnCanonical && nameOnOther) &&
    otherSize >= SPLIT_FOREIGN_MIN
  ) {
    return "no-name-overlap";
  }
  if (
    canonicalSize >= SPLIT_BRAND_MIN &&
    canonicalSize > SPLIT_BRAND_RATIO * (otherSize > 0n ? otherSize : 1n) &&
    nameOnOther &&
    !nameOnCanonical
  ) {
    return "brand-on-small-contact";
  }
  return null;
}

function csvCell(value: unknown): string {
  const s = value == null ? "" : String(value);
  return /[",\n]/.test(s)
    ? `"${s.replace(/"/g, '""').replace(/\n/g, " ")}"`
    : s;
}

/**
 * Kick channels held twice (workers/sh-kick-followers.ts, 2026-12-06): 247
 * Kick channels sat on two of our profiles under two ids, Stream Hatchet's
 * "<user id>sh" key and Kick's channel id (coreanolocotv-263e… and
 * coreano-loco, 132 with both listed). The two ids are filed under two
 * different contacts, so the contact merge never joins them. Same channel:
 * same username, and the profile picture URL carries the same user id.
 * CSV columns used: sh_profile, sh_id, username, channel_id_profile,
 * channel_id, channel_count (slugs and ids as that worker writes them).
 */
async function readKickPairs(path: string): Promise<SplitGroup[]> {
  const lines = readFileSync(path, "utf8").trim().split("\n");
  const header = lines[0]!.split(",");
  const col = (row: string[], name: string) => row[header.indexOf(name)] ?? "";
  const rows = lines.slice(1).map((l) => l.split(","));
  const slugs = rows.flatMap((r) => [
    col(r, "sh_profile"),
    col(r, "channel_id_profile"),
  ]);
  const found: { id: string; slug: string; mergedIntoId: string | null }[] = [];
  for (let i = 0; i < slugs.length; i += READ_CHUNK) {
    const chunk = slugs.slice(i, i + READ_CHUNK);
    found.push(
      ...(await withRetry(() =>
        prisma.creatorProfile.findMany({
          where: { slug: { in: chunk } },
          select: { id: true, slug: true, mergedIntoId: true },
        }),
      )),
    );
  }
  const idOf = new Map(found.map((p) => [p.slug, p.mergedIntoId ?? p.id]));
  const groups: SplitGroup[] = [];
  for (const r of rows) {
    const a = idOf.get(col(r, "sh_profile"));
    const b = idOf.get(col(r, "channel_id_profile"));
    if (!a || !b || a === b) continue;
    const username = col(r, "username") || null;
    const reach = Number(col(r, "channel_count")) || null;
    const member = (id: string): SplitMember => ({
      profile_id: id,
      tracked: true,
      accounts: [{ platform: "kick", username, reach, tracked: true }],
      tracked_contacts: null,
      contacts: null,
    });
    groups.push({
      contact_id: 0,
      name: null,
      members: [member(a), member(b)],
      evidence: {
        source: "kick-channel-held-twice",
        username,
        shId: col(r, "sh_id"),
        kickChannelId: col(r, "channel_id"),
      },
    });
  }
  log("info", "Kick channels held twice read", {
    rows: rows.length,
    pairs: groups.length,
  });
  return groups;
}

async function mergeSplitContacts(
  config: Config,
  snapshot: string,
): Promise<void> {
  const startedAt = new Date();
  let groups = config.pairsFile
    ? await readKickPairs(config.pairsFile)
    : await buildSplitPlan(config, await exportAllAccounts(config));
  if (config.contactIds) {
    const wanted = config.contactIds;
    groups = groups.filter((g) => wanted.has(Number(g.contact_id)));
  }

  const ids = [
    ...new Set(groups.flatMap((g) => g.members.map((m) => m.profile_id))),
  ];
  const profiles = new Map<string, SplitProfile>();
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    const chunk = ids.slice(i, i + READ_CHUNK);
    const rows: SplitProfile[] = await withRetry(() =>
      prisma.creatorProfile.findMany({
        where: { id: { in: chunk } },
        select: SPLIT_PROFILE_SELECT,
      }),
    );
    for (const p of rows) profiles.set(p.id, p);
  }

  const accountsOf = (m: SplitMember) =>
    m.accounts
      .map((a) => `${a.platform}:${a.username ?? ""}:${a.reach ?? ""}`)
      .join(" ");
  const decisions: SplitDecision[] = [];
  type Candidate = {
    group: SplitGroup;
    members: { member: SplitMember; profile: SplitProfile }[];
  };
  const candidates: Candidate[] = [];
  for (const group of groups) {
    const members: Candidate["members"] = [];
    for (const member of group.members) {
      const profile = profiles.get(member.profile_id);
      if (!profile || profile.mergedIntoId) continue; // merged since the export
      if (
        !member.tracked &&
        member.tracked_contacts &&
        member.tracked_contacts.length > 0 &&
        !member.tracked_contacts.includes(Number(group.contact_id))
      ) {
        decisions.push({
          contactId: group.contact_id,
          contactName: group.name,
          action: "ignore",
          reason: "stale-link",
          canonical: null,
          other: profile,
          otherAccounts: accountsOf(member),
        });
        continue;
      }
      members.push({ member, profile });
    }
    if (members.length < 2) continue;
    if (members.filter((m) => isClaimLocked(m.profile)).length >= 2) {
      for (const m of members) {
        decisions.push({
          contactId: group.contact_id,
          contactName: group.name,
          action: "skip",
          reason: "claimed-both",
          canonical: null,
          other: m.profile,
          otherAccounts: accountsOf(m.member),
        });
      }
      continue;
    }
    candidates.push({ group, members });
  }
  const groupsOfProfile = new Map<string, number>();
  for (const c of candidates) {
    for (const m of c.members) {
      groupsOfProfile.set(
        m.profile.id,
        (groupsOfProfile.get(m.profile.id) ?? 0) + 1,
      );
    }
  }

  type MergePlan = {
    group: SplitGroup;
    canonical: SplitProfile;
    others: SplitProfile[];
    /** Every contact of the profiles involved, for the re-link pass. */
    contacts: number[];
  };
  const plans: MergePlan[] = [];
  for (const c of candidates) {
    let canonical = c.members[0]!;
    for (const m of c.members.slice(1)) {
      if (
        pickCanonical(canonical.profile, m.profile).canonical.id ===
        m.profile.id
      )
        canonical = m;
    }
    const shared = c.members.some(
      (m) => (groupsOfProfile.get(m.profile.id) ?? 0) > 1,
    );
    const others: SplitProfile[] = [];
    for (const m of c.members) {
      if (m.profile.id === canonical.profile.id) continue;
      const reason = shared
        ? "profile-in-two-contacts"
        : splitForeignReason(
            canonical.profile,
            canonical.member,
            m.profile,
            m.member,
            c.group.name,
          );
      decisions.push({
        contactId: c.group.contact_id,
        contactName: c.group.name,
        action: reason ? "skip" : "merge",
        reason: reason ?? "",
        canonical: canonical.profile,
        other: m.profile,
        otherAccounts: accountsOf(m.member),
      });
      if (!reason) others.push(m.profile);
    }
    if (others.length > 0) {
      plans.push({
        group: c.group,
        canonical: canonical.profile,
        others,
        contacts: [
          ...new Set(
            c.members.flatMap((m) => (m.member.contacts ?? []).map(Number)),
          ),
        ],
      });
    }
  }
  const applied = config.limit ? plans.slice(0, config.limit) : plans;

  const planPath = `${config.workDir}/split-contacts-plan.csv`;
  writeFileSync(
    planPath,
    [
      "contact_id,contact_name,action,reason,canonical_id,canonical_slug,canonical_name,canonical_listed,canonical_evidence,other_id,other_slug,other_name,other_listed,other_evidence,other_accounts_in_contact",
      ...decisions.map((d) =>
        [
          d.contactId,
          d.contactName,
          d.action,
          d.reason,
          d.canonical?.id,
          d.canonical?.slug,
          d.canonical?.displayName,
          d.canonical?.listed,
          d.canonical ? followerEvidence(d.canonical) : "",
          d.other.id,
          d.other.slug,
          d.other.displayName,
          d.other.listed,
          followerEvidence(d.other),
          d.otherAccounts,
        ]
          .map(csvCell)
          .join(","),
      ),
    ].join("\n"),
  );
  const reasons: Record<string, number> = {};
  for (const d of decisions) {
    const k = `${d.action}${d.reason ? `:${d.reason}` : ""}`;
    reasons[k] = (reasons[k] ?? 0) + 1;
  }
  const listedSplit = groups.filter(
    (g) =>
      g.members.filter((m) => profiles.get(m.profile_id)?.listed).length >= 2,
  ).length;
  log("info", "Split-contacts plan built", {
    splitContacts: groups.length,
    splitListedContacts: listedSplit,
    mergeGroups: plans.length,
    applying: applied.length,
    pairs: reasons,
    file: planPath,
  });

  if (!config.write) return;

  // ---- Merges (groups are disjoint: profile-in-two-contacts is skipped) ----
  const backupPath =
    config.backupPath ??
    `${config.workDir}/split-contacts-backup-${startedAt.toISOString().replace(/[:.]/g, "-")}.json`;
  const backup: {
    snapshot: string;
    startedAt: string;
    profilesBefore: {
      id: string;
      slug: string;
      listed: boolean;
      lastStreamAt: Date | null;
      isActiveLast30d: boolean;
      totalFollowers: string;
    }[];
    merges: SplitMergeRecord[];
    errors: { contactId: number; otherId: string; error: string }[];
    liveMetricMoved: { id: string; from: string; to: string }[];
    liveMetricDeleted: unknown[];
    rankingMoved: { id: string; from: string; to: string }[];
  } = {
    snapshot,
    startedAt: startedAt.toISOString(),
    profilesBefore: applied.flatMap((p) =>
      [p.canonical, ...p.others].map((x) => ({
        id: x.id,
        slug: x.slug,
        listed: x.listed,
        lastStreamAt: x.lastStreamAt,
        isActiveLast30d: x.isActiveLast30d,
        totalFollowers: x.totalFollowers.toString(),
      })),
    ),
    merges: [],
    errors: [],
    liveMetricMoved: [],
    liveMetricDeleted: [],
    rankingMoved: [],
  };
  const saveBackup = () =>
    writeFileSync(
      backupPath,
      JSON.stringify(backup, (_k, v) =>
        typeof v === "bigint" ? v.toString() : v,
      ),
    );
  saveBackup();

  let done = 0;
  await runLimited(applied, MERGE_CONCURRENCY, async (plan) => {
    for (const other of plan.others) {
      try {
        const res = await mergeWithRetry(
          plan.group.contact_id,
          plan.canonical.id,
          other.id,
          SPLIT_DECIDED_BY,
          plan.group.evidence
            ? { signal: "handle_match", evidence: plan.group.evidence }
            : undefined,
        );
        backup.merges.push({
          contactId: plan.group.contact_id,
          contactName: plan.group.name,
          canonicalId: plan.canonical.id,
          canonicalSlug: plan.canonical.slug,
          otherId: other.id,
          otherSlug: other.slug,
          identityLinkId: res.identityLinkId,
          merged: res.merged,
          movedAccounts: res.movedAccounts,
          notMovedAccounts: res.notMovedAccounts,
          movedStreamSessions: res.movedStreamSessions,
        });
      } catch (err) {
        backup.errors.push({
          contactId: plan.group.contact_id,
          otherId: other.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (++done % 250 === 0) {
      saveBackup();
      log("info", "Split merge progress", {
        groups: done,
        total: applied.length,
        merged: backup.merges.length,
        errors: backup.errors.length,
      });
    }
  });
  saveBackup();
  const merged = backup.merges.filter((m) => m.merged);
  const canonicalOf = new Map(merged.map((m) => [m.otherId, m.canonicalId]));
  const absorbedIds = [...canonicalOf.keys()];
  const canonicalIds = [...new Set(canonicalOf.values())];
  log("info", "Split merges done", {
    merged: merged.length,
    errors: backup.errors.length,
    examples: backup.errors.slice(0, 5),
  });

  // ---- "Last streamed": the later of the two (the daily import keeps it) ----
  for (let i = 0; i < merged.length; i += UPDATE_BATCH) {
    const tuples = Prisma.join(
      merged
        .slice(i, i + UPDATE_BATCH)
        .map((m) => Prisma.sql`(${m.canonicalId}::uuid, ${m.otherId}::uuid)`),
    );
    await withRetry(() =>
      prisma.$executeRaw(Prisma.sql`
        UPDATE "CreatorProfile" AS c
        SET "lastStreamAt" = GREATEST(c."lastStreamAt", v.last),
            "isActiveLast30d" = c."isActiveLast30d" OR v.active
        FROM (
          SELECT x.cid, max(o."lastStreamAt") AS last, bool_or(o."isActiveLast30d") AS active
          FROM (VALUES ${tuples}) AS x(cid, oid)
          JOIN "CreatorProfile" o ON o.id = x.oid
          GROUP BY x.cid
        ) AS v
        WHERE c.id = v.cid`),
    );
  }

  // ---- 7/30/90-day rows: channel rows follow the channel, one creator row ----
  for (let i = 0; i < absorbedIds.length; i += TOUCH_BATCH) {
    const chunk = absorbedIds.slice(i, i + TOUCH_BATCH);
    const rows = await withRetry(() =>
      prisma.shLiveMetric.findMany({
        where: { creatorProfileId: { in: chunk } },
        select: { id: true, creatorProfileId: true },
      }),
    );
    for (const r of rows) {
      backup.liveMetricMoved.push({
        id: r.id,
        from: r.creatorProfileId,
        to: canonicalOf.get(r.creatorProfileId)!,
      });
    }
  }
  for (let i = 0; i < backup.liveMetricMoved.length; i += UPDATE_BATCH) {
    const tuples = Prisma.join(
      backup.liveMetricMoved
        .slice(i, i + UPDATE_BATCH)
        .map((r) => Prisma.sql`(${r.id}::uuid, ${r.to}::uuid)`),
    );
    await withRetry(() =>
      prisma.$executeRaw(Prisma.sql`
        UPDATE "ShLiveMetric" AS m SET "creatorProfileId" = v.cid
        FROM (VALUES ${tuples}) AS v(id, cid) WHERE m.id = v.id`),
    );
  }
  // A survivor may now hold two creator rows (its own contact's and the
  // absorbed one's). Keep the one the import would: most of the contact's
  // watch time on the profile, then the bigger contact, then the lower id.
  const touched = [...new Set(backup.liveMetricMoved.map((r) => r.to))];
  for (let i = 0; i < touched.length; i += TOUCH_BATCH) {
    const chunk = touched.slice(i, i + TOUCH_BATCH);
    const rows = await withRetry(() =>
      prisma.shLiveMetric.findMany({
        where: { creatorProfileId: { in: chunk } },
      }),
    );
    const byProfileDate = new Map<string, typeof rows>();
    for (const r of rows) {
      if (r.level !== "creator") continue;
      const k = `${r.creatorProfileId}|${r.date.toISOString()}`;
      byProfileDate.set(k, [...(byProfileDate.get(k) ?? []), r]);
    }
    const deleteIds: string[] = [];
    for (const [k, creatorRows] of byProfileDate) {
      if (creatorRows.length < 2) continue;
      const own = (contactId: bigint) =>
        rows
          .filter(
            (r) =>
              r.level === "channel" &&
              r.contactId === contactId &&
              `${r.creatorProfileId}|${r.date.toISOString()}` === k,
          )
          .reduce((n, r) => n + r.hoursWatched90d, 0);
      const ranked = [...creatorRows].sort(
        (a, b) =>
          own(b.contactId) - own(a.contactId) ||
          b.hoursWatched90d - a.hoursWatched90d ||
          (a.contactId < b.contactId ? -1 : 1),
      );
      for (const loser of ranked.slice(1)) {
        backup.liveMetricDeleted.push(loser);
        deleteIds.push(loser.id);
      }
    }
    if (deleteIds.length > 0) {
      saveBackup();
      await withRetry(() =>
        prisma.shLiveMetric.deleteMany({ where: { id: { in: deleteIds } } }),
      );
    }
  }
  saveBackup();

  // ---- Rankings: an absorbed profile's place goes to the survivor where the
  // survivor has none in that ranking (merged profiles drop out of the page). --
  type RankRow = {
    id: string;
    kind: string;
    scope: string;
    metric: string;
    gameSlug: string;
    windowDays: number;
    windowEnd: Date;
    rank: number;
    creatorProfileId: string | null;
  };
  const rankSelect = {
    id: true,
    kind: true,
    scope: true,
    metric: true,
    gameSlug: true,
    windowDays: true,
    windowEnd: true,
    rank: true,
    creatorProfileId: true,
  } as const;
  const rankKey = (r: RankRow, profileId: string) =>
    `${profileId}|${r.kind}|${r.scope}|${r.metric}|${r.gameSlug}|${r.windowDays}|${r.windowEnd.toISOString()}`;
  const absorbedEntries: RankRow[] = [];
  const takenKeys = new Set<string>();
  for (let i = 0; i < absorbedIds.length; i += TOUCH_BATCH) {
    const chunk = absorbedIds.slice(i, i + TOUCH_BATCH);
    absorbedEntries.push(
      ...(await withRetry(() =>
        prisma.rankingEntry.findMany({
          where: { creatorProfileId: { in: chunk } },
          select: rankSelect,
        }),
      )),
    );
  }
  for (let i = 0; i < canonicalIds.length; i += TOUCH_BATCH) {
    const chunk = canonicalIds.slice(i, i + TOUCH_BATCH);
    const rows: RankRow[] = await withRetry(() =>
      prisma.rankingEntry.findMany({
        where: { creatorProfileId: { in: chunk } },
        select: rankSelect,
      }),
    );
    for (const r of rows) takenKeys.add(rankKey(r, r.creatorProfileId!));
  }
  absorbedEntries.sort((a, b) => a.rank - b.rank);
  for (const r of absorbedEntries) {
    const to = canonicalOf.get(r.creatorProfileId!)!;
    const k = rankKey(r, to);
    if (takenKeys.has(k)) continue;
    takenKeys.add(k);
    backup.rankingMoved.push({ id: r.id, from: r.creatorProfileId!, to });
  }
  saveBackup();
  for (let i = 0; i < backup.rankingMoved.length; i += UPDATE_BATCH) {
    const tuples = Prisma.join(
      backup.rankingMoved
        .slice(i, i + UPDATE_BATCH)
        .map((r) => Prisma.sql`(${r.id}::uuid, ${r.to}::uuid)`),
    );
    await withRetry(() =>
      prisma.$executeRaw(Prisma.sql`
        UPDATE "RankingEntry" AS e SET "creatorProfileId" = v.cid
        FROM (VALUES ${tuples}) AS v(id, cid) WHERE e.id = v.id`),
    );
  }

  // ---- Header totals of the survivors ----
  for (let i = 0; i < canonicalIds.length; i += READ_CHUNK) {
    const chunk = canonicalIds.slice(i, i + READ_CHUNK);
    await withRetry(() => recomputeCreatorAggregatesMany(chunk));
  }
  log("info", "Split follow-ups done", {
    liveMetricMoved: backup.liveMetricMoved.length,
    liveMetricDeleted: backup.liveMetricDeleted.length,
    rankingMoved: backup.rankingMoved.length,
    totalsRecomputed: canonicalIds.length,
    backup: backupPath,
  });

  // ---- Links and other channels for the contacts concerned ----
  const mergedContacts = new Set(merged.map((m) => Number(m.contactId)));
  const relink = new Set<number>();
  for (const p of applied) {
    if (!mergedContacts.has(Number(p.group.contact_id))) continue;
    for (const c of p.contacts) relink.add(c);
  }
  if (relink.size > 0) {
    await exportOurAccounts(config);
    const plan = (await buildPlan(config)).filter((g) =>
      relink.has(Number(g.contact_id)),
    );
    log("info", "Re-linking the merged contacts", {
      contacts: relink.size,
      found: plan.length,
    });
    await attachSocialLinks(plan, { ...config, limit: null }, snapshot);
  }

  // ---- What is still split, for the nightly parity check ----
  const mergedOthers = new Set(absorbedIds);
  let remainingListed = 0;
  for (const g of groups) {
    const survivors = new Map<string, boolean>();
    for (const m of g.members) {
      const p = profiles.get(m.profile_id);
      if (!p || p.mergedIntoId) continue;
      if (
        !m.tracked &&
        m.tracked_contacts &&
        m.tracked_contacts.length > 0 &&
        !m.tracked_contacts.includes(Number(g.contact_id))
      )
        continue;
      const id = mergedOthers.has(p.id) ? canonicalOf.get(p.id)! : p.id;
      survivors.set(id, (survivors.get(id) ?? false) || p.listed);
    }
    if ([...survivors.values()].filter(Boolean).length >= 2) remainingListed++;
  }
  // A run limited to some contacts says nothing about the rest: only a full
  // run feeds the parity check.
  if (config.contactIds || config.limit || config.pairsFile) {
    log("info", "Split-contacts merge complete (partial run, not recorded)", {
      merged: merged.length,
      errors: backup.errors.length,
      backup: backupPath,
    });
    return;
  }
  const skippedTop = decisions
    .filter((d) => d.action === "skip")
    .sort((a, b) =>
      followerEvidence(b.other) > followerEvidence(a.other) ? 1 : -1,
    )
    .slice(0, 20)
    .map(
      (d) =>
        `${d.contactId} ${d.reason}: ${d.canonical?.slug ?? "-"} / ${d.other.slug}`,
    );
  await prisma.ingestionRun.create({
    data: {
      domain: "identity",
      scope: "contacts",
      jobType: SPLIT_JOB_TYPE,
      status: backup.errors.length === 0 ? "success" : "failed",
      startedAt,
      finishedAt: new Date(),
      recordsScanned: groups.length,
      recordsWritten: merged.length,
      recordsSkipped: decisions.filter((d) => d.action !== "merge").length,
      recordsFailed: backup.errors.length,
      errorSummary: backup.errors.length
        ? backup.errors
            .slice(0, 20)
            .map((e) => `${e.contactId} ${e.otherId}: ${e.error}`)
            .join("\n")
            .slice(0, 2000)
        : null,
      metadata: {
        snapshot,
        splitContacts: groups.length,
        splitListedContacts: listedSplit,
        mergedPairs: merged.length,
        pairs: reasons,
        remainingListedContacts: remainingListed,
        skippedTop,
      },
    },
  });
  log("info", "Split-contacts merge complete", {
    merged: merged.length,
    errors: backup.errors.length,
    remainingListedContacts: remainingListed,
    backup: backupPath,
  });
}

async function main() {
  const config = parseConfig();
  if (!existsSync(config.workDir))
    mkdirSync(config.workDir, { recursive: true });

  const modeFlags = [
    config.socialLinks,
    config.refreshFollowers,
    config.demographics,
    config.mergeSplitContacts,
    config.removeGoneLinks,
  ].filter(Boolean).length;
  if (modeFlags > 1) {
    throw new Error(
      "--social-links, --refresh-followers, --demographics, --merge-split-contacts and --remove-gone-links are separate runs — pass one at a time.",
    );
  }

  const snapshot = resolveSnapshot(config);
  log("info", "Starting SH social-profiles ingestion", {
    snapshot,
    mode: config.refreshFollowers
      ? "refresh-followers"
      : config.socialLinks
        ? "social-links"
        : config.demographics
          ? "demographics"
          : config.mergeSplitContacts
            ? "merge-split-contacts"
            : config.removeGoneLinks
              ? "remove-gone-links"
              : "merge+enrich",
    write: config.write,
    sample: config.sample,
    limit: config.limit,
    workDir: config.workDir,
  });

  if (config.refreshFollowers) {
    const spPath = `${config.workDir}/sp.parquet`;
    if (config.skipExtract) {
      if (!existsSync(spPath)) {
        throw new Error(
          `--skip-extract needs ${spPath} to already exist. Run once without --skip-extract first.`,
        );
      }
      log("info", "Skipping S3 extract — reusing local parquet", { spPath });
    } else {
      extractSocialProfiles(config, snapshot);
    }
    await refreshFollowersFromExport(config, snapshot);
    if (!config.write) {
      log("info", "Dry run complete — pass --write to apply.");
    }
    await prisma.$disconnect();
    return;
  }

  // Only the removal of links gone from the export (the last step of
  // --social-links), against the export already in the work dir.
  if (config.removeGoneLinks) {
    if (!existsSync(`${config.workDir}/sp.parquet`)) {
      throw new Error(
        `--remove-gone-links needs ${config.workDir}/sp.parquet (run --social-links once).`,
      );
    }
    await removeLinksGoneFromExport(config);
    if (!config.write) {
      log("info", "Dry run complete — pass --write to apply.");
    }
    await prisma.$disconnect();
    return;
  }

  if (config.demographics) {
    const spPath = `${config.workDir}/sp.parquet`;
    const cdPath = `${config.workDir}/demographics.parquet`;
    if (config.skipExtract) {
      if (!existsSync(spPath) || !existsSync(cdPath)) {
        throw new Error(
          `--skip-extract needs ${spPath} and ${cdPath} to already exist. Run once without --skip-extract first.`,
        );
      }
      log("info", "Skipping S3 extract — reusing local parquets", {
        spPath,
        cdPath,
      });
    } else {
      extractSocialProfiles(config, snapshot);
      extractDemographics(config, snapshot);
    }
    // The demographics join needs sp.id — extracts made before the id column
    // was added (pre-2026-08-10) lack it; a --skip-extract against one of
    // those would die mid-join with a confusing binder error.
    const hasId = duckdbScalar(
      `SELECT count(*) FROM (DESCRIBE SELECT * FROM read_parquet('${spPath}')) WHERE column_name = 'id';`,
      config.awsProfile,
    );
    if (hasId !== "1") {
      throw new Error(
        `${spPath} has no 'id' column (extracted before demographics support). Re-run without --skip-extract.`,
      );
    }
    await exportOurAccounts(config);
    await applyDemographics(config, snapshot);
    if (!config.write) {
      log("info", "Dry run complete — pass --write to apply.");
    }
    await prisma.$disconnect();
    return;
  }

  if (config.skipExtract) {
    const spPath = `${config.workDir}/sp.parquet`;
    const contactsPath = `${config.workDir}/contacts.parquet`;
    if (!existsSync(spPath) || !existsSync(contactsPath)) {
      throw new Error(
        `--skip-extract needs ${spPath} and ${contactsPath} to already exist. Run once without --skip-extract first.`,
      );
    }
    log("info", "Skipping S3 extract — reusing local parquets", {
      spPath,
      contactsPath,
    });
  } else {
    extractSocialProfiles(config, snapshot);
    extractContacts(config, snapshot);
  }
  if (config.mergeSplitContacts) {
    // DuckDB spills to a .tmp folder in the working directory; keep it in
    // the work dir, not the repo.
    const backupPath = config.backupPath ? resolve(config.backupPath) : null;
    const pairsFile = config.pairsFile ? resolve(config.pairsFile) : null;
    const workDir = resolve(config.workDir);
    process.chdir(workDir);
    await mergeSplitContacts(
      { ...config, workDir, backupPath, pairsFile },
      snapshot,
    );
    if (!config.write) {
      log("info", "Dry run complete — pass --write to apply.");
    }
    await prisma.$disconnect();
    return;
  }

  await exportOurAccounts(config);
  let plan = await buildPlan(config);
  if (config.contactIds) {
    const wanted = config.contactIds;
    plan = plan.filter((g) => wanted.has(Number(g.contact_id)));
    log("info", "Plan limited to --contact-ids", {
      asked: wanted.size,
      found: plan.length,
    });
  }

  if (config.socialLinks) {
    await attachSocialLinks(plan, config, snapshot);
    await removeLinksGoneFromExport(config);
  } else {
    await applyPlan(plan, config);
  }

  if (!config.write) {
    log("info", "Dry run complete — pass --write to apply.");
  }
  await prisma.$disconnect();
}

main().catch(async (err) => {
  log("error", "Fatal", {
    error: err instanceof Error ? err.message : String(err),
  });
  await prisma.$disconnect();
  process.exit(1);
});
