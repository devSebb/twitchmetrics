/**
 * How many creators does the Popular Games overlap estimate get wrong?
 * Read-only sweep, no product code. T-5, step 3 of QA round 3.
 *
 * WHY. For AlphaKep (T-3, .team/logs/T-3-run2.txt) getPopularGames undercounts
 * a game that two channels streamed at once: it spreads each channel's game
 * minutes over the channel's live time and keeps the larger share
 * (popular-games.ts overlapFreeGameAirtime), where SH counts every minute once.
 * This script sizes that across the site, so a fix can be verified on the
 * same cohort afterwards: run it before (writing the cohort), run it again
 * after (reading the cohort), compare.
 *
 * ORACLE. SH's own profile_game files: one row per channel per game per UTC
 * day with `viewership`, one [epochSeconds, viewers] sample per live minute
 * (workers/streamhatchet-profile-game.ts, .team/logs/T-1-run1.txt). A row is
 * usable only if its samples are whole minutes of its own UTC day and the
 * number of DISTINCT minutes equals the row's own game_airtime_minutes (the
 * rule of the importer's minuteIntervalsFromViewership), checked per raw row
 * BEFORE rows of one channel and game, or of aliases of one game, are merged.
 * For a creator, a game and a UTC day, the exact airtime is the number of
 * distinct minutes that any counted channel has a usable sample of that
 * game. Summed over the 30 days, that is the oracle. Nothing is rounded or
 * defaulted on the way in: a null or non-whole airtime, a non-whole timestamp
 * or unparseable viewership makes the row unusable. A creator with ANY
 * unusable row (a game, or the blank game) is not scored at all, so no total,
 * percentage or leaderboard line is partial: listed, exit 1.
 *
 * OURS. getPopularGames itself, called as the page calls it (limit raised so
 * no game is cut), for the same `now`. A game we serve that the oracle lacks,
 * or the reverse, is a row too (the oracle or ours is 0).
 *
 * COHORT. Printed with the SQL that picked it:
 *  - candidates are ranked WITHOUT any platform filter (multi: by SH 30-day
 *    airtime; control: by a seeded hash, above --min-control-airtime), each
 *    within a budget (--multi-budget / --control-budget);
 *  - each candidate is then classified by its COUNTED channels (the service's
 *    own eligibility rule, popular-games.ts L466-505): multi = counted
 *    channels on 2 or more platforms, control = exactly one counted channel.
 *    Candidates are walked in order until the target is met; a target not met
 *    within the budget is reported as incomplete (exit 1).
 *  - a creator is INCOMPARABLE (left out of the cohort and the score, listed
 *    with the reason) when the page serves what the oracle cannot judge:
 *    rows filed under the profile on a channel with no counted account, or
 *    any served game with minutes from rollups, sessions or snapshots (not the
 *    file tier) or from a platform the counted channels are not on.
 *  --cohort-out writes the cohort (creator ids, class, counted channel ids,
 *  window) as pure JSON with cohortComplete: true, and only when selection
 *  met its targets; the production command must use it. The --json output
 *  carries an informational copy and is NOT replayable. --cohort-in reads
 *  only a file written by --cohort-out (cohortComplete must be true) and
 *  validates it before any database work (size, unique creators with ids
 *  lower-cased, channel keys, class vs channels), then reuses exactly those
 *  creators: each class is re-verified against the creator's current counted
 *  channels, and a change in the counted channels or the window fails
 *  comparability (exit 1). live_metrics' newest day does not follow --now and
 *  older rows are deleted, so a cohort is never re-selected later.
 *  - a creator is also INCOMPARABLE (in the cohort, listed, not scored) when
 *    two of its counted channels share a game on a day and the channel's
 *    ShChannelDaily airtime is missing or is not the number of distinct
 *    minutes of ALL that channel's SH samples that day (every game, the blank
 *    one included), or its stored intervals (the minutes the page spreads
 *    over) are missing, invalid or not exactly those minutes.
 *  - the game-name sources (catalog games and aliases) are hashed at the start
 *    and again after the S3 reads; a change is fatal ("rerun").
 *
 * COMPLETENESS (exit 1 on any gap, never dropped silently). Per cohort
 * channel and window day, S3 rows are reconciled with our database's
 * ShChannelGameDaily rows PER GAME (names resolved as the service resolves
 * them, the blank game included) and with the session rollups:
 *   S3 and database agree on every game    ok
 *   S3 rows, none in the database          import gap
 *   database rows, none read from S3       missing S3 part / replaced file
 *   both, a game's minutes differ          disagreement
 *   neither, any rollup minute             missing ACTIVE day (the rollups are
 *                                          built from the sessions)
 *   neither, no rollup minute              genuinely idle (counted, not a gap)
 * Per platform-day: the profile_game import record must be `completed`, and
 * its recorded file count and the number of files in the S3 prefix (glob,
 * listing only) must both exist, be positive whole numbers and be equal (the
 * importer counts non-empty objects; an empty object in the prefix shows as a
 * mismatch, never silently). The importer's own source fingerprint (sha1 of
 * the sorted key:ETag of the non-empty files under the channel prefix and the
 * game prefix, workers/streamhatchet-profile-game.ts importDay) is recomputed
 * from a ListObjectsV2 of the same two prefixes, before and after the read,
 * and must equal the one stored on the import record: a replaced file with the
 * same count is a mismatch. A creator with a gap is incomplete: not scored,
 * listed.
 *
 * SLOW LINKS. Each DuckDB request may take 600 s (DuckDB's default of 30 s
 * limits the whole request, not only a stall) and is retried by DuckDB; a
 * platform-day whose read still fails on a network/IO error (or runs past
 * --file-timeout-min) is read again, 3 attempts in all, each logged. Query,
 * data, credential and missing-object errors are not retried. Listings are
 * retried the same way; a day that cannot be listed is not downloaded. Only a
 * complete attempt's rows are used.
 *
 * ORACLE CACHE (--oracle-cache DIR). A platform-day is saved (one file, mode
 * 0600, an exclusively created random temp file + rename) only if it passes
 * the platform-day checks above (read complete and listing unchanged; import
 * record present and `completed`, its file count and fingerprint equal to
 * S3's) and every row is sound (asked-for id, one row per channel and game,
 * usable samples; also checked on load). The per-channel comparison with our
 * database does NOT block saving: it runs on cached rows every time. An entry
 * holds the cohort rows as DuckDB returned them, no credential and no URL. A later
 * run reuses it only if platform, day, the channel ids asked for, the query
 * text and the live listing (name, size, ETag of every object, taken in that
 * run) are all the same and the entry is intact; otherwise the day is read
 * again and the entry replaced. The listing and all database checks run every
 * time. With --cohort-in the ids asked for are the cohort file's, so old-code
 * and new-code runs share entries. Failed days are never cached, and an
 * interrupted run resumes from what was saved.
 *
 * SCORE per creator x game row, difference = ours - oracle, minutes as served:
 *  Exact    equal. (Strict is the same test: durations have no display slack.)
 *  Material 0 < |difference| <= 1 % of the oracle.
 *  Open     |difference| > 1 % of the oracle (or ours > 0 where the oracle is 0).
 * Per creator: the sum of |ours - oracle| over its games.
 *
 * READ-ONLY by construction.
 *  - Database: every read is its own short transaction that starts with
 *    SET TRANSACTION READ ONLY and checks SHOW transaction_read_only (stops
 *    unless "on"), with a statement timeout; the client is disconnected before
 *    any S3 read. Only findMany/groupBy/findUnique/SELECT, plus the service's
 *    own reads.
 *  - S3: the AWS profile `streamhatchet-readonly`, through the DuckDB CLI that
 *    the importer uses for the very same files (the Twitch days are ~30
 *    Parquet parts with unnamed keys, so the GetObject-only reader of the
 *    other scripts cannot reach them): one glob (listing) and one SELECT per
 *    platform-day (30 days x the platforms the cohort has channels on),
 *    filtered to the cohort's channel ids, so the S3 volume is 30 days x
 *    platforms, never per creator. Each DuckDB child starts with no init file
 *    (-no-init), extension autoinstall and autoload off, httpfs and aws (the
 *    credential_chain secret needs it) required already installed and loaded
 *    explicitly (the script never installs anything), its own private
 *    scratch directory (removed on every path), a minimal environment (no
 *    DATABASE_URL), and is killed on SIGINT/SIGTERM. Before any work a
 *    preflight runs the real CREATE SECRET (no S3 read, nothing printed).
 *  - S3 listing for the fingerprint: ListObjectsV2 only (no object is read),
 *    the same profile, through the S3 SDK of apps/web (resolved as in
 *    alphakep-popular-games.ts).
 *  - Files written: only the --cohort-out file you name (never overwritten)
 *    and, with --oracle-cache, the cache entries in that directory (replaced
 *    when stale).
 *    Output goes to stdout, progress to stderr.
 *
 * One-time setup if the extensions are not installed (the script stops and says so):
 *   duckdb -c "INSTALL httpfs; INSTALL aws"
 *
 * Usage (DATABASE_URL from the env file; it is never printed; needs the
 * `duckdb` CLI and the AWS profile streamhatchet-readonly):
 *   pnpm exec tsx --tsconfig apps/web/tsconfig.json \
 *     --env-file=apps/web/.env.local scripts/qa/popular-games-sweep.ts \
 *     [--now 2026-12-19T12:00:00Z] [--cohort-out cohort.json | --cohort-in cohort.json] \
 *     [--multi 150] [--controls 50] [--seed t5] [--min-control-airtime 600] \
 *     [--multi-budget 2000] [--control-budget 600] [--concurrency 3] \
 *     [--file-timeout-min 60] [--oracle-cache DIR] [--duckdb duckdb] [--json]
 *
 *   --now                  the request time; the window is the 30 complete
 *                          UTC days before its day (as the service). With
 *                          --cohort-in it defaults to the cohort's own and
 *                          must give the same window.
 *   --cohort-out PATH      write the cohort (must not exist yet); required for
 *                          a baseline you want to replay.
 *   --cohort-in PATH       replay a file written by --cohort-out; no candidate
 *                          selection.
 *   --multi / --controls   cohort sizes (default 150 / 50).
 *   --seed                 text that fixes the control sample (default t5).
 *   --min-control-airtime  controls need at least this many SH 30-day airtime
 *                          minutes (default 600 = 10 h).
 *   --multi-budget         most multi candidates examined (default 2000).
 *   --control-budget       most control candidates examined (default 600).
 *   --concurrency          platform-days read at once (default 3).
 *   --file-timeout-min     per read attempt of a platform-day (default 60).
 *   --oracle-cache DIR     save and reuse platform-days read from S3 (above).
 *   --duckdb               the CLI to run (default duckdb).
 *   --json                 also print the full result as JSON.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";
import type { Platform, Prisma, PrismaClient } from "@prisma/client";

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTES_PER_DAY = 1440;
const BUCKET = "streamhatchet-aggregations";
const AWS_PROFILE = "streamhatchet-readonly";
const AWS_REGION = "us-east-1";
const SENTINEL = "__T5_DONE__";
/** The most creators and bytes a --cohort-in file may hold. */
const MAX_COHORT_CREATORS = 1000;
const MAX_COHORT_BYTES = 8 * 1024 * 1024;
/** The id forms SH uses (numeric, YouTube UC..., Kick); anything else stops the run. */
const SAFE_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORTED: Platform[] = ["kick", "twitch", "youtube"];
const EXTENSIONS_INSTALL = `duckdb -c "INSTALL httpfs; INSTALL aws"`;
type ShPlatform = "twitch" | "kick" | "yt";
const CHANNEL_FOLDER: Record<ShPlatform, string> = {
  twitch: "twitch_helix",
  kick: "kick",
  yt: "yt",
};
/** popular-games.ts PROFILE_FILE_PLATFORM. */
const FILE_PLATFORM: Partial<Record<Platform, ShPlatform>> = {
  kick: "kick",
  twitch: "twitch",
  youtube: "yt",
};
const INTERNAL_PLATFORM: Record<ShPlatform, Platform> = {
  kick: "kick",
  twitch: "twitch",
  yt: "youtube",
};

/**
 * The services, loaded only once DATABASE_URL is known to be set: loading the
 * Prisma client reads packages/database/.env for a variable the environment
 * lacks (same as scripts/qa/alphakep-popular-games.ts).
 */
const loadServices = async () => ({
  prismaPkg: await import("@prisma/client"),
  popular: await import("../../apps/web/src/server/services/popular-games"),
  elig: await import("../../apps/web/src/server/services/creator-channel-eligibility"),
  names:
    await import("../../apps/web/src/server/services/streamhatchet/game-names"),
  liveMetrics:
    await import("../../apps/web/src/server/services/streamhatchet/live-metrics"),
  identity:
    await import("../../apps/web/src/server/services/streamhatchet-identity"),
  discovery:
    await import("../../apps/web/src/server/services/streamhatchet/game-discovery"),
});
type S = Awaited<ReturnType<typeof loadServices>>;

// ---------------------------------------------------------------- arguments

type Args = {
  now: Date;
  nowGiven: boolean;
  multi: number;
  controls: number;
  seed: string;
  minControlAirtime: number;
  multiBudget: number;
  controlBudget: number;
  concurrency: number;
  fileTimeoutMs: number;
  duckdb: string;
  cohortOut: string | null;
  cohortIn: string | null;
  oracleCache: string | null;
  json: boolean;
};

const USAGE =
  "usage: popular-games-sweep.ts [--now ISO] [--cohort-out PATH | --cohort-in PATH] [--multi N] [--controls N] " +
  "[--seed TEXT] [--min-control-airtime MIN] [--multi-budget N] [--control-budget N] [--concurrency N] " +
  "[--file-timeout-min N] [--oracle-cache DIR] [--duckdb PATH] [--json]";

function intArg(
  value: string | undefined,
  flag: string,
  def: number,
  min: number,
  max: number,
): number {
  const n = value === undefined ? def : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${flag}: an integer from ${min} to ${max}`);
  }
  return n;
}

function parseArgs(argv: string[]): Args {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseNodeArgs({
      args: argv,
      options: {
        now: { type: "string" },
        multi: { type: "string" },
        controls: { type: "string" },
        seed: { type: "string" },
        "min-control-airtime": { type: "string" },
        "multi-budget": { type: "string" },
        "control-budget": { type: "string" },
        concurrency: { type: "string" },
        "file-timeout-min": { type: "string" },
        duckdb: { type: "string" },
        "cohort-out": { type: "string" },
        "cohort-in": { type: "string" },
        "oracle-cache": { type: "string" },
        json: { type: "boolean" },
      },
      strict: true,
    }));
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${USAGE}`,
    );
  }
  const str = (k: string) =>
    typeof values[k] === "string" ? (values[k] as string) : undefined;
  const now = new Date(str("now") ?? Date.now());
  if (Number.isNaN(now.getTime()))
    throw new Error(`--now: not a date: "${str("now")}"`);
  const seed = str("seed") ?? "t5";
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(seed))
    throw new Error("--seed: 1-40 letters, digits, _ . -");
  const duckdb = str("duckdb") ?? "duckdb";
  if (!/^[A-Za-z0-9_./~+-]{1,200}$/.test(duckdb))
    throw new Error("--duckdb: a plain path or command name");
  const cohortOut = str("cohort-out") ? resolvePath(str("cohort-out")!) : null;
  const cohortIn = str("cohort-in") ? resolvePath(str("cohort-in")!) : null;
  if (cohortOut && cohortIn)
    throw new Error("--cohort-out and --cohort-in cannot be combined");
  return {
    now,
    nowGiven: str("now") !== undefined,
    multi: intArg(str("multi"), "--multi", 150, 1, 1000),
    controls: intArg(str("controls"), "--controls", 50, 0, 1000),
    seed,
    minControlAirtime: intArg(
      str("min-control-airtime"),
      "--min-control-airtime",
      600,
      0,
      1_000_000,
    ),
    multiBudget: intArg(str("multi-budget"), "--multi-budget", 2000, 1, 20_000),
    controlBudget: intArg(
      str("control-budget"),
      "--control-budget",
      600,
      1,
      20_000,
    ),
    concurrency: intArg(str("concurrency"), "--concurrency", 3, 1, 8),
    fileTimeoutMs:
      intArg(str("file-timeout-min"), "--file-timeout-min", 60, 1, 240) *
      60_000,
    duckdb,
    cohortOut,
    cohortIn,
    oracleCache: str("oracle-cache") ? resolvePath(str("oracle-cache")!) : null,
    json: values.json === true,
  };
}

// ------------------------------------------------------------------ helpers

const dayKeyOf = (date: Date) => date.toISOString().slice(0, 10);

function utcDays(since: Date, until: Date): Date[] {
  const days: Date[] = [];
  for (let t = since.getTime(); t < until.getTime(); t += DAY_MS)
    days.push(new Date(t));
  return days;
}

const num = (n: number, digits = 1) =>
  Number.isFinite(n) ? n.toFixed(digits) : "—";
const signed = (n: number, digits = 0) =>
  `${n > 0 ? "+" : ""}${num(n, digits)}`;
const pct = (n: number, digits = 1) =>
  Number.isFinite(n) ? `${(n * 100).toFixed(digits)}%` : "∞";
const share = (part: number, whole: number) =>
  whole > 0 ? pct(part / whole) : "—";
const log = (message: string) =>
  console.error(`[popular-games-sweep] ${message}`);

function table(headers: string[], rows: (string | number)[][]): string {
  if (rows.length === 0) return "_none_\n";
  const esc = (v: string | number) =>
    String(v).replace(/\|/g, "\\|").replace(/\n/g, " ");
  return (
    [
      `| ${headers.join(" | ")} |`,
      `| ${headers.map(() => "---").join(" | ")} |`,
      ...rows.map((row) => `| ${row.map(esc).join(" | ")} |`),
    ].join("\n") + "\n"
  );
}

/** An error text with secrets removed: database URLs, URL credentials, keys. */
function redact(error: unknown): string {
  const name = error instanceof Error ? error.name : "Error";
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "unknown error";
  let text = `${name}: ${message}`;
  for (const secret of [process.env.DATABASE_URL, process.env.DIRECT_URL]) {
    if (secret && secret.length >= 4)
      text = text.split(secret).join("[redacted]");
  }
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(
      /\b(client_secret|access_token|refresh_token|token|password|secret|aws_secret_access_key|aws_session_token|X-Amz-Credential|X-Amz-Signature|X-Amz-Security-Token)=[^\s&]+/gi,
      "$1=[redacted]",
    )
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted key id]")
    .replace(/[^\P{Cc}\n]|\p{Cf}/gu, " ")
    .slice(0, 600);
}

const POPCOUNT = (() => {
  const t = new Uint8Array(256);
  for (let i = 1; i < 256; i++) t[i] = (t[i >> 1] ?? 0) + (i & 1);
  return t;
})();
const BITMAP_BYTES = MINUTES_PER_DAY / 8;
const popcount = (bits: Uint8Array) => {
  let n = 0;
  for (let i = 0; i < bits.length; i++) n += POPCOUNT[bits[i]!]!;
  return n;
};

function git(args: string[]): string {
  try {
    // --no-optional-locks: even `status` must not refresh the index.
    return execFileSync("git", ["--no-optional-locks", ...args], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
  } catch {
    return "unknown";
  }
}

// -------------------------------------------------------------------- cohort

type Cls = "multi" | "control";
type Channel = {
  /** `${internal platform}:${platformUserId}`, the service's channel key. */
  key: string;
  platform: Platform;
  shPlatform: ShPlatform;
  userId: string;
  username: string | null;
};
type Creator = {
  profileId: string;
  slug: string;
  displayName: string;
  cls: Cls;
  airtime30d: number;
  poolRank: number;
  channels: Channel[];
  excluded: string[];
  authoritative: boolean;
  /** What getPopularGames serves: normalised game name -> name and minutes. */
  served: Map<string, { name: string; minutes: number }>;
  /**
   * ShChannelGameDaily airtime per counted channel, day and resolved game key
   * ("" is the blank game), the names resolved as the service resolves them.
   */
  dbGames: Map<string, Map<string, Map<string, number>>>;
  /**
   * ShChannelDaily airtime per counted channel and day: the live time the
   * service spreads a channel's game minutes over. A day with two rows
   * (not expected: the table is unique per channel and day) is NaN.
   */
  channelDaily: Map<string, Map<string, number>>;
  /**
   * ShChannelDaily.intervals as stored (raw JSON): WHICH minutes the service
   * reads as the channel's live time (liveIntervalsFromChannelDays).
   */
  dailyIntervals: Map<string, Map<string, unknown>>;
  /** Session-rollup minutes per counted channel and day (liveness signal). */
  activeByDay: Map<string, Map<string, number>>;
};
type Extra = { key: string; minutes: number };
type Incomparable = {
  profileId: string;
  slug: string;
  cls: Cls;
  reason: string;
  extra: Extra[];
};
type PoolRow = { profileId: string; airtime30d: number };
type Pool = {
  label: Cls;
  budget: number;
  text: string;
  values: unknown[];
  candidates: number;
  examined: number;
};
type ImportRecord = {
  status: string;
  files: number | null;
  /** The importer's source fingerprint (StreamHatchetSourceObject.etag). */
  etag: string | null;
  lastImportedAt: string | null;
};
type Plan = {
  source: "selected" | "cohort-in";
  cohortPath: string | null;
  cohortCreatedAt: string | null;
  liveDate: string;
  since: Date;
  until: Date;
  creators: Creator[];
  pools: Pool[];
  rejected: Record<Cls, Map<string, number>>;
  shortfall: Record<Cls, number>;
  incomparable: Incomparable[];
  /** --cohort-in only: what differs from the cohort file. */
  comparability: string[];
  notes: string[];
  imports: Map<string, ImportRecord>;
  resolveGame: ResolveGame;
  /** Hash of the catalog games and aliases the resolver was built from (at sweep start). */
  nameFingerprint: string;
  /** --cohort-out was written in this run. */
  cohortWritten: boolean;
  /** Set at the end of the sweep when the catalog is no longer what it was (fatal). */
  nameCatalogProblem: string | null;
};

/** A hash of the sources every game name is resolved through (catalog games and aliases). */
function nameFingerprint(sources: {
  games: unknown[];
  aliases: unknown[];
}): string {
  const lines = (list: unknown[]) =>
    list
      .map((x) =>
        JSON.stringify(x, (_k, v) =>
          typeof v === "bigint" ? v.toString() : v,
        ),
      )
      .sort()
      .join("\n");
  return createHash("sha1")
    .update(`${lines(sources.games)}\n--\n${lines(sources.aliases)}`)
    .digest("hex");
}

/** The replayable cohort file (--cohort-out / --cohort-in). */
type CohortFile = {
  version: 1;
  /** Written only for a complete roster; --cohort-in refuses anything else. */
  cohortComplete: true;
  createdAt: string;
  revision: string;
  now: string;
  window: { since: string; untilExclusive: string };
  liveMetricsDate: string;
  seed: string;
  creators: {
    profileId: string;
    slug: string;
    displayName: string;
    cls: Cls;
    airtime30d: number;
    poolRank: number;
    authoritative: boolean;
    channels: {
      key: string;
      platform: Platform;
      userId: string;
      username: string | null;
    }[];
  }[];
};

function cohortFileOf(plan: Plan, args: Args): CohortFile {
  return {
    version: 1,
    cohortComplete: true,
    createdAt: new Date().toISOString(),
    revision: git(["rev-parse", "HEAD"]),
    now: args.now.toISOString(),
    window: {
      since: dayKeyOf(plan.since),
      untilExclusive: dayKeyOf(plan.until),
    },
    liveMetricsDate: plan.liveDate,
    seed: args.seed,
    creators: plan.creators.map((c) => ({
      profileId: c.profileId,
      slug: c.slug,
      displayName: c.displayName,
      cls: c.cls,
      airtime30d: c.airtime30d,
      poolRank: c.poolRank,
      authoritative: c.authoritative,
      channels: c.channels.map((ch) => ({
        key: ch.key,
        platform: ch.platform,
        userId: ch.userId,
        username: ch.username,
      })),
    })),
  };
}

/**
 * A cohort file written by --cohort-out (pure JSON; nothing else is accepted),
 * validated before any database work: complete roster, size caps, unique
 * creators (ids lower-cased first), channel keys that match their platform
 * and id, and a class that fits the saved channels.
 */
function readCohortFile(path: string): CohortFile {
  const bad = (why: string): never => {
    throw new Error(
      `--cohort-in: ${path} is not a usable cohort file (${why})`,
    );
  };
  let raw: unknown;
  try {
    if (statSync(path).size > MAX_COHORT_BYTES)
      bad(`larger than ${MAX_COHORT_BYTES} bytes`);
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("--cohort-in:"))
      throw error;
    throw new Error(`--cohort-in: cannot read ${path}: ${redact(error)}`);
  }
  const o = raw as Partial<CohortFile> | null;
  const isDay = (v: unknown) =>
    typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (
    !o ||
    o.version !== 1 ||
    typeof o.now !== "string" ||
    Number.isNaN(Date.parse(o.now))
  ) {
    bad(
      "version or now; only a file written by --cohort-out is accepted, not the --json output",
    );
  }
  const file = o as CohortFile;
  if ((file as { cohortComplete?: unknown }).cohortComplete !== true)
    bad("cohortComplete is not true");
  if (
    !file.window ||
    !isDay(file.window.since) ||
    !isDay(file.window.untilExclusive)
  )
    bad("window");
  if (!isDay(file.liveMetricsDate)) bad("liveMetricsDate");
  if (
    !Array.isArray(file.creators) ||
    file.creators.length === 0 ||
    file.creators.length > MAX_COHORT_CREATORS
  ) {
    bad(`creators: 1 to ${MAX_COHORT_CREATORS} expected`);
  }
  const ids = new Set<string>();
  for (const c of file.creators) {
    if (!c || typeof c.profileId !== "string" || !UUID.test(c.profileId))
      bad("creator id");
    // One spelling everywhere: the duplicate check and the database lookups.
    c.profileId = c.profileId.toLowerCase();
    if (ids.has(c.profileId)) bad(`creator ${c.profileId} listed twice`);
    ids.add(c.profileId);
    if (typeof c.slug !== "string" || typeof c.displayName !== "string")
      bad(`creator ${c.profileId} name`);
    if (c.cls !== "multi" && c.cls !== "control")
      bad(`creator ${c.profileId} class`);
    if (
      !Number.isFinite(c.airtime30d) ||
      !Number.isInteger(c.poolRank) ||
      typeof c.authoritative !== "boolean"
    ) {
      bad(`creator ${c.profileId} airtime, rank or eligibility flag`);
    }
    if (
      !Array.isArray(c.channels) ||
      c.channels.length === 0 ||
      c.channels.length > 50
    )
      bad(`creator ${c.profileId} channels`);
    const keys = new Set<string>();
    for (const ch of c.channels) {
      if (typeof ch.userId !== "string" || !SAFE_ID.test(ch.userId))
        bad(`creator ${c.profileId} channel id`);
      if (
        !SUPPORTED.includes(ch.platform) ||
        ch.key !== `${ch.platform}:${ch.userId}`
      )
        bad(`creator ${c.profileId} channel key`);
      if (keys.has(ch.key))
        bad(`creator ${c.profileId} channel ${ch.key} listed twice`);
      keys.add(ch.key);
    }
    const platforms = new Set(c.channels.map((ch) => ch.platform));
    if (c.cls === "control" && c.channels.length !== 1)
      bad(`control ${c.profileId} must have exactly one channel`);
    if (c.cls === "multi" && platforms.size < 2)
      bad(`multi ${c.profileId} must have channels on 2 or more platforms`);
  }
  return file;
}

/** One short read-only transaction. Postgres refuses any write in it. */
async function readOnly<T>(
  s: S,
  prisma: PrismaClient,
  statementSeconds: 60 | 180,
  run: (tx: PrismaClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      // First statement: Postgres rejects any write after it.
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      // Proof, not trust: stop unless Postgres reports it read-only.
      const state = await tx.$queryRaw<
        { transaction_read_only: string }[]
      >`SHOW transaction_read_only`;
      if (state[0]?.transaction_read_only !== "on") {
        throw new Error("transaction is not read-only; nothing was read");
      }
      await tx.$executeRawUnsafe(
        `SET LOCAL statement_timeout = '${statementSeconds}s'`,
      );
      return run(tx as unknown as PrismaClient);
    },
    {
      isolationLevel:
        s.prismaPkg.Prisma.TransactionIsolationLevel.RepeatableRead,
      maxWait: 10_000,
      timeout: (statementSeconds + 60) * 1000,
    },
  );
}

/**
 * The candidates: creators of the newest completed live_metrics day, ranked
 * with NO platform filter (the counted-channel check classifies them
 * afterwards). Profiles merged into another are left out (the page does not
 * serve them).
 */
function poolQuery(
  s: S,
  cls: Cls,
  liveDate: string,
  limit: number,
  args: Args,
): { text: string; values: unknown[]; sql: Prisma.Sql } {
  const { Prisma } = s.prismaPkg;
  const head = Prisma.sql`
    SELECT c."creatorProfileId"::text AS "profileId",
           max(c."airtimeMinutes30d")::int AS "airtime30d"
    FROM "ShLiveMetric" c
    JOIN "CreatorProfile" cp ON cp.id = c."creatorProfileId" AND cp."mergedIntoId" IS NULL
    WHERE c.date = ${liveDate}::date AND c.level = 'creator' AND c."airtimeMinutes30d" > 0`;
  const sql =
    cls === "multi"
      ? Prisma.sql`${head}
    GROUP BY c."creatorProfileId"
    ORDER BY max(c."airtimeMinutes30d") DESC, c."creatorProfileId"::text
    LIMIT ${limit}`
      : Prisma.sql`${head} AND c."airtimeMinutes30d" >= ${args.minControlAirtime}
    GROUP BY c."creatorProfileId"
    ORDER BY md5(c."creatorProfileId"::text || ${args.seed}::text)
    LIMIT ${limit}`;
  return { text: sql.text, values: sql.values, sql };
}

async function buildCohort(
  s: S,
  prisma: PrismaClient,
  args: Args,
  cohortIn: CohortFile | null,
): Promise<Plan> {
  const since = s.popular.popularGamesWindowStart(args.now);
  const until = s.popular.popularGamesWindowEnd(args.now);
  const days = utcDays(since, until);

  const setup = await readOnly(s, prisma, 60, async (tx) => ({
    date: cohortIn ? null : await s.liveMetrics.getLiveMetricsDate(tx),
    sources: await s.names.loadGameNameSources(tx),
  }));
  if (!cohortIn && !setup.date)
    throw new Error("no completed live_metrics import");
  const liveDate = cohortIn ? cohortIn.liveMetricsDate : dayKeyOf(setup.date!);
  const index = s.names.indexGamesByName(
    setup.sources.games,
    setup.sources.aliases,
  );
  const catalogNameById = new Map(
    setup.sources.games.map((g) => [g.id, g.name]),
  );
  // popular-games.ts L705-716: the catalog game a name resolves to, else the
  // name as filed; the key is the normalised name rankPopularGameContributions
  // groups by. The blank game (not served) keeps the key "".
  const resolveGame: ResolveGame = (name, platform) => {
    if (!name.trim()) return { key: "", name: "" };
    const gameId = s.names.gameIdForName(index, name, platform);
    const catalog = gameId ? catalogNameById.get(gameId) : undefined;
    const resolved = (catalog ?? name).trim();
    return { key: s.names.normalizePopularGameName(resolved), name: resolved };
  };

  const plan: Plan = {
    source: cohortIn ? "cohort-in" : "selected",
    cohortPath: args.cohortIn,
    cohortCreatedAt: cohortIn?.createdAt ?? null,
    liveDate,
    since,
    until,
    creators: [],
    pools: [],
    rejected: { multi: new Map(), control: new Map() },
    shortfall: { multi: 0, control: 0 },
    incomparable: [],
    comparability: [],
    notes: [],
    imports: new Map(),
    resolveGame,
    nameFingerprint: nameFingerprint(setup.sources),
    nameCatalogProblem: null,
    cohortWritten: false,
  };
  const evaluate = (cand: PoolRow, cls: Cls, rank: number) =>
    readOnly(s, prisma, 180, (tx) =>
      evaluateCandidate(
        s,
        tx,
        cand,
        cls,
        true,
        rank,
        args.now,
        since,
        until,
        days,
        resolveGame,
      ),
    );

  if (cohortIn) {
    for (const [i, fc] of cohortIn.creators.entries()) {
      // The class is re-verified against the creator's current counted channels.
      const r = await evaluate(
        { profileId: fc.profileId, airtime30d: fc.airtime30d },
        fc.cls,
        fc.poolRank,
      );
      if (!("creator" in r)) {
        plan.comparability.push(`${fc.slug}: ${r.reason}`);
        if (r.incomparable) {
          plan.incomparable.push({
            profileId: fc.profileId,
            slug: fc.slug,
            cls: fc.cls,
            reason: r.reason,
            extra: r.incomparable.extra,
          });
        }
        continue;
      }
      const was = fc.channels.map((c) => c.key).sort();
      const now = r.creator.channels.map((c) => c.key).sort();
      if (was.join("|") !== now.join("|")) {
        plan.comparability.push(
          `${fc.slug}: counted channels changed (cohort file: ${was.join(", ")}; now: ${now.join(", ")})`,
        );
        continue;
      }
      if (r.creator.authoritative !== fc.authoritative) {
        plan.notes.push(
          `${fc.slug}: eligibility ${fc.authoritative ? "was" : "was not"} authoritative, now ${r.creator.authoritative ? "is" : "is not"} (same counted channels).`,
        );
      }
      plan.creators.push({
        ...r.creator,
        cls: fc.cls,
        airtime30d: fc.airtime30d,
        poolRank: fc.poolRank,
      });
      if ((i + 1) % 25 === 0)
        log(
          `cohort-in: ${i + 1}/${cohortIn.creators.length} creators re-checked`,
        );
    }
  } else {
    for (const cls of ["multi", "control"] as const) {
      const target = cls === "multi" ? args.multi : args.controls;
      if (target === 0) continue;
      const budget = cls === "multi" ? args.multiBudget : args.controlBudget;
      const q = poolQuery(s, cls, liveDate, budget, args);
      const rows = await readOnly(s, prisma, 180, (tx) =>
        tx.$queryRaw<PoolRow[]>(q.sql),
      );
      const pool: Pool = {
        label: cls,
        budget,
        text: q.text,
        values: q.values,
        candidates: rows.length,
        examined: 0,
      };
      plan.pools.push(pool);
      log(
        `${cls}: ${rows.length} candidates (budget ${budget}, target ${target})`,
      );

      const taken = new Set(plan.creators.map((c) => c.profileId));
      let accepted = 0;
      for (const [i, cand] of rows.entries()) {
        if (accepted >= target) break;
        pool.examined += 1;
        if (taken.has(cand.profileId)) continue;
        const r = await evaluate(cand, cls, i + 1);
        if (!("creator" in r)) {
          plan.rejected[cls].set(
            r.reason,
            (plan.rejected[cls].get(r.reason) ?? 0) + 1,
          );
          if (r.incomparable) {
            plan.incomparable.push({
              profileId: cand.profileId,
              slug: r.slug ?? cand.profileId,
              cls,
              reason: r.reason,
              extra: r.incomparable.extra,
            });
          }
          continue;
        }
        taken.add(cand.profileId);
        plan.creators.push(r.creator);
        accepted += 1;
        if (accepted % 10 === 0 || accepted === target)
          log(
            `${cls}: ${accepted}/${target} accepted after ${pool.examined} candidates`,
          );
      }
      plan.shortfall[cls] = Math.max(0, target - accepted);
    }
  }

  // The import records of every platform-day the cohort will be read for.
  const platforms = [
    ...new Set(
      plan.creators.flatMap((c) => c.channels.map((ch) => ch.shPlatform)),
    ),
  ];
  const records = await readOnly(s, prisma, 60, (tx) =>
    tx.streamHatchetSourceObject.findMany({
      where: {
        bucket: BUCKET,
        dataset: "profile_game",
        platform: { in: platforms },
        partitionDate: { in: days },
      },
      select: {
        platform: true,
        partitionDate: true,
        status: true,
        metadata: true,
        etag: true,
        lastImportedAt: true,
      },
    }),
  );
  for (const r of records) {
    if (!r.platform || !r.partitionDate) continue;
    const k = `${r.platform} ${dayKeyOf(r.partitionDate)}`;
    const files = (r.metadata as { files?: unknown } | null)?.files;
    const prev = plan.imports.get(k);
    // Two records for one platform-day: keep the worse status, and no
    // fingerprint unless they agree.
    if (prev && prev.status !== "completed") continue;
    plan.imports.set(k, {
      status: prev
        ? r.status === "completed"
          ? "completed"
          : r.status
        : r.status,
      files:
        typeof files === "number" && Number.isInteger(files) && files > 0
          ? files
          : null,
      etag: prev && prev.etag !== r.etag ? null : (r.etag ?? null),
      lastImportedAt: r.lastImportedAt?.toISOString() ?? null,
    });
  }
  return plan;
}

/** An SH game name on a platform -> its key (the catalog game, as the service resolves it) and name. "" = blank game. */
type ResolveGame = (
  name: string,
  platform: Platform,
) => { key: string; name: string };

type Eval =
  | { creator: Creator }
  | { reason: string; slug?: string; incomparable?: { extra: Extra[] } };

/**
 * The service's own steps (popular-games.ts L466-505) to decide the counted
 * channels, then (when `enforce`) the cohort-class test, then the comparable
 * check, the completeness inputs, and what the page serves.
 */
async function evaluateCandidate(
  s: S,
  tx: PrismaClient,
  cand: PoolRow,
  cls: Cls,
  enforce: boolean,
  poolRank: number,
  now: Date,
  since: Date,
  until: Date,
  days: Date[],
  resolveGame: ResolveGame,
): Promise<Eval> {
  const id = cand.profileId;
  const profile = await tx.creatorProfile.findUnique({
    where: { id },
    select: { slug: true, displayName: true, mergedIntoId: true },
  });
  if (!profile) return { reason: "profile not found" };
  if (profile.mergedIntoId)
    return { reason: "profile merged into another", slug: profile.slug };

  const accounts = await tx.platformAccount.findMany({
    where: {
      creatorProfile: { OR: [{ id }, { mergedIntoId: id }] },
      platform: { in: SUPPORTED },
    },
    select: {
      creatorProfileId: true,
      platform: true,
      platformUserId: true,
      platformUsername: true,
    },
  });
  const eligibility = await s.elig.loadChannelEligibility(
    tx,
    id,
    accounts.map(({ creatorProfileId, platform, platformUserId }) => ({
      creatorProfileId,
      platform,
      platformUserId,
    })),
    now,
  );
  const counted = accounts.filter((a) =>
    eligibility.authoritative
      ? !eligibility.excludedFromStreams.has(
          s.elig.channelKey(a.platform, a.platformUserId),
        )
      : a.creatorProfileId === id,
  );
  const channels: Channel[] = [];
  for (const a of counted) {
    const shPlatform = FILE_PLATFORM[a.platform];
    if (!shPlatform) continue;
    if (!SAFE_ID.test(a.platformUserId)) {
      throw new Error(
        `channel id of profile ${id} has unexpected characters: refusing to build a query from it`,
      );
    }
    const key = `${a.platform}:${a.platformUserId}`;
    if (channels.some((c) => c.key === key)) continue;
    channels.push({
      key,
      platform: a.platform,
      shPlatform,
      userId: a.platformUserId,
      username: a.platformUsername,
    });
  }
  if (channels.length === 0)
    return { reason: "no counted channel", slug: profile.slug };
  const platforms = new Set(channels.map((c) => c.platform));
  if (enforce && cls === "multi" && platforms.size < 2) {
    return {
      reason: "fewer than 2 platforms among counted channels",
      slug: profile.slug,
    };
  }
  if (enforce && cls === "control" && channels.length !== 1) {
    return { reason: "not exactly one counted channel", slug: profile.slug };
  }

  // What the service reads for the profile's file rows: the counted accounts'
  // identities and anything filed under the profile itself.
  const identities = channels.map((c) => ({
    platform: c.shPlatform,
    platformUserId: c.userId,
  }));
  const sums = await tx.shChannelGameDaily.groupBy({
    by: ["platform", "platformUserId", "date", "gameName"],
    where: {
      date: { in: days },
      OR: [{ creatorProfileId: id }, ...identities],
    },
    _sum: { airtimeMinutes: true },
  });
  // channel -> day -> resolved game key -> minutes (the names resolved as
  // getPopularGames resolves them, on the channel's own platform).
  const dbGames = new Map<string, Map<string, Map<string, number>>>();
  const extraBy = new Map<string, number>();
  const channelByKey = new Map(channels.map((c) => [c.key, c]));
  for (const row of sums) {
    const key = s.elig.channelKey(row.platform, row.platformUserId);
    const minutes = row._sum.airtimeMinutes ?? 0;
    const channel = channelByKey.get(key);
    if (channel) {
      const day = dayKeyOf(row.date);
      const gameKey = resolveGame(row.gameName, channel.platform).key;
      const perDay = dbGames.get(key) ?? new Map<string, Map<string, number>>();
      const perGame = perDay.get(day) ?? new Map<string, number>();
      perGame.set(gameKey, (perGame.get(gameKey) ?? 0) + minutes);
      perDay.set(day, perGame);
      dbGames.set(key, perDay);
    } else if (!eligibility.excludedFromStreams.has(key)) {
      extraBy.set(key, (extraBy.get(key) ?? 0) + minutes);
    }
  }
  if (extraBy.size > 0) {
    // Served by the page, absent from the oracle: not comparable.
    return {
      reason:
        "rows filed under the profile on channels without a counted account",
      slug: profile.slug,
      incomparable: {
        extra: [...extraBy].map(([key, minutes]) => ({ key, minutes })),
      },
    };
  }

  const dailyRows = await tx.shChannelDaily.findMany({
    where: { date: { in: days }, OR: identities },
    select: {
      platform: true,
      platformUserId: true,
      date: true,
      airtimeMinutes: true,
      intervals: true,
    },
  });
  const channelDaily = new Map<string, Map<string, number>>();
  const dailyIntervals = new Map<string, Map<string, unknown>>();
  for (const row of dailyRows) {
    const key = s.elig.channelKey(row.platform, row.platformUserId);
    if (!channelByKey.has(key)) continue;
    const perDay = channelDaily.get(key) ?? new Map<string, number>();
    const day = dayKeyOf(row.date);
    perDay.set(day, perDay.has(day) ? NaN : row.airtimeMinutes);
    channelDaily.set(key, perDay);
    const perDayIntervals =
      dailyIntervals.get(key) ?? new Map<string, unknown>();
    perDayIntervals.set(day, row.intervals);
    dailyIntervals.set(key, perDayIntervals);
  }

  // Liveness from the session rollups: tells an idle channel-day from a
  // missing active one.
  const rollups = await tx.channelGameDailyRollup.groupBy({
    by: ["platform", "platformUserId", "date"],
    where: {
      date: { gte: since, lt: until },
      OR: channels.flatMap((c) =>
        s.identity
          .streamHatchetPlatforms(c.platform)
          .map((platform) => ({ platform, platformUserId: c.userId })),
      ),
    },
    _sum: { airtimeMinutes: true },
  });
  const activeByDay = new Map<string, Map<string, number>>();
  for (const row of rollups) {
    const key = s.elig.channelKey(row.platform, row.platformUserId);
    const perDay = activeByDay.get(key) ?? new Map<string, number>();
    perDay.set(
      dayKeyOf(row.date),
      (perDay.get(dayKeyOf(row.date)) ?? 0) + (row._sum.airtimeMinutes ?? 0),
    );
    activeByDay.set(key, perDay);
  }

  // Exactly as the page: all games (limit raised so none is cut).
  const served = await s.popular.getPopularGames(tx, {
    creatorProfileId: id,
    limit: 100_000,
    now,
  });
  // File-tier rows count minutes only (no sessions, no observations, measured).
  // Anything else came from rollups, sessions or snapshots, or from a platform
  // the counted channels are not on: the oracle cannot judge it.
  const notFile = served.filter(
    (g) =>
      g.streamCount > 0 ||
      g.observationCount > 0 ||
      g.measurement !== "measured" ||
      g.platforms.some((p) => !platforms.has(p)),
  );
  if (notFile.length > 0) {
    return {
      reason:
        "served minutes from rollups, sessions, snapshots or a non-counted platform (not the file tier)",
      slug: profile.slug,
      incomparable: { extra: [] },
    };
  }
  const servedMap = new Map<string, { name: string; minutes: number }>();
  for (const g of served) {
    const key = s.names.normalizePopularGameName(g.gameName);
    const prev = servedMap.get(key);
    servedMap.set(key, {
      name: g.gameName,
      minutes: (prev?.minutes ?? 0) + g.airtimeMinutes,
    });
  }
  return {
    creator: {
      profileId: id,
      slug: profile.slug,
      displayName: profile.displayName,
      cls,
      airtime30d: cand.airtime30d,
      poolRank,
      channels,
      excluded: [...eligibility.excludedFromStreams],
      authoritative: eligibility.authoritative,
      served: servedMap,
      dbGames,
      channelDaily,
      dailyIntervals,
      activeByDay,
    },
  };
}

// ------------------------------------------------------------------- oracle

/** One channel x game x UTC day: the minutes with a usable sample, as a bitmap. */
type DayEntry = { bits: Uint8Array; airtimeSum: number };
type FileRun = {
  shPlatform: ShPlatform;
  day: string;
  status: "ok" | "missing" | "error";
  error: string | null;
  rows: number;
  /** Files the prefix holds now (glob), against the importer's record. */
  globFiles: number | null;
  /** The importer's source fingerprint of the prefixes as listed now (null: see fingerprintWhy). */
  fingerprint: string | null;
  fingerprintWhy: string | null;
  /** Rows from --oracle-cache, or read from S3 in this run. */
  source: "cache" | "read";
  /** DuckDB read attempts in this run (0: cache hit, or the listing failed). */
  attempts: number;
  seconds: number;
};
type IncompleteRow = {
  channel: string;
  day: string;
  game: string;
  /** "" for the blank game. */
  gameKey: string;
  airtime: number | null;
  distinct: number;
  why: string;
};
type Oracle = {
  /** channel key -> game key -> day -> entry */
  byChannel: Map<string, Map<string, Map<string, DayEntry>>>;
  display: Map<string, string>;
  /** channel key -> day -> game key -> Σ game_airtime_minutes of the S3 rows (blank game "" too). */
  s3Games: Map<string, Map<string, Map<string, number>>>;
  /** channel key -> day -> the minutes of every usable row of the channel (all games, blank too). */
  dayUnion: Map<string, Map<string, Uint8Array>>;
  blank: Map<string, number>;
  incompleteRows: IncompleteRow[];
  unexpectedIds: number;
  files: FileRun[];
};

// --- DuckDB children: private scratch, cleanup on every path, kill on signal.

const activeChildren = new Set<ChildProcess>();
const scratchDirs = new Set<string>();
function cleanupChildren(): void {
  for (const child of activeChildren) child.kill("SIGKILL");
  activeChildren.clear();
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
  scratchDirs.clear();
}
let handlersInstalled = false;
function installCleanupHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on("exit", cleanupChildren);
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    process.once(signal, () => {
      cleanupChildren();
      process.exit(code);
    });
  }
}

function childEnv(): NodeJS.ProcessEnv {
  const keep = [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep)
    if (process.env[k] !== undefined) env[k] = process.env[k];
  env.AWS_PROFILE = AWS_PROFILE;
  env.AWS_REGION = AWS_REGION;
  return env;
}

/**
 * Statements every child starts with: nothing is installed or autoloaded
 * (httpfs and aws must already be there, LOAD fails otherwise; the S3 secret
 * with PROVIDER credential_chain needs the aws extension), spill files go to
 * this child's own directory.
 */
const LOAD_EXTENSIONS = `
    SET autoinstall_known_extensions=false;
    SET autoload_known_extensions=false;
    LOAD httpfs;
    LOAD aws;`;
const CREATE_SECRET = `CREATE SECRET (TYPE s3, PROVIDER credential_chain, PROFILE '${AWS_PROFILE}');`;
/**
 * DuckDB 1.5.4 httpfs: http_timeout is in SECONDS and limits a whole request,
 * not only a stall (default 30), so a large range of a CSV that is still
 * arriving on a slow link is cut off. A dead connection is bounded by the
 * retries and, above them, by --file-timeout-min.
 */
const HTTP_SETTINGS = `
    SET http_timeout=600;
    SET http_retries=5;
    SET http_retry_wait_ms=1000;
    SET http_retry_backoff=2;`;
function preamble(scratch: string): string {
  if (scratch.includes("'"))
    throw new Error("temp directory path contains a quote");
  return `${LOAD_EXTENSIONS}
    SET s3_region='${AWS_REGION}';${HTTP_SETTINGS}
    ${CREATE_SECRET}
    SET temp_directory='${scratch}';
    SET enable_progress_bar=false;`;
}

/**
 * The statements of one platform-day: file count, then the cohort's rows only.
 * Their text is also the oracle cache's "query/result format".
 */
function daySelect(shPlatform: ShPlatform, day: string, ids: string[]): string {
  for (const id of ids)
    if (!SAFE_ID.test(id)) throw new Error("unsafe channel id");
  const [y, m, d] = day.split("-");
  const glob = `s3://${BUCKET}/channels/${CHANNEL_FOLDER[shPlatform]}/profile_game/day/year=${y}/month=${m}/day=${d}/*`;
  // Twitch: Parquet, typed. YouTube and Kick: one CSV, arrays as JSON text.
  // Same columns as workers/streamhatchet-profile-game.ts channelSource.
  // Nothing is rounded or defaulted here: the airtime travels as text (a null
  // stays null, 442.5 stays 442.5) and the timestamps as DOUBLE (1.5 stays
  // 1.5); the checks are in JS (parseAirtime, rowMinutes).
  const source =
    shPlatform === "twitch"
      ? `SELECT CAST(user_id AS VARCHAR) AS user_id, game, CAST(game_airtime_minutes AS VARCHAR) AS airtime,
                TRY_CAST(viewership AS DOUBLE[][]) AS viewership
         FROM read_parquet('${glob}')`
      : `SELECT user_id, game, game_airtime_minutes AS airtime,
                TRY_CAST(viewership AS DOUBLE[][]) AS viewership
         FROM read_csv('${glob}', header=true,
           types={'user_id':'VARCHAR','game':'VARCHAR','game_airtime_minutes':'VARCHAR','viewership':'VARCHAR'})`;
  const idList = ids.map((id) => `'${id}'`).join(", ");
  return `
    SELECT to_json({f: count(*)})::VARCHAR FROM glob('${glob}');
    SELECT to_json({
             u: user_id,
             g: COALESCE(game, ''),
             a: airtime,
             n: COALESCE(len(viewership), -1),
             t: COALESCE(list_transform(viewership, lambda p: p[1]), CAST([] AS DOUBLE[]))
           })::VARCHAR
    FROM (${source}) WHERE user_id IN (${idList});
    SELECT '${SENTINEL}';`;
}

function dayQuery(
  shPlatform: ShPlatform,
  day: string,
  ids: string[],
  scratch: string,
): string {
  return `${preamble(scratch)}${daySelect(shPlatform, day, ids)}`;
}

/**
 * Runs DuckDB (-no-init: no startup file) on one script, with a private
 * scratch directory that is removed whatever happens; every JSON row goes to
 * onRow.
 */
function runDuckDb(
  bin: string,
  makeSql: (scratch: string) => string,
  timeoutMs: number,
  onRow: (row: unknown) => void,
): Promise<{ status: "ok" | "missing" | "error"; error: string | null }> {
  installCleanupHandlers();
  return new Promise((resolve) => {
    const scratch = mkdtempSync(join(tmpdir(), "popular-games-sweep-"));
    scratchDirs.add(scratch);
    const dispose = () => {
      rmSync(scratch, { recursive: true, force: true });
      scratchDirs.delete(scratch);
    };
    let child: ChildProcess;
    try {
      child = spawn(
        bin,
        ["-no-init", "-noheader", "-list", "-c", makeSql(scratch)],
        {
          env: childEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      dispose();
      resolve({ status: "error", error: redact(error) });
      return;
    }
    activeChildren.add(child);
    let sentinel = false;
    let timedOut = false;
    let failure: string | null = null;
    let stderr = "";
    let exitCode: number | null = null;
    let pendingCloses = 2;
    let childDone = false;
    const childClosed = () => {
      if (childDone) return;
      childDone = true;
      finish();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const finish = () => {
      if (--pendingCloses > 0) return;
      clearTimeout(timer);
      activeChildren.delete(child);
      dispose();
      if (failure === null && timedOut)
        failure = `timed out after ${Math.round(timeoutMs / 60_000)} min`;
      if (failure === null && exitCode !== 0)
        failure = `exit ${exitCode}: ${redact(stderr.trim())}`;
      if (failure === null && !sentinel)
        failure = "output ended before the completion marker";
      if (failure === null) {
        resolve({ status: "ok", error: null });
        return;
      }
      const missing =
        /No files found|HTTP 404|NoSuchKey|404 \(Not Found\)/i.test(
          `${stderr} ${failure}`,
        );
      resolve({ status: missing ? "missing" : "error", error: failure });
    };
    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (failure !== null) return;
      if (line === SENTINEL) {
        sentinel = true;
        return;
      }
      if (!line.startsWith("{")) return;
      try {
        onRow(JSON.parse(line));
      } catch (error) {
        failure = `unreadable output row: ${redact(error)}`;
      }
    });
    rl.on("close", finish);
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderr.length < 8000) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      failure = `could not run ${bin}: ${redact(error)}`;
      exitCode = -1;
      childClosed();
    });
    child.on("close", (code) => {
      exitCode = code;
      childClosed();
    });
  });
}

/**
 * Stops early, with the one-line fix, when DuckDB, its httpfs or aws
 * extension, or the S3 secret is not usable. It runs the real CREATE SECRET
 * (credentials are resolved from the AWS profile, nothing is read from S3
 * and nothing is printed).
 */
async function preflightDuckDb(bin: string): Promise<void> {
  const r = await runDuckDb(
    bin,
    () => `${LOAD_EXTENSIONS}\n ${CREATE_SECRET}\n SELECT '${SENTINEL}';`,
    60_000,
    () => undefined,
  );
  if (r.status === "ok") return;
  const text = r.error ?? "";
  if (/could not run/.test(text))
    throw new Error(`DuckDB is not usable (${bin}): ${text.split("\n")[0]}`);
  if (
    /Extension|httpfs|aws/i.test(text) &&
    /not found|not installed|could not be loaded|Failed to load|IO Error/i.test(
      text,
    ) &&
    !/profile|credential/i.test(text)
  ) {
    throw new Error(
      `DuckDB's httpfs/aws extensions are not both installed (the script never installs anything). Run once: ${EXTENSIONS_INSTALL}`,
    );
  }
  throw new Error(
    `DuckDB could not create the S3 secret for the AWS profile ${AWS_PROFILE}: ${text.split("\n")[0]}`,
  );
}

// --- The importer's source fingerprint, recomputed from a read-only listing.

type S3Object = { key: string; etag: string; size: number };
type ListObjects = (prefix: string) => Promise<S3Object[]>;

const dayPath = (day: string) => {
  const [y, m, d] = day.split("-");
  return `year=${y}/month=${m}/day=${d}/`;
};
const channelPrefix = (shPlatform: ShPlatform, day: string) =>
  `channels/${CHANNEL_FOLDER[shPlatform]}/profile_game/day/${dayPath(day)}`;
const gamePrefix = (shPlatform: ShPlatform, day: string) =>
  `games/${shPlatform}/viewership/${dayPath(day)}`;

/**
 * workers/streamhatchet-profile-game.ts importDay (L658-664): sha1 over the
 * sorted `key:etag` of the non-empty objects under the channel prefix and
 * the game prefix, joined by "|". It is what the import stored as the
 * StreamHatchetSourceObject's etag; any replaced, added or removed file
 * changes it.
 */
function sourceFingerprint(
  channelFiles: S3Object[],
  gameFiles: S3Object[],
): string {
  return createHash("sha1")
    .update(
      [...channelFiles, ...gameFiles]
        .filter((o) => o.size > 0)
        .map((o) => `${o.key}:${o.etag}`)
        .sort()
        .join("|"),
    )
    .digest("hex");
}

/** Attempts per listing and per platform-day read, and the waits between them. */
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [10_000, 30_000];

/**
 * A network or IO failure worth another attempt. Anything about the query,
 * the data, the credentials or a missing object is not.
 */
function isTransient(error: string): boolean {
  // Object URLs carry dates and hex ids that look like anything.
  const text = error.replace(/\b(https?|s3):\/\/[^\s'"]+/g, "URL");
  if (
    /Parser Error|Binder Error|Catalog Error|Conversion Error|Invalid Input Error|Permission|Secret|credential|Access ?Denied|Forbidden|Unauthorized|ExpiredToken|InvalidAccessKeyId|SignatureDoesNotMatch|NoSuchKey|NoSuchBucket|No files found|HTTP (400|401|403|404)|unreadable output row|could not run|Extension/i.test(
      text,
    )
  )
    return false;
  return /IO Error|timed? ?out|Timeout|Connection|ECONN|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|socket|network|SSL|TLS|reset by peer|partial file|Could not (connect|resolve)|Couldn't|Failure when (receiving|sending)|SlowDown|HTTP (408|429|5\d\d)|InternalError|ServiceUnavailable|RequestTimeout|Throttl/i.test(
    text,
  );
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

type DayListing = { channel: S3Object[]; game: S3Object[] };

/** Both prefixes of a platform-day as they are now, a transient failure retried. */
async function listDay(
  list: ListObjects,
  shPlatform: ShPlatform,
  day: string,
  backoffMs: number[],
): Promise<DayListing | { error: string }> {
  for (let attempt = 1; ; attempt++) {
    try {
      return {
        channel: await list(channelPrefix(shPlatform, day)),
        game: await list(gamePrefix(shPlatform, day)),
      };
    } catch (error) {
      const why = `listing failed: ${redact(error)}`;
      if (attempt >= MAX_ATTEMPTS || !isTransient(why)) return { error: why };
      log(
        `${shPlatform} ${day} listing attempt ${attempt}/${MAX_ATTEMPTS} failed, retrying — ${why.split("\n")[0]}`,
      );
      await sleep(backoffMs[attempt - 1] ?? 0);
    }
  }
}

/** Every listed object's name, size and ETag, in a fixed order. */
const canonicalListing = (l: DayListing): [string, number, string][] =>
  [...l.channel, ...l.game]
    .map((o): [string, number, string] => [o.key, o.size, o.etag])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

/**
 * ListObjectsV2 only (no object is read), with the same AWS profile, through
 * the S3 SDK the web workspace installs (the root has none), resolved as in
 * alphakep-popular-games.ts loadS3Sdk.
 */
async function openS3Lister(): Promise<{
  list: ListObjects;
  close: () => void;
}> {
  const entry = createRequire(
    new URL("../../apps/web/package.json", import.meta.url),
  ).resolve("@aws-sdk/client-s3");
  const { S3 } = (await import(
    pathToFileURL(entry).href
  )) as typeof import("../../apps/web/node_modules/@aws-sdk/client-s3");
  const client = new S3({
    region: AWS_REGION,
    profile: AWS_PROFILE,
    requestHandler: { connectionTimeout: 10_000, requestTimeout: 60_000 },
  });
  const list: ListObjects = async (prefix) => {
    const out: S3Object[] = [];
    let token: string | undefined;
    do {
      const page = await client.listObjectsV2({
        Bucket: BUCKET,
        Prefix: prefix,
        ...(token ? { ContinuationToken: token } : {}),
      });
      for (const o of page.Contents ?? []) {
        if (typeof o.Key !== "string" || typeof o.ETag !== "string")
          throw new Error("a listed object has no key or ETag");
        out.push({ key: o.Key, etag: o.ETag, size: o.Size ?? 0 });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return out;
  };
  return { list, close: () => client.destroy() };
}

/** A game_airtime_minutes text as a whole number of minutes, else null (null, 442.5, -1, "abc"). */
function parseAirtime(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{1,9}(\.0+)?$/.test(value.trim()))
    return null;
  return Number(value);
}

/**
 * A raw row's samples as minutes of its UTC day, or why they are not usable:
 * every timestamp a whole minute of this day, and the DISTINCT minutes equal
 * to the row's own airtime (the importer's minuteIntervalsFromViewership rule).
 */
function rowMinutes(
  samples: unknown[],
  dayStartSec: number,
  airtime: number,
):
  | { bits: Uint8Array; distinct: number; why: null }
  | { distinct: number; why: string } {
  if (!Number.isInteger(airtime) || airtime < 0)
    return { distinct: 0, why: "airtime column is not a whole number" };
  const bits = new Uint8Array(BITMAP_BYTES);
  let distinct = 0;
  for (const ts of samples) {
    if (typeof ts !== "number" || !Number.isInteger(ts))
      return { distinct, why: "a timestamp is not a whole number of seconds" };
    const offset = ts - dayStartSec;
    if (offset % 60 !== 0)
      return { distinct, why: "a timestamp is not on a whole minute" };
    const minute = offset / 60;
    if (minute < 0 || minute >= MINUTES_PER_DAY)
      return { distinct, why: "a timestamp is outside the file's UTC day" };
    const mask = 1 << (minute & 7);
    if ((bits[minute >> 3]! & mask) === 0) {
      bits[minute >> 3]! |= mask;
      distinct += 1;
    }
  }
  if (distinct !== airtime)
    return {
      distinct,
      why: `${distinct} distinct sample minutes against airtime ${airtime}`,
    };
  return { bits, distinct, why: null };
}

// --- One platform-day: from the oracle cache, or from S3 with retries.

/** One row as DuckDB returned it (dayQuery); validated when it is applied. */
type RawRow = { u: string; g: string; a: unknown; n: unknown; t: unknown };
type DayRead = {
  status: "ok" | "missing" | "error";
  error: string | null;
  rows: RawRow[];
  globFiles: number | null;
  attempts: number;
};

/**
 * Reads one platform-day. Each attempt collects into its own buffer, and only
 * a complete attempt's rows are returned: a failed or partial read leaves
 * nothing behind.
 */
async function readDay(
  args: Args,
  shPlatform: ShPlatform,
  day: string,
  ids: string[],
  backoffMs: number[],
): Promise<DayRead> {
  for (let attempt = 1; ; attempt++) {
    const rows: RawRow[] = [];
    let globFiles: number | null = null;
    const result = await runDuckDb(
      args.duckdb,
      (scratch) => dayQuery(shPlatform, day, ids, scratch),
      args.fileTimeoutMs,
      (raw) => {
        const row = raw as { f?: unknown; u?: unknown; g?: unknown };
        if (typeof row.f === "number") {
          globFiles = row.f;
          return;
        }
        if (typeof row.u !== "string" || typeof row.g !== "string")
          throw new Error("row without user_id or game");
        rows.push(raw as RawRow);
      },
    );
    if (result.status === "ok")
      return { ...result, rows, globFiles, attempts: attempt };
    const why = result.error ?? "";
    if (
      result.status !== "error" ||
      attempt >= MAX_ATTEMPTS ||
      !isTransient(why)
    )
      return { ...result, rows: [], globFiles, attempts: attempt };
    log(
      `${shPlatform} ${day} read attempt ${attempt}/${MAX_ATTEMPTS} failed, retrying — ${why.split("\n")[0]}`,
    );
    await sleep(backoffMs[attempt - 1] ?? 0);
  }
}

/** A count from DuckDB's JSON (a number or a numeric string) as a safe integer >= 0, else null. */
function parseCount(value: unknown): number | null {
  const n =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * The validation of one raw row: its airtime and minute bitmap, or why it is
 * unusable. Used both to score a row and to decide what may be cached.
 */
function checkRow(
  row: RawRow,
  dayStartSec: number,
):
  | { airtime: number; bits: Uint8Array; distinct: number; why: null }
  | { airtime: number | null; distinct: number; why: string } {
  const airtime = parseAirtime(row.a);
  if (airtime === null)
    return {
      airtime,
      distinct: 0,
      why: "airtime missing or not a whole number of minutes",
    };
  const samples = Array.isArray(row.t) ? (row.t as unknown[]) : null;
  if (samples === null || Number(row.n) < 0)
    return {
      airtime,
      distinct: 0,
      why: "viewership missing or unparseable",
    };
  // `n` is len(viewership) and `t` maps that same list one to one (nulls
  // kept, [] for an empty one), so they differ only if the row was damaged.
  if (parseCount(row.n) !== samples.length)
    return {
      airtime,
      distinct: 0,
      why: "sample count missing or different from the number of timestamps",
    };
  return { airtime, ...rowMinutes(samples, dayStartSec, airtime) };
}

/**
 * Why the rows of a platform-day must not be cached (or reused), or null: a
 * malformed row, an id that was not asked for, two rows for one channel and
 * game, or an unusable row. These say the READ may be bad. Our database is
 * deliberately not consulted: a complete, listing-verified read that
 * disagrees with it is usually a real import gap (e.g. a channel linked after
 * the import), downloading it again would not change it, and reconcile
 * compares cached rows with the database on every run, so it is still
 * reported and still exits 1.
 */
function rowsProblem(rows: unknown, ids: string[], day: string): string | null {
  if (!Array.isArray(rows)) return "no row list";
  const asked = new Set(ids);
  const seen = new Set<string>();
  const dayStartSec = Date.parse(`${day}T00:00:00Z`) / 1000;
  for (const row of rows as (RawRow | null)[]) {
    if (typeof row?.u !== "string" || typeof row.g !== "string")
      return "a malformed row";
    if (!asked.has(row.u))
      return "a row for a channel id that was not asked for";
    const rowKey = JSON.stringify([row.u, row.g]);
    if (seen.has(rowKey)) return "two rows for one channel and game";
    seen.add(rowKey);
    const { why } = checkRow(row, dayStartSec);
    if (why !== null) return `an unusable row (${why})`;
  }
  return null;
}

/** Raise when the meaning of a cache entry changes without the query changing. */
const CACHE_VERSION = 1;
type CacheKey = {
  format: string;
  platform: ShPlatform;
  day: string;
  /** The channel ids asked for, sorted. */
  ids: string[];
  /** canonicalListing of the live prefixes. */
  listing: [string, number, string][];
};
type CacheEntry = CacheKey & { globFiles: number; rows: RawRow[] };

const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

function cacheKey(
  shPlatform: ShPlatform,
  day: string,
  ids: string[],
  listing: DayListing,
): CacheKey {
  return {
    format: sha1(
      `${CACHE_VERSION}\n${daySelect(shPlatform, "0000-00-00", [])}`,
    ),
    platform: shPlatform,
    day,
    ids: [...ids].sort(),
    listing: canonicalListing(listing),
  };
}

const cachePath = (dir: string, key: CacheKey) =>
  join(dir, `${key.platform}_${key.day}.json`);

/**
 * The entry, only if it is intact and was made with this format, for this
 * platform-day and these ids, from files that are still exactly the listed
 * ones. Anything else (absent, corrupt, stale) is a miss.
 */
function readCache(dir: string, key: CacheKey): CacheEntry | null {
  const path = cachePath(dir, key);
  try {
    if (!existsSync(path)) return null;
    const file = JSON.parse(readFileSync(path, "utf8")) as {
      digest?: unknown;
      entry?: CacheEntry;
    };
    const entry = file.entry;
    if (!entry || file.digest !== sha1(JSON.stringify(entry)))
      throw new Error("digest mismatch");
    const stale = (
      ["format", "platform", "day", "ids", "listing"] as const
    ).find((k) => JSON.stringify(entry[k]) !== JSON.stringify(key[k]));
    if (stale) {
      log(
        `${key.platform} ${key.day} cached entry is stale (${stale} differs), reading again`,
      );
      return null;
    }
    if (!Number.isInteger(entry.globFiles) || entry.globFiles <= 0)
      throw new Error("unexpected shape");
    const problem = rowsProblem(entry.rows, key.ids, key.day);
    if (problem) {
      log(
        `${key.platform} ${key.day} cached entry holds ${problem}, reading again`,
      );
      return null;
    }
    return entry;
  } catch {
    log(`${key.platform} ${key.day} cache entry unusable, reading again`);
    return null;
  }
}

/**
 * Atomic (temp file + rename), owner-only. The temp file is created
 * exclusively ("wx": an existing path or symlink is never opened) under a
 * random name, and only a file this call created is ever removed. A failed
 * write only loses the cache.
 */
function writeCache(
  dir: string,
  key: CacheKey,
  globFiles: number,
  rows: RawRow[],
  tempSuffix: () => string = () => randomBytes(12).toString("hex"),
): void {
  const path = cachePath(dir, key);
  let created: string | null = null;
  try {
    const entry: CacheEntry = { ...key, globFiles, rows };
    const body = JSON.stringify({
      digest: sha1(JSON.stringify(entry)),
      entry,
    });
    for (let attempt = 1; created === null; attempt++) {
      const tmp = `${path}.${tempSuffix()}.tmp`;
      let fd: number;
      try {
        fd = openSync(tmp, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST" && attempt < 5)
          continue;
        throw error;
      }
      created = tmp;
      try {
        writeFileSync(fd, body);
      } finally {
        closeSync(fd);
      }
    }
    renameSync(created, path);
  } catch (error) {
    if (created) rmSync(created, { force: true });
    log(`${key.platform} ${key.day} could not be cached: ${redact(error)}`);
  }
}

async function readOracle(
  args: Args,
  plan: Plan,
  list: ListObjects,
  cohortIn: CohortFile | null = null,
  backoffMs: number[] = RETRY_BACKOFF_MS,
): Promise<Oracle> {
  // What scoring uses: the channels of the creators in the plan.
  const idsByPlatform = new Map<ShPlatform, Set<string>>();
  for (const c of plan.creators) {
    for (const ch of c.channels) {
      const set = idsByPlatform.get(ch.shPlatform) ?? new Set<string>();
      set.add(ch.userId);
      idsByPlatform.set(ch.shPlatform, set);
    }
  }
  // What is asked of S3: with --cohort-in also every channel of the cohort
  // file, so that a creator dropped by one code version does not change the
  // query (and so the cache). Their rows are set aside below.
  const askedByPlatform = new Map<ShPlatform, Set<string>>(
    [...idsByPlatform].map(([p, ids]) => [p, new Set(ids)]),
  );
  for (const c of cohortIn?.creators ?? []) {
    for (const ch of c.channels) {
      const shPlatform = FILE_PLATFORM[ch.platform];
      if (shPlatform) askedByPlatform.get(shPlatform)?.add(ch.userId);
    }
  }
  const oracle: Oracle = {
    byChannel: new Map(),
    display: new Map(),
    s3Games: new Map(),
    dayUnion: new Map(),
    blank: new Map(),
    incompleteRows: [],
    unexpectedIds: 0,
    files: [],
  };
  const tasks: { shPlatform: ShPlatform; day: string }[] = [];
  for (const day of utcDays(plan.since, plan.until)) {
    for (const shPlatform of idsByPlatform.keys())
      tasks.push({ shPlatform, day: dayKeyOf(day) });
  }

  /** Adds one row of a completely read platform-day. */
  const applyRow = (shPlatform: ShPlatform, day: string, row: RawRow) => {
    const internal = INTERNAL_PLATFORM[shPlatform];
    const dayStartSec = Date.parse(`${day}T00:00:00Z`) / 1000;
    const channel = `${internal}:${row.u}`;
    // The catalog game this name resolves to, as popular-games.ts L705-716
    // ("" for the blank game, which the service does not serve).
    const { key: gameKey, name: gameName } = plan.resolveGame(row.g, internal);
    const checked = checkRow(row, dayStartSec);
    const { airtime } = checked;
    if (airtime === null) {
      oracle.incompleteRows.push({
        channel,
        day,
        game: row.g,
        gameKey,
        airtime: null,
        distinct: checked.distinct,
        why: checked.why ?? "",
      });
      return;
    }
    // What S3 holds per channel, day and game: compared with our database.
    const perDay =
      oracle.s3Games.get(channel) ?? new Map<string, Map<string, number>>();
    oracle.s3Games.set(channel, perDay);
    const perGame = perDay.get(day) ?? new Map<string, number>();
    perDay.set(day, perGame);
    perGame.set(gameKey, (perGame.get(gameKey) ?? 0) + airtime);

    // EVERY row is validated on its raw samples, before any merging and
    // before the blank game is set aside: an invalid blank row makes the
    // creator unusable like any other game.
    if (checked.why !== null) {
      oracle.incompleteRows.push({
        channel,
        day,
        game: row.g,
        gameKey,
        airtime,
        distinct: checked.distinct,
        why: checked.why,
      });
      return;
    }
    // The channel's whole live day: the minutes of ALL its rows, blank included.
    const unionDays =
      oracle.dayUnion.get(channel) ?? new Map<string, Uint8Array>();
    oracle.dayUnion.set(channel, unionDays);
    const union = unionDays.get(day) ?? new Uint8Array(BITMAP_BYTES);
    unionDays.set(day, union);
    for (let i = 0; i < BITMAP_BYTES; i++) union[i]! |= checked.bits[i]!;
    if (gameKey === "") {
      // Not served: outside both sides of the score.
      oracle.blank.set(channel, (oracle.blank.get(channel) ?? 0) + airtime);
      return;
    }
    if (!oracle.display.has(gameKey)) oracle.display.set(gameKey, gameName);
    const games =
      oracle.byChannel.get(channel) ?? new Map<string, Map<string, DayEntry>>();
    oracle.byChannel.set(channel, games);
    const daysOfGame = games.get(gameKey) ?? new Map<string, DayEntry>();
    games.set(gameKey, daysOfGame);
    const entry = daysOfGame.get(day) ?? {
      bits: new Uint8Array(BITMAP_BYTES),
      airtimeSum: 0,
    };
    daysOfGame.set(day, entry);
    entry.airtimeSum += airtime;
    for (let i = 0; i < BITMAP_BYTES; i++) entry.bits[i]! |= checked.bits[i]!;
  };

  let next = 0;
  let finished = 0;
  const worker = async () => {
    for (;;) {
      const task = tasks[next++];
      if (!task) return;
      const { shPlatform, day } = task;
      const asked = askedByPlatform.get(shPlatform)!;
      const planIds = idsByPlatform.get(shPlatform)!;
      const ids = [...asked];
      const started = Date.now();
      let read: DayRead;
      let source: FileRun["source"] = "read";
      let fingerprint: string | null = null;
      let fingerprintWhy: string | null = null;
      let key: CacheKey | null = null;
      // The prefixes are listed now, cached or not: it is what the database's
      // fingerprint and the cache entry are both checked against.
      const listed = await listDay(list, shPlatform, day, backoffMs);
      if ("error" in listed) {
        // The day could not be verified, so nothing is downloaded.
        fingerprintWhy = listed.error;
        read = {
          status: "error",
          error: listed.error,
          rows: [],
          globFiles: null,
          attempts: 0,
        };
      } else {
        fingerprint = sourceFingerprint(listed.channel, listed.game);
        key = cacheKey(shPlatform, day, ids, listed);
        const hit = args.oracleCache ? readCache(args.oracleCache, key) : null;
        if (hit) {
          source = "cache";
          read = {
            status: "ok",
            error: null,
            rows: hit.rows,
            globFiles: hit.globFiles,
            attempts: 0,
          };
        } else {
          read = await readDay(args, shPlatform, day, ids, backoffMs);
          if (read.status === "ok") {
            // Listed again: a file replaced during the read would differ.
            const after = await listDay(list, shPlatform, day, backoffMs);
            if ("error" in after) fingerprintWhy = after.error;
            else if (
              JSON.stringify(canonicalListing(after)) !==
              JSON.stringify(key.listing)
            )
              fingerprintWhy = "the prefix changed while it was read";
          }
        }
      }
      if (fingerprintWhy !== null) fingerprint = null;
      if (read.status === "ok") {
        for (const row of read.rows) {
          if (!asked.has(row.u)) oracle.unexpectedIds += 1;
          else if (planIds.has(row.u)) applyRow(shPlatform, day, row);
        }
      }
      const run: FileRun = {
        shPlatform,
        day,
        status: read.status,
        error: read.error,
        rows: read.rows.length,
        globFiles: read.globFiles,
        fingerprint,
        fingerprintWhy,
        source,
        attempts: read.attempts,
        seconds: Math.round((Date.now() - started) / 1000),
      };
      oracle.files.push(run);
      // Cached only when the day passes the platform-day checks (the read, the
      // import record's status, file count and fingerprint) and its rows are
      // sound. NOT gated on the per-channel comparison with our database: see
      // rowsProblem.
      if (
        args.oracleCache &&
        source === "read" &&
        key &&
        run.globFiles !== null &&
        platformDayIssue(run, plan.imports.get(`${shPlatform} ${day}`)) === null
      ) {
        const problem = rowsProblem(read.rows, ids, day);
        if (problem)
          log(`${shPlatform} ${day} not cached: it holds ${problem}`);
        else writeCache(args.oracleCache, key, run.globFiles, read.rows);
      }
      finished += 1;
      log(
        `${shPlatform} ${day} ${run.status} ${run.rows} rows, ${run.globFiles ?? "?"} files ${run.seconds}s ${source === "cache" ? "[cache]" : `[read, attempts ${run.attempts}]`} (${finished}/${tasks.length})${run.error ? ` — ${run.error.split("\n")[0]}` : ""}`,
      );
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(args.concurrency, tasks.length) }, worker),
  );
  oracle.files.sort(
    (a, b) =>
      a.shPlatform.localeCompare(b.shPlatform) || a.day.localeCompare(b.day),
  );
  return oracle;
}

// ------------------------------------------------------------- completeness

type Gap = {
  channel: string;
  day: string;
  kind: string;
  game?: string | undefined;
  s3: number | null;
  db: number | null;
  active: number | null;
};
type Completeness = {
  gaps: Map<string, Gap[]>;
  platformDayIssues: { shPlatform: ShPlatform; day: string; issue: string }[];
  gapCounts: Map<string, number>;
  channelDays: number;
  idleChannelDays: number;
};

/** Why a platform-day cannot be taken as complete, or null. */
function platformDayIssue(
  file: FileRun | undefined,
  rec: ImportRecord | undefined,
): string | null {
  if (!file) return "file not read";
  if (file.status !== "ok")
    return `file ${file.status}: ${file.error?.split("\n")[0] ?? ""}`;
  if (!rec) return "no profile_game import record";
  if (rec.status !== "completed") return `import ${rec.status}`;
  // Both counts must exist, be positive whole numbers, and agree: a record
  // without a count (older import) or an unread prefix proves nothing.
  if (rec.files === null) return "the import record has no usable file count";
  if (
    file.globFiles === null ||
    !Number.isInteger(file.globFiles) ||
    file.globFiles <= 0
  )
    return "no positive file count from the S3 prefix";
  if (rec.files !== file.globFiles)
    return `S3 prefix holds ${file.globFiles} files, the import recorded ${rec.files}`;
  if (file.fingerprint === null)
    return `no source fingerprint from S3: ${file.fingerprintWhy ?? "unknown"}`;
  if (rec.etag === null) return "the import record has no source fingerprint";
  // The importer's own fingerprint (sha1 of key:etag of every file): a
  // replaced file with the same count is caught here.
  if (rec.etag !== file.fingerprint)
    return "the S3 files differ from the ones imported (source fingerprint mismatch)";
  return null;
}

function reconcile(plan: Plan, oracle: Oracle): Completeness {
  const out: Completeness = {
    gaps: new Map(),
    platformDayIssues: [],
    gapCounts: new Map(),
    channelDays: 0,
    idleChannelDays: 0,
  };
  const platformDays = new Set<string>();
  for (const c of plan.creators)
    for (const ch of c.channels) {
      for (const d of utcDays(plan.since, plan.until))
        platformDays.add(`${ch.shPlatform} ${dayKeyOf(d)}`);
    }
  const bad = new Set<string>();
  const fileOf = new Map(
    oracle.files.map((f) => [`${f.shPlatform} ${f.day}`, f]),
  );
  for (const pd of [...platformDays].sort()) {
    const [shPlatform, day] = pd.split(" ") as [ShPlatform, string];
    const issue = platformDayIssue(fileOf.get(pd), plan.imports.get(pd));
    if (issue) {
      out.platformDayIssues.push({ shPlatform, day, issue });
      bad.add(pd);
    }
  }
  const count = (kind: string) =>
    out.gapCounts.set(kind, (out.gapCounts.get(kind) ?? 0) + 1);
  for (const c of plan.creators) {
    const gaps: Gap[] = [];
    for (const ch of c.channels) {
      for (const d of utcDays(plan.since, plan.until)) {
        const day = dayKeyOf(d);
        if (bad.has(`${ch.shPlatform} ${day}`)) {
          gaps.push({
            channel: ch.key,
            day,
            kind: "platform-day not complete",
            s3: null,
            db: null,
            active: null,
          });
          count("platform-day not complete");
          continue;
        }
        out.channelDays += 1;
        // Per game, as the importer wrote it: S3 rows against ShChannelGameDaily.
        const s3 = oracle.s3Games.get(ch.key)?.get(day) ?? null;
        const db = c.dbGames.get(ch.key)?.get(day) ?? null;
        // Any rollup minute on a day with no profile_game rows is a gap.
        const active = c.activeByDay.get(ch.key)?.get(day) ?? 0;
        const sum = (m: Map<string, number> | null) =>
          m ? [...m.values()].reduce((a, b) => a + b, 0) : null;
        const add = (
          kind: string,
          game?: string,
          s3Min: number | null = sum(s3),
          dbMin: number | null = sum(db),
        ) => {
          gaps.push({
            channel: ch.key,
            day,
            kind,
            game,
            s3: s3Min,
            db: dbMin,
            active,
          });
          count(kind);
        };
        if (s3 !== null && db !== null) {
          for (const key of new Set([...s3.keys(), ...db.keys()])) {
            if (s3.get(key) !== db.get(key)) {
              add(
                "S3 and database minutes differ for a game",
                key === "" ? "(blank game)" : key,
                s3.get(key) ?? null,
                db.get(key) ?? null,
              );
            }
          }
        } else if (s3 !== null)
          add("S3 rows, none in the database (import gap)");
        else if (db !== null)
          add(
            "database rows, none read from S3 (missing S3 part or replaced file)",
          );
        else if (active > 0)
          add("active day (rollup minutes) with no profile_game rows");
        else out.idleChannelDays += 1;
      }
    }
    if (gaps.length > 0) out.gaps.set(c.profileId, gaps);
  }
  return out;
}

// ------------------------------------------------------------------ scoring

type Tier = "exact" | "material" | "open";
type RowScore = {
  profileId: string;
  slug: string;
  cls: Cls;
  game: string;
  key: string;
  oracle: number;
  /** Plain sum over channels and days (counts a simulcast twice). */
  plain: number;
  ours: number;
  diff: number;
  pct: number;
  tier: Tier;
  /** Days on which two counted channels share at least one minute of the game. */
  simulcastDays: number;
  days: number;
  channels: number;
};
type CreatorScore = {
  profileId: string;
  slug: string;
  cls: Cls;
  rows: number;
  open: number;
  absDiff: number;
  oracle: number;
  ours: number;
};
type IncompleteGame = {
  slug: string;
  cls: Cls;
  game: string;
  ours: number;
  reasons: string[];
};

function tierOf(oracle: number, ours: number): { tier: Tier; pct: number } {
  const diff = Math.abs(ours - oracle);
  if (diff === 0) return { tier: "exact", pct: 0 };
  if (oracle === 0) return { tier: "open", pct: Infinity };
  const p = diff / oracle;
  return { tier: p <= 0.01 ? "material" : "open", pct: p };
}

/**
 * ShChannelDaily.intervals ([start, end) minute pairs of the UTC day, as
 * liveIntervalsFromChannelDays reads them) as a minute bitmap, or null when
 * missing or not exactly that shape (no pair is silently dropped).
 */
function intervalsBitmap(value: unknown): Uint8Array | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const bits = new Uint8Array(BITMAP_BYTES);
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [start, end] = pair as unknown[];
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
    const a = start as number;
    const b = end as number;
    if (a < 0 || b > MINUTES_PER_DAY || a >= b) return null;
    for (let minute = a; minute < b; minute++)
      bits[minute >> 3]! |= 1 << (minute & 7);
  }
  return bits;
}

/**
 * The service spreads a channel's game minutes over the channel's live time
 * wherever two counted channels share a game on a day, and reads WHICH
 * minutes those are from ShChannelDaily.intervals (airtimeMinutes only caps
 * the share). On such days the stored intervals must be exactly the minutes
 * of ALL the channel's SH samples that day (every game, blank included), and
 * airtimeMinutes their count; a missing, invalid or different value means the
 * page's input is not the oracle's and a difference could not be blamed on
 * the estimator: the creator is incomparable. The first problem, or null.
 */
function sharedDayProblem(c: Creator, oracle: Oracle): string | null {
  const sharing = new Map<string, string[]>(); // `${day} ${game}` -> channels with minutes of it
  for (const ch of c.channels) {
    for (const [game, days] of oracle.byChannel.get(ch.key) ?? []) {
      for (const [day, entry] of days) {
        if (popcount(entry.bits) === 0) continue;
        sharing.set(`${day} ${game}`, [
          ...(sharing.get(`${day} ${game}`) ?? []),
          ch.key,
        ]);
      }
    }
  }
  for (const [dayGame, channels] of [...sharing].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (channels.length < 2) continue;
    const day = dayGame.slice(0, 10);
    for (const channel of channels) {
      const daily = c.channelDaily.get(channel)?.get(day);
      if (daily === undefined)
        return `${channel} ${day}: no ShChannelDaily row on a day it shares a game`;
      const union = oracle.dayUnion.get(channel)?.get(day);
      const distinct = union ? popcount(union) : 0;
      if (daily !== distinct) {
        return `${channel} ${day}: ShChannelDaily airtime ${daily} against ${distinct} distinct minutes of all its SH samples`;
      }
      const stored = intervalsBitmap(c.dailyIntervals.get(channel)?.get(day));
      if (stored === null)
        return `${channel} ${day}: ShChannelDaily intervals missing or invalid`;
      if (!union || stored.some((byte, i) => byte !== union[i])) {
        return `${channel} ${day}: ShChannelDaily intervals (${popcount(stored)} min) are not the minutes of all its SH samples (${distinct} min)`;
      }
    }
  }
  return null;
}

function scoreAll(plan: Plan, oracle: Oracle, completeness: Completeness) {
  const rows: RowScore[] = [];
  const creators: CreatorScore[] = [];
  const incompleteGames: IncompleteGame[] = [];
  const incompleteCreators: Creator[] = [];
  const unusableCreators: Creator[] = [];
  const incomparableCreators: { creator: Creator; reason: string }[] = [];
  const scratch = new Uint8Array(BITMAP_BYTES);
  for (const c of plan.creators) {
    if (completeness.gaps.has(c.profileId)) {
      incompleteCreators.push(c);
      continue;
    }
    // Games with an unusable row on one of this creator's channels (the blank
    // game, key "", included). One of them and the creator is not scored at
    // all: its totals, percentages and leaderboard line would be partial.
    const unusable = new Map<string, string[]>();
    for (const r of oracle.incompleteRows) {
      if (!c.channels.some((ch) => ch.key === r.channel)) continue;
      unusable.set(r.gameKey, [
        ...(unusable.get(r.gameKey) ?? []),
        `${r.channel} ${r.day}: ${r.why}`,
      ]);
    }
    if (unusable.size > 0) {
      unusableCreators.push(c);
      for (const [key, reasons] of unusable) {
        const served = c.served.get(key);
        incompleteGames.push({
          slug: c.slug,
          cls: c.cls,
          game:
            key === ""
              ? "(blank game)"
              : (served?.name ?? oracle.display.get(key) ?? key),
          ours: served?.minutes ?? 0,
          reasons,
        });
      }
      continue;
    }
    const problem = sharedDayProblem(c, oracle);
    if (problem) {
      incomparableCreators.push({
        creator: c,
        reason: `live time the page spreads minutes over is not SH's: ${problem}`,
      });
      continue;
    }
    // game -> day -> entries of the counted channels
    const perGame = new Map<string, Map<string, DayEntry[]>>();
    for (const ch of c.channels) {
      for (const [game, days] of oracle.byChannel.get(ch.key) ?? []) {
        const byDay = perGame.get(game) ?? new Map<string, DayEntry[]>();
        perGame.set(game, byDay);
        for (const [day, entry] of days)
          byDay.set(day, [...(byDay.get(day) ?? []), entry]);
      }
    }
    const keys = new Set<string>([...perGame.keys(), ...c.served.keys()]);
    const mine: RowScore[] = [];
    for (const key of keys) {
      const served = c.served.get(key);
      let exact = 0;
      let plain = 0;
      let simulcast = 0;
      let days = 0;
      let channels = 0;
      const byDay = perGame.get(key);
      if (byDay) {
        channels = c.channels.filter((ch) =>
          oracle.byChannel.get(ch.key)?.has(key),
        ).length;
        for (const entries of byDay.values()) {
          scratch.fill(0);
          let sum = 0;
          for (const e of entries) {
            sum += popcount(e.bits);
            for (let i = 0; i < BITMAP_BYTES; i++) scratch[i]! |= e.bits[i]!;
          }
          const union = popcount(scratch);
          if (union === 0) continue;
          exact += union;
          plain += sum;
          days += 1;
          if (sum > union) simulcast += 1;
        }
      }
      const ours = served?.minutes ?? 0;
      if (exact === 0 && ours === 0) continue;
      const { tier, pct: p } = tierOf(exact, ours);
      mine.push({
        profileId: c.profileId,
        slug: c.slug,
        cls: c.cls,
        game: served?.name ?? oracle.display.get(key) ?? key,
        key,
        oracle: exact,
        plain,
        ours,
        diff: ours - exact,
        pct: p,
        tier,
        simulcastDays: simulcast,
        days,
        channels,
      });
    }
    rows.push(...mine);
    creators.push({
      profileId: c.profileId,
      slug: c.slug,
      cls: c.cls,
      rows: mine.length,
      open: mine.filter((r) => r.tier === "open").length,
      absDiff: mine.reduce((a, r) => a + Math.abs(r.diff), 0),
      oracle: mine.reduce((a, r) => a + r.oracle, 0),
      ours: mine.reduce((a, r) => a + r.ours, 0),
    });
  }
  return {
    rows,
    creators,
    incompleteGames,
    incompleteCreators,
    unusableCreators,
    incomparableCreators,
  };
}

function summarise(rows: RowScore[]) {
  const n = rows.length;
  return {
    rows: n,
    exact: rows.filter((r) => r.tier === "exact").length,
    material: rows.filter((r) => r.tier === "material").length,
    open: rows.filter((r) => r.tier === "open").length,
    under: rows.filter((r) => r.diff < 0).length,
    over: rows.filter((r) => r.diff > 0).length,
    absDiff: rows.reduce((a, r) => a + Math.abs(r.diff), 0),
    oracleMinutes: rows.reduce((a, r) => a + r.oracle, 0),
    oursMinutes: rows.reduce((a, r) => a + r.ours, 0),
  };
}

const BUCKETS: { label: string; test: (n: number) => boolean }[] = [
  { label: "0", test: (n) => n === 0 },
  { label: "1", test: (n) => n === 1 },
  { label: "2-3", test: (n) => n >= 2 && n <= 3 },
  { label: "4-7", test: (n) => n >= 4 && n <= 7 },
  { label: "8-15", test: (n) => n >= 8 && n <= 15 },
  { label: "16+", test: (n) => n >= 16 },
];

// ------------------------------------------------------------------- output

type Verdict = { fatal: boolean; reasons: string[] };

function verdict(
  plan: Plan,
  oracle: Oracle,
  completeness: Completeness,
  scored: ReturnType<typeof scoreAll>,
  expectedFiles: number,
): Verdict {
  const reasons: string[] = [];
  const notOk = oracle.files.filter((f) => f.status !== "ok").length;
  if (oracle.files.length !== expectedFiles)
    reasons.push(
      `${oracle.files.length} of ${expectedFiles} platform-day files read`,
    );
  if (notOk > 0) reasons.push(`${notOk} platform-day files not read in full`);
  if (completeness.platformDayIssues.length > 0)
    reasons.push(
      `${completeness.platformDayIssues.length} platform-days not verified complete`,
    );
  if (completeness.gaps.size > 0)
    reasons.push(
      `${completeness.gaps.size} creators with coverage gaps (not scored)`,
    );
  if (scored.unusableCreators.length > 0) {
    reasons.push(
      `${scored.unusableCreators.length} creators with unusable rows (${scored.incompleteGames.length} games; not scored)`,
    );
  }
  if (oracle.unexpectedIds > 0)
    reasons.push(`${oracle.unexpectedIds} S3 rows for ids outside the cohort`);
  if (plan.shortfall.multi > 0 || plan.shortfall.control > 0) {
    reasons.push(
      `cohort target not met within the budget (multi −${plan.shortfall.multi}, control −${plan.shortfall.control})`,
    );
  }
  if (plan.comparability.length > 0)
    reasons.push(
      `${plan.comparability.length} creators differ from the cohort file`,
    );
  if (plan.nameCatalogProblem) reasons.push(plan.nameCatalogProblem);
  return { fatal: reasons.length > 0, reasons };
}

function markdown(
  args: Args,
  plan: Plan,
  oracle: Oracle,
  completeness: Completeness,
  scored: ReturnType<typeof scoreAll>,
  v: Verdict,
): string {
  const out: string[] = [];
  const multiRows = scored.rows.filter((r) => r.cls === "multi");
  const controlRows = scored.rows.filter((r) => r.cls === "control");
  const all = summarise(scored.rows);
  const multi = summarise(multiRows);
  const control = summarise(controlRows);
  const creatorsOf = (cls: Cls) =>
    scored.creators.filter((c) => c.cls === cls).length;
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]); // git() adds --no-optional-locks

  out.push("# Popular Games sweep: ours vs SH's exact per-minute union\n");
  out.push(
    `Window: ${dayKeyOf(plan.since)} .. ${dayKeyOf(new Date(plan.until.getTime() - DAY_MS))} (30 complete UTC days; request time ${args.now.toISOString()}). ` +
      `Oracle: SH profile_game \`viewership\` minute samples, distinct minutes per creator x game x UTC day across the counted channels. ` +
      `Ours: getPopularGames as served.\n`,
  );
  out.push(
    `Code: revision \`${git(["rev-parse", "--short", "HEAD"])}\`, tracked files ` +
      (dirty === "unknown"
        ? "state unknown"
        : dirty === ""
          ? "clean"
          : `**dirty** (${dirty.split("\n").length}): ${dirty.split("\n").slice(0, 10).join("; ")}`) +
      ".\n",
  );
  out.push(
    plan.source === "cohort-in"
      ? `Cohort: replayed from \`${plan.cohortPath}\` (created ${plan.cohortCreatedAt}).\n`
      : `Cohort: selected now from live_metrics day ${plan.liveDate}${!args.cohortOut ? " (not saved: no --cohort-out)" : plan.cohortWritten ? `; written to \`${args.cohortOut}\`` : `; NOT written to \`${args.cohortOut}\` (the target was not met)`}.\n`,
  );
  if (v.fatal) {
    out.push(
      "> **⚠ INCOMPLETE, exit 1.** " +
        v.reasons.join("; ") +
        ". The score below covers only creators and games with complete data; do not use it as a baseline until these are explained.\n",
    );
  }
  if (plan.comparability.length > 0) {
    out.push("### Comparability failures (cohort file vs now)\n");
    out.push(plan.comparability.map((c) => `- ${c}`).join("\n") + "\n");
  }
  for (const note of plan.notes) out.push(`> ${note}\n`);

  // ------------------------------------------------------------- summary
  out.push("## Summary (complete creators and games only)\n");
  const line = (
    label: string,
    creators: number,
    s: ReturnType<typeof summarise>,
  ) => [
    label,
    creators,
    s.rows,
    `${s.exact} (${share(s.exact, s.rows)})`,
    `${s.material} (${share(s.material, s.rows)})`,
    `${s.exact + s.material} (${share(s.exact + s.material, s.rows)})`,
    `${s.open} (${share(s.open, s.rows)})`,
    `${s.under} / ${s.over}`,
    `${s.absDiff} (${share(s.absDiff, s.oracleMinutes)} of oracle)`,
  ];
  out.push(
    table(
      [
        "cohort",
        "creators",
        "creator x game rows",
        "Exact = Strict",
        "Material (0 < Δ ≤ 1%)",
        "Exact + Material",
        "Open (> 1%)",
        "ours under / over",
        "Σ|ours − oracle| min",
      ],
      [
        line("multi-channel", creatorsOf("multi"), multi),
        line("single-channel control", creatorsOf("control"), control),
        line("all", scored.creators.length, all),
      ],
    ),
  );
  out.push(
    `Creators in the cohort: ${plan.creators.length}; scored ${scored.creators.length}; incomplete (coverage gaps) ${scored.incompleteCreators.length}; ` +
      `unusable rows (not scored) ${scored.unusableCreators.length}; ` +
      `incomparable after the read (not scored) ${scored.incomparableCreators.length}; ` +
      `incomparable at selection (not in the cohort, not scored) ${plan.incomparable.length}.\n`,
  );
  const multiCreators = scored.creators.filter((c) => c.cls === "multi");
  const wrong = multiCreators.filter((c) => c.open > 0).length;
  out.push(
    `Creators with at least one Open row: multi ${wrong} of ${multiCreators.length} (${share(wrong, multiCreators.length)}), ` +
      `control ${scored.creators.filter((c) => c.cls === "control" && c.open > 0).length} of ${creatorsOf("control")}.\n`,
  );

  out.push("## 20 worst creator x game rows (by |ours − oracle| minutes)\n");
  out.push(
    table(
      [
        "creator",
        "class",
        "game",
        "oracle min",
        "plain sum",
        "ours",
        "ours − oracle",
        "%",
        "simulcast days",
        "channels",
      ],
      [...scored.rows]
        .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))
        .slice(0, 20)
        .map((r) => [
          r.slug,
          r.cls,
          r.game,
          r.oracle,
          r.plain,
          r.ours,
          signed(r.diff),
          pct(r.pct),
          r.simulcastDays,
          r.channels,
        ]),
    ),
  );

  out.push(
    "## Error by number of simulcast days (days on which two counted channels share ≥ 1 minute of the game)\n",
  );
  out.push(
    table(
      [
        "simulcast days",
        "rows",
        "Exact",
        "Material",
        "Open",
        "% Open",
        "Σ|diff| min",
        "largest |diff|",
        "ours under / over",
      ],
      BUCKETS.map((b) => {
        const rows = multiRows.filter((r) => b.test(r.simulcastDays));
        const s = summarise(rows);
        return [
          b.label,
          s.rows,
          s.exact,
          s.material,
          s.open,
          share(s.open, s.rows),
          s.absDiff,
          rows.reduce((m, r) => Math.max(m, Math.abs(r.diff)), 0),
          `${s.under} / ${s.over}`,
        ];
      }),
    ),
  );
  out.push(
    "Multi-channel creators' rows only. Controls (never a simulcast between counted channels) are in the summary.\n",
  );

  out.push("## 20 creators with the largest Σ|ours − oracle|\n");
  out.push(
    table(
      [
        "creator",
        "class",
        "games",
        "Open rows",
        "oracle min (all games)",
        "ours min (all games)",
        "Σ|diff| min",
        "% of oracle",
      ],
      [...scored.creators]
        .sort((a, b) => b.absDiff - a.absDiff)
        .slice(0, 20)
        .map((c) => [
          c.slug,
          c.cls,
          c.rows,
          c.open,
          c.oracle,
          c.ours,
          c.absDiff,
          share(c.absDiff, c.oracle),
        ]),
    ),
  );

  // ----------------------------------------------------------------- cohort
  out.push("## Cohort selection\n");
  if (plan.source === "cohort-in") {
    out.push(
      `Reused from the cohort file: ${plan.creators.length} creators re-checked with the service's counted-channel rule.\n`,
    );
  } else {
    out.push(
      "Candidates are ranked with no platform filter, then classified by their COUNTED channels (creator-channel-eligibility.ts, as popular-games.ts L466-505) " +
        `and walked in order until the target is met, within a budget. Controls are a seeded sample (seed \`${args.seed}\`, ≥ ${args.minControlAirtime} airtime min).\n`,
    );
    for (const pool of plan.pools) {
      out.push(
        `### Pool: ${pool.label} (${pool.candidates} candidates, budget ${pool.budget}, ${pool.examined} examined)\n`,
      );
      out.push(
        "```sql\n" +
          pool.text.trim() +
          "\n```\n" +
          `Parameters: ${JSON.stringify(pool.values)}\n`,
      );
      const rej = plan.rejected[pool.label];
      out.push(
        rej.size === 0
          ? "Rejected after the counted-channel check: none.\n"
          : `Rejected after the counted-channel check: ${[...rej].map(([why, n]) => `${n} × ${why}`).join("; ")}.\n`,
      );
    }
  }
  out.push("### Creators\n");
  out.push(
    table(
      [
        "#",
        "class",
        "pool rank",
        "creator",
        "SH 30D airtime (h)",
        "counted channels",
        "excluded channels",
        "games served",
        "eligibility",
        "status",
      ],
      plan.creators.map((c, i) => [
        i + 1,
        c.cls,
        c.poolRank,
        `${c.slug} (${c.profileId})`,
        num(c.airtime30d / 60),
        c.channels
          .map((ch) => `${ch.key}${ch.username ? ` (${ch.username})` : ""}`)
          .join(", "),
        c.excluded.length,
        c.served.size,
        c.authoritative ? "authoritative" : "not authoritative",
        completeness.gaps.has(c.profileId)
          ? "INCOMPLETE"
          : scored.unusableCreators.includes(c)
            ? "UNUSABLE ROWS"
            : scored.incomparableCreators.some((i) => i.creator === c)
              ? "INCOMPARABLE"
              : "scored",
      ]),
    ),
  );

  // ----------------------------------------------------------- completeness
  out.push("## Completeness\n");
  const read = oracle.files.filter((f) => f.status === "ok").length;
  const cached = oracle.files.filter((f) => f.source === "cache").length;
  out.push(
    `- From the oracle cache: ${cached} platform-days; read from S3 in this run: ${oracle.files.length - cached}.`,
  );
  out.push(
    `- Platform-day files read in full: ${read} of ${oracle.files.length}; rows returned for the cohort: ${oracle.files.reduce((a, f) => a + f.rows, 0)}; ids outside the cohort: ${oracle.unexpectedIds}.`,
  );
  out.push(
    `- Platform-days not verified complete (file, import record, file count): **${completeness.platformDayIssues.length}**.`,
  );
  out.push(
    `- Channel-days reconciled (S3 vs database vs session rollups): ${completeness.channelDays}; genuinely idle (no rows anywhere, rollups quiet): ${completeness.idleChannelDays}; gaps: **${[...completeness.gapCounts.values()].reduce((a, b) => a + b, 0)}**.`,
  );
  for (const [kind, n] of [...completeness.gapCounts].sort(
    (a, b) => b[1] - a[1],
  ))
    out.push(`  - ${n} × ${kind}`);
  out.push(
    `- Creators with a gap (not scored): **${completeness.gaps.size}**. Creators with an unusable game (not scored, whole creator): **${scored.unusableCreators.length}** (${scored.incompleteGames.length} games).`,
  );
  out.push(
    `- Blank-game rows (not served; outside both sides): ${oracle.blank.size} channels, ${[...oracle.blank.values()].reduce((a, b) => a + b, 0)} min.\n`,
  );
  out.push("### Platform-day files\n");
  out.push(
    table(
      ["platform", "day", "source", "read attempts", "status", "rows"],
      oracle.files.map((f) => [
        f.shPlatform,
        f.day,
        f.source,
        f.attempts,
        f.status,
        f.rows,
      ]),
    ),
  );
  if (completeness.platformDayIssues.length > 0) {
    out.push("### Platform-days not verified complete\n");
    out.push(
      table(
        ["platform", "day", "issue"],
        completeness.platformDayIssues
          .slice(0, 60)
          .map((i) => [i.shPlatform, i.day, i.issue]),
      ),
    );
  }
  if (scored.incompleteCreators.length > 0) {
    out.push(
      "### Creators with coverage gaps (not scored; largest 30 by gaps)\n",
    );
    out.push(
      table(
        [
          "creator",
          "class",
          "gaps",
          "first gaps (channel day [game]: kind; S3 / database / rollup minutes)",
        ],
        scored.incompleteCreators
          .map((c) => ({ c, gaps: completeness.gaps.get(c.profileId) ?? [] }))
          .sort((a, b) => b.gaps.length - a.gaps.length)
          .slice(0, 30)
          .map(({ c, gaps }) => [
            c.slug,
            c.cls,
            gaps.length,
            gaps
              .slice(0, 3)
              .map(
                (g) =>
                  `${g.channel} ${g.day}${g.game ? ` [${g.game}]` : ""}: ${g.kind}; ${g.s3 ?? "—"} / ${g.db ?? "—"} / ${g.active ?? "—"}`,
              )
              .join(" ‖ "),
          ]),
      ),
    );
  }
  if (scored.incompleteGames.length > 0) {
    out.push(
      "### Games with unusable samples (their creators are not scored at all)\n",
    );
    out.push(
      table(
        ["creator", "class", "game", "ours", "first reasons"],
        scored.incompleteGames
          .slice(0, 40)
          .map((g) => [
            g.slug,
            g.cls,
            g.game,
            g.ours,
            g.reasons.slice(0, 2).join(" ‖ "),
          ]),
      ),
    );
    if (scored.incompleteGames.length > 40)
      out.push(
        `… and ${scored.incompleteGames.length - 40} more (see --json).\n`,
      );
  }
  if (scored.incomparableCreators.length > 0) {
    out.push("### Incomparable after the read (in the cohort, not scored)\n");
    out.push(
      table(
        ["creator", "class", "reason"],
        scored.incomparableCreators
          .slice(0, 60)
          .map((i) => [i.creator.slug, i.creator.cls, i.reason]),
      ),
    );
  }
  if (plan.incomparable.length > 0) {
    out.push(
      "### Incomparable creators (left out of the cohort and the score)\n",
    );
    out.push(
      "The oracle reads the counted channels' profile_game minutes only. Where the page also serves rows filed under the profile on other channels, " +
        "or minutes from rollups, sessions or snapshots, a difference would not be the estimator's.\n",
    );
    out.push(
      table(
        [
          "creator",
          "class",
          "reason",
          "channels filed under the profile (minutes in window)",
        ],
        plan.incomparable
          .slice(0, 60)
          .map((i) => [
            i.slug,
            i.cls,
            i.reason,
            i.extra.map((e) => `${e.key} (${e.minutes})`).join(", ") || "—",
          ]),
      ),
    );
  }
  out.push("## What the fix should show\n");
  out.push(
    "After the exact-union fix, run the same command with `--cohort-in <the cohort file>` (same `--now` window): the multi-channel Open rows and Σ|diff| " +
      "should fall to ~0 (Exact + Material ≈ 100%), the 'ours under' count should vanish in every simulcast-day bucket, and the controls must stay unchanged. " +
      "Rows that stay Open then come from another cause that the completeness section would show.\n",
  );
  return out.join("\n");
}

/** After the S3 reads: the name catalog must still be the one the resolver was built from. */
async function recheckNameCatalog(s: S, plan: Plan): Promise<void> {
  const prisma = new s.prismaPkg.PrismaClient() as unknown as PrismaClient;
  try {
    const sources = await readOnly(s, prisma, 60, (tx) =>
      s.names.loadGameNameSources(tx),
    );
    if (nameFingerprint(sources) !== plan.nameFingerprint)
      plan.nameCatalogProblem = "name catalog changed during the sweep; rerun";
  } catch (error) {
    plan.nameCatalogProblem = `name catalog could not be re-read at the end of the sweep (${redact(error)}); rerun`;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// --------------------------------------------------------------------- main

async function main() {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `[popular-games-sweep] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 2;
    return;
  }
  if (!process.env.DATABASE_URL) {
    console.error("[popular-games-sweep] DATABASE_URL is not set");
    process.exitCode = 1;
    return;
  }
  let cohortIn: CohortFile | null = null;
  try {
    if (args.cohortIn) {
      cohortIn = readCohortFile(args.cohortIn);
      if (!args.nowGiven) args = { ...args, now: new Date(cohortIn.now) };
    }
    if (
      args.cohortOut &&
      (existsSync(args.cohortOut) || !existsSync(dirname(args.cohortOut)))
    ) {
      throw new Error(
        `--cohort-out: ${args.cohortOut} exists or its directory does not`,
      );
    }
    if (args.oracleCache)
      mkdirSync(args.oracleCache, { recursive: true, mode: 0o700 });
    // Fail first on a missing DuckDB, extension or S3 secret, before any slow work.
    await preflightDuckDb(args.duckdb);
  } catch (error) {
    console.error(`[popular-games-sweep] ${redact(error)}`);
    process.exitCode = 1;
    return;
  }
  const s = await loadServices();
  if (cohortIn) {
    const since = dayKeyOf(s.popular.popularGamesWindowStart(args.now));
    const until = dayKeyOf(s.popular.popularGamesWindowEnd(args.now));
    if (
      since !== cohortIn.window.since ||
      until !== cohortIn.window.untilExclusive
    ) {
      console.error(
        `[popular-games-sweep] the window of --now (${since}..${until}) differs from the cohort file's (${cohortIn.window.since}..${cohortIn.window.untilExclusive}): not comparable`,
      );
      process.exitCode = 1;
      return;
    }
  }
  const prisma = new s.prismaPkg.PrismaClient() as unknown as PrismaClient;
  let plan: Plan | null = null;
  try {
    plan = await buildCohort(s, prisma, args, cohortIn);
  } catch (error) {
    console.error(
      `[popular-games-sweep] ${s.discovery.safeErrorMessage(error, [process.env.DATABASE_URL, process.env.DIRECT_URL])}`,
    );
    process.exitCode = 1;
  } finally {
    // All database work is done: S3 downloads can outlast a connection.
    await prisma.$disconnect().catch(() => undefined);
  }
  if (!plan) return;
  if (plan.creators.length === 0) {
    console.error("[popular-games-sweep] the cohort is empty");
    process.exitCode = 1;
    return;
  }
  const incompleteCohort =
    plan.shortfall.multi > 0 ||
    plan.shortfall.control > 0 ||
    plan.comparability.length > 0;
  if (args.cohortOut) {
    if (incompleteCohort) {
      // Never a replayable file for a roster that failed selection.
      log("cohort NOT written: the target was not met");
    } else {
      // 'wx': never overwrites. Written before the S3 reads so a failed read keeps it.
      writeFileSync(
        args.cohortOut,
        JSON.stringify(cohortFileOf(plan, args), null, 2) + "\n",
        { flag: "wx" },
      );
      plan.cohortWritten = true;
      log(`cohort written to ${args.cohortOut}`);
    }
  }
  log(
    `cohort: ${plan.creators.length} creators; reading profile_game files with ${args.duckdb}`,
  );
  const platformsInCohort = new Set(
    plan.creators.flatMap((c) => c.channels.map((ch) => ch.shPlatform)),
  );
  const expectedFiles =
    utcDays(plan.since, plan.until).length * platformsInCohort.size;
  let oracle: Oracle;
  let lister: Awaited<ReturnType<typeof openS3Lister>> | null = null;
  try {
    lister = await openS3Lister();
    oracle = await readOracle(args, plan, lister.list, cohortIn);
  } catch (error) {
    console.error(`[popular-games-sweep] ${redact(error)}`);
    process.exitCode = 1;
    return;
  } finally {
    lister?.close();
  }
  await recheckNameCatalog(s, plan);
  const completeness = reconcile(plan, oracle);
  const scored = scoreAll(plan, oracle, completeness);
  const v = verdict(plan, oracle, completeness, scored, expectedFiles);
  if (v.fatal) process.exitCode = 1;
  console.log(markdown(args, plan, oracle, completeness, scored, v));
  if (args.json) {
    console.log("\n```json");
    console.log(
      JSON.stringify(
        {
          window: {
            since: dayKeyOf(plan.since),
            untilExclusive: dayKeyOf(plan.until),
            now: args.now.toISOString(),
          },
          source: plan.source,
          liveMetricsDate: plan.liveDate,
          args: { ...args, now: args.now.toISOString() },
          verdict: v,
          // Informational copy of the roster (null when selection failed).
          // NOT replayable: --cohort-in reads only the file --cohort-out wrote.
          cohort: incompleteCohort ? null : cohortFileOf(plan, args),
          pools: plan.pools,
          creators: scored.creators,
          rows: scored.rows,
          incompleteGames: scored.incompleteGames,
          unusableCreators: scored.unusableCreators.map((c) => c.slug),
          incomparableAfterRead: scored.incomparableCreators.map((i) => ({
            slug: i.creator.slug,
            reason: i.reason,
          })),
          incompleteCreators: scored.incompleteCreators.map((c) => ({
            slug: c.slug,
            profileId: c.profileId,
            gaps: completeness.gaps.get(c.profileId),
          })),
          incomparable: plan.incomparable,
          comparability: plan.comparability,
          platformDayIssues: completeness.platformDayIssues,
          gapCounts: Object.fromEntries(completeness.gapCounts),
          files: oracle.files,
        },
        (_k, val) =>
          typeof val === "bigint"
            ? val.toString()
            : val === Infinity
              ? "Infinity"
              : val,
        2,
      ),
    );
    console.log("```");
  }
}

void main();
