/**
 * Where a creator's Popular Games airtime differs from Stream Hatchet BI, per
 * UTC day x channel x platform. Read-only diagnosis, no product code.
 *
 * WHY. QA round 2 (GetNoticed, checked 2026-12-17) found AlphaKep (SH creator
 * 91282166) short on Popular Games, last 30 days, window [Nov 17, Dec 17)
 * UTC: Rocket League 13,723 SH vs 13,389 ours (-334 min), Grand Theft Auto
 * VI 2,708 vs 2,643 (-65 min), while Stats airtime is within 14 min and three
 * Rocket League streams match exactly. SH notes that its Combined view
 * "consolidates Twitch/YouTube overlap".
 *
 * WHAT. It re-runs getPopularGames' own steps (popular-games.ts: eligibility,
 * source precedence per platform, name mapping, overlap removal) on the same
 * rows, using the service's exported helpers, and keeps every input visible:
 *  - each channel the profile holds or SH's contact lists, counted or not
 *    and why (creator-channel-eligibility.ts);
 *  - profile_game import status and file days per platform/channel/day;
 *  - every raw game name on those channels and what it resolves to;
 *  - per game, per UTC day x channel: SH file minutes, rollup minutes,
 *    session-fact minutes (with how exact their timing is), the source tier
 *    used, live intervals, the contribution before and after overlap removal;
 *  - per multi-channel day: plain sum, our estimate, the exact same-game
 *    union where the session facts give the game's timing, and bounds on it
 *    otherwise;
 *  - totals per game for Twitch only, YouTube only and combined, the served
 *    figure from getPopularGames itself, shifted windows, and a "gap
 *    explained by" line against SH's figures.
 *
 * Read-only by construction: one REPEATABLE READ transaction that starts
 * with SET TRANSACTION READ ONLY (Postgres refuses any write in it), only
 * findMany/findUnique reads plus the service's own reads, nothing written to
 * disk. Output goes to stdout. No Stream Hatchet API call is made; S3 is
 * read (GetObject only) solely with --sh-stretches, after that transaction
 * has closed.
 *
 * The rows are read as they are now, not as they were when QA looked: rows
 * updated at or after --qa-at are flagged, since an import after the check
 * may have changed them.
 *
 * Usage (DATABASE_URL from the env file; it is never printed):
 *   pnpm exec tsx --tsconfig apps/web/tsconfig.json \
 *     --env-file=apps/web/.env.local scripts/qa/alphakep-popular-games.ts \
 *     [--sh-creator 91282166 | --profile <uuid>] [--now 2026-12-17T12:00:00Z] \
 *     [--games "Rocket League,Grand Theft Auto VI"] \
 *     [--sh "Rocket League=13723,Grand Theft Auto VI=2708"] \
 *     [--sh-twitch "Game=min,..."] [--sh-youtube "Game=min,..."] \
 *     [--qa-ours "Rocket League=13389,Grand Theft Auto VI=2643"] \
 *     [--pad-days 1] [--qa-at 2026-12-17T00:00:00Z] [--json]
 *
 *   --sh-creator  SH contact id; the profile is the one holding its creator
 *                 row in ShLiveMetric (default 91282166, AlphaKep).
 *   --profile     the creator profile id instead (its contact is looked up).
 *   --now         the request time the page is replayed at; the window is
 *                 the 30 complete UTC days before its day (as the service).
 *   --games       catalog names of the games to explain.
 *   --sh          SH Combined minutes per game (defaults to the QA figures
 *                 for 91282166 at the default --now); --sh-twitch and
 *                 --sh-youtube add per-platform SH figures when known.
 *   --pad-days    days read either side of the window for the boundary
 *                 checks (0-7, default 1).
 *   --qa-ours     our page's minutes per game as QA read them (defaults to
 *                 the QA readings 13389 / 2643 for 91282166 at the default
 *                 --now). Printed next to the replays; a mismatch is flagged.
 *   --qa-at       when QA read the page (default --now). profile_game days
 *                 whose import record was created at or after it had no file
 *                 rows then and are left out of the "as-at-QA" replay (the
 *                 page does not wait for a day's import). Days only
 *                 re-imported, or rows only updated, after it were there at
 *                 QA: flagged and counted, never dropped. The "gap explained
 *                 by" line is matched against SH − the as-at-QA replay; a
 *                 second line does the same against SH − served now.
 *   --sh-stretches  (or a bare --sh with no value) after the database
 *                 transaction has closed, read SH's sessions_games stretches
 *                 from S3 (AWS profile streamhatchet-readonly, GetObject
 *                 only, streamed in memory) for the counted channels: one
 *                 file per platform per day of the read range (window ±
 *                 pad), live or not in our rows. Reports the exact
 *                 per-minute same-game union per game per day across
 *                 channels, each channel's union against its profile_game
 *                 minutes, channel-days SH has and we lack, and per game the
 *                 line "exact stretch union = N (SH M, ours K)". That line
 *                 says INCOMPLETE when an in-window file was not read in
 *                 full, INVALID ROWS when a counted channel's row could not
 *                 be used, and CAUTION with the number of channel-days that
 *                 disagree with file minutes. A file not read in full or any
 *                 unused counted-channel row (window or pad days) makes the
 *                 run exit 1.
 *   --json        also print the full result as JSON after the markdown.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { Platform, PrismaClient } from "@prisma/client";

const DAY_MS = 24 * 60 * 60 * 1000;
/** popular-games.ts SESSION_LOOKBACK_DAYS. */
const SESSION_LOOKBACK_DAYS = 3;
const RUN_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_SH_CREATOR = "91282166";
const DEFAULT_NOW = "2026-12-17T12:00:00.000Z";
const DEFAULT_GAMES = ["Rocket League", "Grand Theft Auto VI"];
/** QA round 2, Creator Profile 2 B25:C31 (SH Combined, minutes). */
const QA_REFERENCE = "Rocket League=13723,Grand Theft Auto VI=2708";
/** QA round 2, the same rows: what our page showed QA (minutes). */
const QA_OURS_REFERENCE = "Rocket League=13389,Grand Theft Auto VI=2643";
/** popular-games.ts PROFILE_FILE_PLATFORM. */
const FILE_PLATFORM: Partial<Record<Platform, string>> = {
  kick: "kick",
  twitch: "twitch",
  youtube: "yt",
};
const SUPPORTED: Platform[] = ["kick", "twitch", "youtube"];

/**
 * The services, loaded only once DATABASE_URL is known to be set: loading
 * the Prisma client reads packages/database/.env for a variable the
 * environment lacks (workers/check-public-metrics.ts does the same).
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
  rollups: await import("@twitchmetrics/core/rollups"),
});
type S = Awaited<ReturnType<typeof loadServices>>;
type ServiceContribution = Parameters<
  S["popular"]["rankPopularGameContributions"]
>[0][number];

// ---------------------------------------------------------------- arguments

type Args = {
  shCreator: string | null;
  profileId: string | null;
  now: Date;
  games: string[];
  sh: Map<string, number>;
  shTwitch: Map<string, number>;
  shYoutube: Map<string, number>;
  /** Our page's figures as QA read them. */
  qaOurs: Map<string, number>;
  padDays: number;
  qaAt: Date;
  json: boolean;
  /** Read SH's sessions_games stretches from S3 (--sh-stretches / bare --sh). */
  stretches: boolean;
};

const USAGE =
  "usage: alphakep-popular-games.ts [--sh-creator ID | --profile UUID] [--now ISO] " +
  '[--games "A,B"] [--sh "A=min,B=min"] [--sh-twitch ...] [--sh-youtube ...] ' +
  '[--qa-ours "A=min,B=min"] [--pad-days N] [--qa-at ISO] [--sh-stretches | --sh] [--json]';

function parseRefs(value: string, flag: string): Map<string, number> {
  const refs = new Map<string, number>();
  for (const part of value.split(",")) {
    if (!part.trim()) continue;
    const at = part.lastIndexOf("=");
    const name = part.slice(0, at).trim();
    const minutes = Number(part.slice(at + 1).trim());
    if (at <= 0 || !name || !Number.isFinite(minutes) || minutes < 0) {
      throw new Error(`${flag}: expected "Game=minutes,...", got "${part}"`);
    }
    refs.set(name, minutes);
  }
  return refs;
}

function parseDate(value: string, flag: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`${flag}: not a date: "${value}"`);
  }
  return date;
}

function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  let json = false;
  let stretches = false;
  const takesValue = new Set([
    "--sh-creator",
    "--profile",
    "--now",
    "--games",
    "--sh",
    "--sh-twitch",
    "--sh-youtube",
    "--qa-ours",
    "--pad-days",
    "--qa-at",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    // Stretch mode. A bare --sh (nothing after it, or another flag) is its
    // alias; --sh with a value stays the SH reference minutes below.
    if (
      arg === "--sh-stretches" ||
      (arg === "--sh" &&
        (argv[i + 1] === undefined || argv[i + 1]!.startsWith("--")))
    ) {
      stretches = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (!takesValue.has(flag))
      throw new Error(`unknown argument "${arg}"\n${USAGE}`);
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value\n${USAGE}`);
    values.set(flag, value);
  }

  const profileId = values.get("--profile") ?? null;
  if (profileId !== null && !/^[0-9a-f-]{36}$/i.test(profileId)) {
    throw new Error(`--profile: not a uuid: "${profileId}"`);
  }
  const shCreator =
    values.get("--sh-creator") ?? (profileId ? null : DEFAULT_SH_CREATOR);
  if (shCreator !== null && !/^\d{1,19}$/.test(shCreator)) {
    throw new Error(`--sh-creator: not a numeric id: "${shCreator}"`);
  }
  const now = parseDate(values.get("--now") ?? DEFAULT_NOW, "--now");
  const padDays = Number(values.get("--pad-days") ?? "1");
  if (!Number.isInteger(padDays) || padDays < 0 || padDays > 7) {
    throw new Error("--pad-days: an integer from 0 to 7");
  }
  const games = (values.get("--games") ?? DEFAULT_GAMES.join(","))
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
  if (games.length === 0) throw new Error("--games: at least one game");
  const isQaCase =
    shCreator === DEFAULT_SH_CREATOR &&
    !values.has("--now") &&
    !values.has("--games");
  const shValue = values.get("--sh") ?? (isQaCase ? QA_REFERENCE : "");
  return {
    shCreator,
    profileId,
    now,
    games,
    sh: parseRefs(shValue, "--sh"),
    shTwitch: parseRefs(values.get("--sh-twitch") ?? "", "--sh-twitch"),
    shYoutube: parseRefs(values.get("--sh-youtube") ?? "", "--sh-youtube"),
    qaOurs: parseRefs(
      values.get("--qa-ours") ?? (isQaCase ? QA_OURS_REFERENCE : ""),
      "--qa-ours",
    ),
    padDays,
    qaAt: values.has("--qa-at")
      ? parseDate(values.get("--qa-at")!, "--qa-at")
      : now,
    json,
    stretches,
  };
}

// ------------------------------------------------------------------ helpers

type Iv = [number, number];

const dayKeyOf = (date: Date) => date.toISOString().slice(0, 10);

function utcDays(since: Date, until: Date): Date[] {
  const days: Date[] = [];
  for (let t = since.getTime(); t < until.getTime(); t += DAY_MS) {
    days.push(new Date(t));
  }
  return days;
}

/** Minutes two merged interval lists share. */
function sharedMinutes(a: Iv[], b: Iv[]): number {
  let total = 0;
  for (const [a0, a1] of a) {
    for (const [b0, b1] of b) {
      total += Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
    }
  }
  return total;
}

const num = (n: number, digits = 1) =>
  Number.isFinite(n) ? n.toFixed(digits) : "—";
const signed = (n: number, digits = 1) =>
  `${n > 0 ? "+" : ""}${num(n, digits)}`;
/** Minutes as h:mm, as the widget shows them. */
function hm(minutes: number): string {
  const whole = Math.round(minutes);
  const sign = whole < 0 ? "-" : "";
  const abs = Math.abs(whole);
  return `${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, "0")}`;
}
const ivText = (ivs: Iv[]) =>
  ivs.length === 0
    ? "—"
    : ivs.map(([a, b]) => `${Math.round(a)}–${Math.round(b)}`).join(" ");

function table(headers: string[], rows: (string | number)[][]): string {
  if (rows.length === 0) return "_none_\n";
  const esc = (v: string | number) => String(v).replace(/\|/g, "\\|");
  return (
    [
      `| ${headers.join(" | ")} |`,
      `| ${headers.map(() => "---").join(" | ")} |`,
      ...rows.map((row) => `| ${row.map(esc).join(" | ")} |`),
    ].join("\n") + "\n"
  );
}

// ---------------------------------------------------------------- data rows

type FileRow = {
  platform: string;
  platformUserId: string;
  date: Date;
  gameName: string;
  shGameId: string | null;
  airtimeMinutes: number;
  minutesWatched: bigint;
  creatorProfileId: string | null;
  updatedAt: Date;
};
type FileDay = {
  platform: string;
  platformUserId: string;
  date: Date;
  intervals: unknown;
  airtimeMinutes: number;
  gameNames: string[];
  creatorProfileId: string | null;
  updatedAt: Date;
};
type RollupRow = {
  platform: string;
  platformUserId: string;
  date: Date;
  gameName: string;
  sessionCount: number;
  airtimeMinutes: number;
  minutesWatched: bigint;
  creatorProfileId: string | null;
  updatedAt: Date;
};
type FactRow = {
  id: string;
  platform: string;
  platformUserId: string;
  platformVideoId: string | null;
  streamBeginsAt: Date;
  streamEndsAt: Date;
  primaryGameName: string | null;
  allGameNames: string[];
  gameMinutesByDay: unknown;
  airtimeMinutes: number;
  minutesWatched: bigint;
  creatorProfileId: string | null;
};
type SnapshotRow = {
  platform: Platform;
  snapshotAt: Date;
  extendedMetrics: unknown;
};

type ChannelInfo = {
  key: string;
  platform: string;
  platformUserId: string;
  username: string | null;
  profileId: string | null;
  /** How the profile relates to the channel. */
  role: string;
  /** Whether getPopularGames looks the channel up and keeps its rows. */
  status: string;
  /** SH's own 30-day airtime for the channel in ShLiveMetric, if listed. */
  shAirtime30d: number | null;
  shContact: string | null;
};

type Tier = "file" | "rollup" | "session" | "snapshot";
type Contribution = ServiceContribution & {
  meta: {
    tier: Tier;
    channel: string | null;
    day: string | null;
    rawName: string;
    before: number;
    after: number;
  };
};

/** One fact's stretch inside one UTC day and what it says about games. */
type FactPiece = {
  factId: string;
  videoId: string | null;
  channel: string;
  day: string;
  start: number;
  end: number;
  /** Minutes per normalised catalog name (or raw name if unresolved). */
  games: Map<string, number>;
  /** "per-game file" | "single game" | "equal split" | "no game". */
  basis: string;
};

// --------------------------------------------------------------- the replay

type Ctx = {
  s: S;
  profileId: string;
  file: FileRow[];
  fileDays: FileDay[];
  rollups: RollupRow[];
  facts: FactRow[];
  snapshots: SnapshotRow[];
  serviceFileIds: Set<string>;
  serviceSessionIds: Set<string>;
  excluded: ReadonlySet<string>;
  index: Map<string, string>;
  catalogNameById: Map<string, string>;
};

const idKey = (platform: string, id: string) => `${platform}\u0000${id}`;

function fileCounted(
  ctx: Ctx,
  row: {
    platform: string;
    platformUserId: string;
    creatorProfileId: string | null;
  },
) {
  return (
    (row.creatorProfileId === ctx.profileId ||
      ctx.serviceFileIds.has(idKey(row.platform, row.platformUserId))) &&
    !ctx.excluded.has(ctx.s.elig.channelKey(row.platform, row.platformUserId))
  );
}
function sessionCounted(
  ctx: Ctx,
  row: {
    platform: string;
    platformUserId: string;
    creatorProfileId: string | null;
  },
) {
  return (
    (row.creatorProfileId === ctx.profileId ||
      ctx.serviceSessionIds.has(idKey(row.platform, row.platformUserId))) &&
    !ctx.excluded.has(ctx.s.elig.channelKey(row.platform, row.platformUserId))
  );
}

/** The catalog game a name resolves to, as popular-games.ts L705-716. */
function resolveName(ctx: Ctx, name: string, platform: string): string {
  const id = ctx.s.names.gameIdForName(ctx.index, name, platform);
  const catalog = id ? ctx.catalogNameById.get(id) : undefined;
  return catalog ? catalog.trim() : name.trim();
}
const gameKey = (ctx: Ctx, name: string, platform: string) =>
  ctx.s.names.normalizePopularGameName(resolveName(ctx, name, platform));

type Replica = {
  since: Date;
  until: Date;
  contributions: Contribution[];
  live: Map<string, Iv[]>;
  liveSource: Map<string, "file" | "sessions">;
  tierByPlatform: Map<string, Tier>;
  ranked: ReturnType<S["popular"]["rankPopularGameContributions"]>;
};

/**
 * getPopularGames (popular-games.ts L618-737) on the rows already read, for
 * the window [since, until). Same order of steps and the same helpers; the
 * only addition is `meta` on each contribution.
 */
function replicate(ctx: Ctx, since: Date, until: Date): Replica {
  const { s } = ctx;
  const inWindow = (d: Date) => d >= since && d < until;
  const fileRows = ctx.file.filter(
    (r) => inWindow(r.date) && fileCounted(ctx, r),
  );
  const fileDays = ctx.fileDays.filter(
    (r) => inWindow(r.date) && fileCounted(ctx, r),
  );
  const rollups = ctx.rollups.filter(
    (r) => inWindow(r.date) && sessionCounted(ctx, r),
  );
  const lookback = new Date(since.getTime() - SESSION_LOOKBACK_DAYS * DAY_MS);
  const sessions = ctx.facts.filter(
    (f) =>
      f.streamBeginsAt >= lookback &&
      f.streamBeginsAt < until &&
      sessionCounted(ctx, f),
  );
  const snapshots = ctx.snapshots.filter((r) => inWindow(r.snapshotAt));
  const internal = (p: string) =>
    s.identity.internalPlatformForStreamHatchet(p);
  const tierByPlatform = new Map<string, Tier>();
  const meta = (
    tier: Tier,
    channel: string | null,
    day: string | null,
    rawName: string,
  ) => ({
    tier,
    channel,
    day,
    rawName,
    before: 0,
    after: 0,
  });

  const filePlatforms = new Set<Platform>();
  const contributions: Contribution[] = [];
  for (const row of fileRows) {
    const platform = internal(row.platform);
    if (!platform) continue;
    filePlatforms.add(platform);
    tierByPlatform.set(platform, "file");
    if (!row.gameName.trim()) continue;
    const day = dayKeyOf(row.date);
    const channel = `${platform}:${row.platformUserId}`;
    contributions.push({
      gameName: row.gameName,
      platform,
      minutesWatched: row.minutesWatched,
      airtimeMinutes: row.airtimeMinutes,
      sessionCount: 0,
      observationCount: 0,
      estimated: false,
      dayKey: day,
      channelKey: channel,
      meta: meta("file", channel, day, row.gameName),
    });
  }

  const rollupPlatforms = new Set<Platform>(filePlatforms);
  for (const rollup of rollups) {
    const platform = internal(rollup.platform);
    if (platform && filePlatforms.has(platform)) continue;
    if (platform) {
      rollupPlatforms.add(platform);
      tierByPlatform.set(platform, "rollup");
    }
    if (!rollup.gameName.trim()) continue;
    const day = dayKeyOf(rollup.date);
    const channel = `${platform ?? rollup.platform}:${rollup.platformUserId}`;
    contributions.push({
      gameName: rollup.gameName,
      platform,
      minutesWatched: rollup.minutesWatched,
      airtimeMinutes: rollup.airtimeMinutes,
      sessionCount: rollup.sessionCount,
      observationCount: 0,
      estimated: false,
      dayKey: day,
      channelKey: channel,
      meta: meta("rollup", channel, day, rollup.gameName),
    });
  }

  const sessionPlatforms = new Set<Platform>();
  for (const session of sessions) {
    const platform = internal(session.platform);
    if (!platform || rollupPlatforms.has(platform)) continue;
    if (session.streamBeginsAt < since) continue;
    const gameName = session.primaryGameName?.trim();
    if (!gameName) continue;
    sessionPlatforms.add(platform);
    tierByPlatform.set(platform, "session");
    contributions.push({
      gameName,
      platform,
      minutesWatched: session.minutesWatched,
      airtimeMinutes: session.airtimeMinutes,
      sessionCount: 1,
      observationCount: 0,
      estimated: false,
      // No dayKey/channelKey: the service leaves sessions out of overlap
      // removal. Kept in meta for display only.
      meta: meta(
        "session",
        `${platform}:${session.platformUserId}`,
        dayKeyOf(session.streamBeginsAt),
        gameName,
      ),
    });
  }

  for (const snapshot of snapshots) {
    if (
      rollupPlatforms.has(snapshot.platform) ||
      sessionPlatforms.has(snapshot.platform)
    ) {
      continue;
    }
    const c = s.popular.snapshotToPopularGameContribution(snapshot);
    if (!c) continue;
    if (!tierByPlatform.has(snapshot.platform))
      tierByPlatform.set(snapshot.platform, "snapshot");
    contributions.push({
      ...c,
      meta: meta("snapshot", null, dayKeyOf(snapshot.snapshotAt), c.gameName),
    });
  }

  for (const c of contributions) {
    c.gameName = resolveName(ctx, c.gameName, c.platform ?? "");
  }

  const live = s.popular.liveIntervalsByDayAndChannel(
    sessions.map((session) => ({
      channelKey: `${internal(session.platform) ?? session.platform}:${session.platformUserId}`,
      beginsAt: session.streamBeginsAt,
      endsAt: session.streamEndsAt,
    })),
  );
  const liveSource = new Map<string, "file" | "sessions">();
  for (const key of live.keys()) liveSource.set(key, "sessions");
  const fileLive = s.popular.liveIntervalsFromChannelDays(
    fileDays.map((day) => ({
      channelKey: `${internal(day.platform) ?? day.platform}:${day.platformUserId}`,
      date: day.date,
      intervals: day.intervals,
    })),
  );
  for (const [key, intervals] of fileLive) {
    live.set(key, intervals);
    liveSource.set(key, "file");
  }

  for (const c of contributions) c.meta.before = c.airtimeMinutes;
  s.popular.removeGameAirtimeOverlap(contributions, live);
  for (const c of contributions) c.meta.after = c.airtimeMinutes;
  const ranked = s.popular.rankPopularGameContributions(contributions, 100_000);
  return {
    since,
    until,
    contributions,
    live,
    liveSource,
    tierByPlatform,
    ranked,
  };
}

/** Each fact's stretch per UTC day, with its game minutes and how known. */
function factPieces(ctx: Ctx, facts: FactRow[]): FactPiece[] {
  const { s } = ctx;
  const pieces: FactPiece[] = [];
  for (const fact of facts) {
    const platform =
      s.identity.internalPlatformForStreamHatchet(fact.platform) ??
      fact.platform;
    const channel = `${platform}:${fact.platformUserId}`;
    const end = fact.streamEndsAt.getTime();
    let cursor = fact.streamBeginsAt.getTime();
    while (cursor < end) {
      const dayStart = Math.floor(cursor / DAY_MS) * DAY_MS;
      const sliceEnd = Math.min(end, dayStart + DAY_MS);
      const day = dayKeyOf(new Date(dayStart));
      const start = (cursor - dayStart) / 60_000;
      const stop = (sliceEnd - dayStart) / 60_000;
      const span = stop - start;
      const games = new Map<string, number>();
      let basis = "no game";
      const perGame = s.rollups.gameMinutesForDay(fact.gameMinutesByDay, day);
      if (perGame) {
        basis = "per-game file";
        for (const [name, minutes] of Object.entries(perGame)) {
          if (!name.trim()) continue;
          const key = gameKey(ctx, name, fact.platform);
          games.set(key, (games.get(key) ?? 0) + minutes);
        }
      } else {
        const names =
          fact.allGameNames.length > 0
            ? fact.allGameNames
            : fact.primaryGameName
              ? [fact.primaryGameName]
              : [];
        const keys = [
          ...new Set(
            names
              .filter((n) => n.trim())
              .map((n) => gameKey(ctx, n, fact.platform)),
          ),
        ];
        if (keys.length === 1) basis = "single game";
        else if (keys.length > 1) basis = "equal split";
        for (const key of keys) games.set(key, span / keys.length);
      }
      pieces.push({
        factId: fact.id,
        videoId: fact.platformVideoId,
        channel,
        day,
        start,
        end: stop,
        games,
        basis,
      });
      cursor = sliceEnd;
    }
  }
  return pieces;
}

// ----------------------------------------------------------------- diagnose

type Target = {
  label: string;
  catalogName: string;
  key: string;
  gameId: string | null;
};

type DayChannelRow = {
  day: string;
  channel: string;
  status: string;
  tierUsed: string;
  rawNames: string;
  fileMin: number | null;
  /** File minutes of the game that were not there at QA (day first imported after). */
  fileMissingAtQa: number;
  /** File minutes of the game that were there at QA but written again since. */
  fileRewrittenAfterQa: number;
  rollupMin: number | null;
  factMin: number | null;
  factBasis: string;
  factSegments: Iv[] | null;
  dayAirtime: number | null;
  live: Iv[];
  liveSource: string;
  share: number | null;
  before: number;
  after: number;
  removed: number;
};

type DayGroup = {
  day: string;
  channels: string[];
  sum: number;
  estimate: number;
  removed: number;
  liveOverlap: number;
  /**
   * Union of the session facts' same-game stretches. Session-fact timing,
   * not file minutes: compare with the estimate only where `timingMatchesFile`.
   */
  exactUnion: number | null;
  /** Every channel's fact minutes equal its used (file) minutes within 1. */
  timingMatchesFile: boolean;
  lowerBound: number;
  upperBound: number;
};

/**
 * A possible cause, as the minutes SH would have over us if it were the
 * whole cause, in each frame: `qa` against SH − (our page as at --qa-at),
 * `now` against SH − (our page now). Null: does not apply to that frame.
 */
type Candidate = { cause: string; qa: number | null; now: number | null };

type GameReport = {
  target: Target;
  rows: DayChannelRow[];
  groups: DayGroup[];
  sessionOrSnapshotMinutes: number;
  totals: Record<string, number | null>;
  altWindows: {
    label: string;
    since: string;
    until: string;
    minutes: number;
  }[];
  candidates: Candidate[];
  shCombined: number | null;
  shTwitch: number | null;
  shYoutube: number | null;
  /** Our figure as QA read it (--qa-ours). */
  qaOurs: number | null;
  servedNow: number | null;
  /** The replay without the file days first imported after --qa-at, rounded. */
  asAtQa: number;
  gapAtQa: number | null;
  gapNow: number | null;
  tolerance: number | null;
  warnings: string[];
  explainedAtQa: string;
  explainedNow: string;
};

async function diagnose(s: S, db: PrismaClient, args: Args) {
  const notes: string[] = [];
  const liveMetricsDate = await s.liveMetrics.getLiveMetricsDate(db);

  // The profile: from SH's creator row, or given.
  let profileId = args.profileId;
  let contactId: bigint | null = args.shCreator ? BigInt(args.shCreator) : null;
  if (!profileId) {
    if (!liveMetricsDate || contactId === null) {
      throw new Error("no completed live_metrics import: pass --profile");
    }
    const creatorRows = await db.shLiveMetric.findMany({
      where: {
        date: liveMetricsDate,
        level: "creator",
        platform: "",
        platformUserId: "",
        contactId,
      },
      select: { creatorProfileId: true },
    });
    const ids = [...new Set(creatorRows.map((r) => r.creatorProfileId))];
    if (ids.length !== 1) {
      throw new Error(
        `SH creator ${contactId} has ${ids.length} creator rows on ${liveMetricsDate.toISOString().slice(0, 10)} (${ids.join(", ") || "none"}): pass --profile`,
      );
    }
    profileId = ids[0]!;
  } else if (liveMetricsDate && contactId === null) {
    const rows = await db.shLiveMetric.findMany({
      where: {
        creatorProfileId: profileId,
        level: "creator",
        date: liveMetricsDate,
      },
      select: { contactId: true },
    });
    const contacts = [...new Set(rows.map((r) => r.contactId))];
    if (contacts.length === 1) contactId = contacts[0]!;
    else
      notes.push(
        `The profile has ${contacts.length} SH creator rows; contact channels are not listed.`,
      );
  }
  const profile = await db.creatorProfile.findUnique({
    where: { id: profileId },
    select: { id: true, displayName: true, slug: true, mergedIntoId: true },
  });
  if (!profile) throw new Error(`no creator profile ${profileId}`);
  if (profile.mergedIntoId) {
    notes.push(
      `Profile ${profile.id} is merged into ${profile.mergedIntoId}; the page reads that one, so it is used.`,
    );
    profileId = profile.mergedIntoId;
  }

  const since = s.popular.popularGamesWindowStart(args.now);
  const until = s.popular.popularGamesWindowEnd(args.now);
  const extSince = new Date(since.getTime() - args.padDays * DAY_MS);
  const extUntil = new Date(until.getTime() + args.padDays * DAY_MS);
  const extDays = utcDays(extSince, extUntil);

  // Channels and eligibility, exactly as getPopularGames (L466-505).
  const channels = await db.platformAccount.findMany({
    where: {
      creatorProfile: { OR: [{ id: profileId }, { mergedIntoId: profileId }] },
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
    db,
    profileId,
    channels.map(({ creatorProfileId, platform, platformUserId }) => ({
      creatorProfileId,
      platform,
      platformUserId,
    })),
    args.now,
  );
  const accounts = channels.filter((channel) =>
    eligibility.authoritative
      ? !eligibility.excludedFromStreams.has(
          s.elig.channelKey(channel.platform, channel.platformUserId),
        )
      : channel.creatorProfileId === profileId,
  );
  const serviceFileIds = new Set<string>();
  const serviceSessionIds = new Set<string>();
  for (const account of accounts) {
    const filePlatform = FILE_PLATFORM[account.platform];
    if (filePlatform)
      serviceFileIds.add(idKey(filePlatform, account.platformUserId));
    for (const p of s.identity.streamHatchetPlatforms(account.platform)) {
      serviceSessionIds.add(idKey(p, account.platformUserId));
    }
  }

  // SH's contact channels (any profile), to see channels the profile lacks.
  const contactChannels =
    liveMetricsDate && contactId !== null
      ? await db.shLiveMetric.findMany({
          // The platform codes the service's own channel lookup can name
          // (streamHatchetPlatforms of twitch, kick, youtube), which also
          // lets the (date, level, platform, ...) index serve the read.
          where: {
            date: liveMetricsDate,
            level: "channel",
            platform: { in: ["twitch", "kick", "yt", "ytg"] },
            contactId,
          },
          select: {
            platform: true,
            platformUserId: true,
            username: true,
            creatorProfileId: true,
            airtimeMinutes30d: true,
          },
        })
      : [];

  const registry = new Map<string, ChannelInfo>();
  const decisionByKey = new Map(
    eligibility.decisions.map(
      (d) => [s.elig.channelKey(d.platform, d.platformUserId), d] as const,
    ),
  );
  for (const c of channels) {
    const key = s.elig.channelKey(c.platform, c.platformUserId);
    const decision = decisionByKey.get(key);
    const own = c.creatorProfileId === profileId;
    const excluded = eligibility.excludedFromStreams.has(key);
    const lookedUp = accounts.includes(c);
    registry.set(key, {
      key,
      platform: c.platform,
      platformUserId: c.platformUserId,
      username: c.platformUsername,
      profileId: c.creatorProfileId,
      role: own ? "own account" : "merged copy's account",
      status: excluded
        ? `EXCLUDED (${decision?.reason ?? "eligibility"})`
        : lookedUp
          ? `counted${decision ? ` (${decision.role}${decision.reason ? `, ${decision.reason}` : ""})` : ""}`
          : "NOT looked up (eligibility not authoritative; only rows filed under the profile count)",
      shAirtime30d: null,
      shContact: null,
    });
  }
  for (const row of contactChannels) {
    const key = s.elig.channelKey(row.platform, row.platformUserId);
    const known = registry.get(key);
    if (known) {
      known.shAirtime30d = row.airtimeMinutes30d;
      known.shContact = String(contactId);
      continue;
    }
    registry.set(key, {
      key,
      platform: row.platform,
      platformUserId: row.platformUserId,
      username: row.username,
      profileId: row.creatorProfileId,
      role: "SH contact channel held by ANOTHER profile",
      status:
        "NOT looked up (not an account of this profile or its merged copies)",
      shAirtime30d: row.airtimeMinutes30d,
      shContact: String(contactId),
    });
  }

  // Every channel's rows over the padded window, the service's and the rest.
  const fileIdentities: { platform: string; platformUserId: string }[] = [];
  const sessionIdentities: { platform: string; platformUserId: string }[] = [];
  for (const info of registry.values()) {
    const ours =
      s.identity.internalPlatformForStreamHatchet(info.platform) ??
      (info.platform as Platform);
    const filePlatform = FILE_PLATFORM[ours];
    if (filePlatform)
      fileIdentities.push({
        platform: filePlatform,
        platformUserId: info.platformUserId,
      });
    for (const p of s.identity.streamHatchetPlatforms(ours)) {
      sessionIdentities.push({
        platform: p,
        platformUserId: info.platformUserId,
      });
    }
  }
  const fileWhere = {
    date: { in: extDays },
    OR: [{ creatorProfileId: profileId }, ...fileIdentities],
  };
  const [file, fileDays, rollups, facts, snapshots, sourceObjects] =
    await Promise.all([
      db.shChannelGameDaily.findMany({
        where: fileWhere,
        select: {
          platform: true,
          platformUserId: true,
          date: true,
          gameName: true,
          shGameId: true,
          airtimeMinutes: true,
          minutesWatched: true,
          creatorProfileId: true,
          updatedAt: true,
        },
      }),
      db.shChannelDaily.findMany({
        where: fileWhere,
        select: {
          platform: true,
          platformUserId: true,
          date: true,
          intervals: true,
          airtimeMinutes: true,
          gameNames: true,
          creatorProfileId: true,
          updatedAt: true,
        },
      }),
      db.channelGameDailyRollup.findMany({
        where: {
          date: { gte: extSince, lt: extUntil },
          OR: [{ creatorProfileId: profileId }, ...sessionIdentities],
        },
        select: {
          platform: true,
          platformUserId: true,
          date: true,
          gameName: true,
          sessionCount: true,
          airtimeMinutes: true,
          minutesWatched: true,
          creatorProfileId: true,
          updatedAt: true,
        },
      }),
      db.streamSessionFact.findMany({
        where: {
          streamBeginsAt: {
            gte: new Date(extSince.getTime() - SESSION_LOOKBACK_DAYS * DAY_MS),
            lt: extUntil,
          },
          OR: [{ creatorProfileId: profileId }, ...sessionIdentities],
        },
        select: {
          id: true,
          platform: true,
          platformUserId: true,
          platformVideoId: true,
          streamBeginsAt: true,
          streamEndsAt: true,
          primaryGameName: true,
          allGameNames: true,
          gameMinutesByDay: true,
          airtimeMinutes: true,
          minutesWatched: true,
          creatorProfileId: true,
        },
      }),
      db.metricSnapshot.findMany({
        where: {
          creatorProfileId: profileId,
          snapshotAt: { gte: extSince, lt: extUntil },
          extendedMetrics: { not: s.prismaPkg.Prisma.DbNull },
        },
        select: { platform: true, snapshotAt: true, extendedMetrics: true },
      }),
      db.streamHatchetSourceObject.findMany({
        where: {
          dataset: "profile_game",
          platform: { in: ["twitch", "kick", "yt"] },
          partitionDate: { in: extDays },
        },
        select: {
          platform: true,
          partitionDate: true,
          status: true,
          createdAt: true,
          lastImportedAt: true,
        },
      }),
    ]);

  // Rows on channels nobody listed (e.g. filed under the profile by id only).
  for (const row of [...file, ...fileDays, ...rollups, ...facts]) {
    const key = s.elig.channelKey(row.platform, row.platformUserId);
    if (registry.has(key)) continue;
    registry.set(key, {
      key,
      platform: row.platform,
      platformUserId: row.platformUserId,
      username: null,
      profileId: row.creatorProfileId,
      role: "no account on the profile; rows filed under it",
      status: eligibility.excludedFromStreams.has(key)
        ? "EXCLUDED"
        : "counted (rows filed under the profile)",
      shAirtime30d: null,
      shContact: null,
    });
  }

  const sources = await s.names.loadGameNameSources(db);
  const index = s.names.indexGamesByName(sources.games, sources.aliases);
  const ctx: Ctx = {
    s,
    profileId,
    file,
    fileDays,
    rollups,
    facts,
    snapshots,
    serviceFileIds,
    serviceSessionIds,
    excluded: eligibility.excludedFromStreams,
    index,
    catalogNameById: new Map(sources.games.map((g) => [g.id, g.name])),
  };

  const targets: Target[] = args.games.map((label) => {
    const gameId = s.names.gameIdForName(index, label, "twitch") ?? null;
    const catalogName = gameId
      ? (ctx.catalogNameById.get(gameId) ?? label).trim()
      : label;
    if (!gameId)
      notes.push(
        `"${label}" is not in the catalog or its aliases; matched by normalised name only.`,
      );
    return {
      label,
      catalogName,
      gameId,
      key: s.names.normalizePopularGameName(catalogName),
    };
  });

  const replica = replicate(ctx, since, until);
  const served = await s.popular.getPopularGames(db, {
    creatorProfileId: profileId,
    limit: 100,
    now: args.now,
  });
  const pieces = factPieces(ctx, facts);

  // ---------------------------------------------------- completeness view
  const importStatus = new Map<string, string>();
  // A platform-day's import record is created once, on its first import
  // (workers/streamhatchet-profile-game.ts upserts it by bucket/key), and
  // lastImportedAt moves on every re-import. So:
  //  - created at or after --qa-at: the day had no file rows when QA read
  //    the page (missing at QA);
  //  - created before, last imported at or after: re-imported since; its
  //    rows were there at QA, possibly with other values (or, if the first
  //    import was still running at --qa-at, partly there). Reported apart,
  //    never treated as missing.
  /** "platform day" of the profile_game days first imported after --qa-at. */
  const createdAfterQa = new Set<string>();
  /** "platform day" of the days re-imported after --qa-at. */
  const reimportedAfterQa = new Set<string>();
  for (const o of sourceObjects) {
    if (!o.platform || !o.partitionDate) continue;
    const k = `${o.platform} ${dayKeyOf(o.partitionDate)}`;
    importStatus.set(k, o.status);
    if (o.createdAt >= args.qaAt) createdAfterQa.add(k);
    else if (o.lastImportedAt && o.lastImportedAt >= args.qaAt)
      reimportedAfterQa.add(k);
  }
  const importedAt = new Map(
    sourceObjects.flatMap((o) =>
      o.platform && o.partitionDate && o.lastImportedAt
        ? [
            [
              `${o.platform} ${dayKeyOf(o.partitionDate)}`,
              o.lastImportedAt.toISOString().slice(0, 16),
            ] as const,
          ]
        : [],
    ),
  );
  /** File rows of a day first imported after --qa-at: absent at QA. */
  const missingAtQa = (r: { platform: string; date: Date }) =>
    createdAfterQa.has(`${r.platform} ${dayKeyOf(r.date)}`);
  /** File rows that were there at QA but written again since. */
  const rewrittenAfterQa = (r: {
    platform: string;
    date: Date;
    updatedAt: Date;
  }) =>
    !missingAtQa(r) &&
    (reimportedAfterQa.has(`${r.platform} ${dayKeyOf(r.date)}`) ||
      r.updatedAt >= args.qaAt);
  const asAtQa: Ctx = {
    ...ctx,
    file: ctx.file.filter((r) => !missingAtQa(r)),
    fileDays: ctx.fileDays.filter((r) => !missingAtQa(r)),
  };
  const fileDayBy = new Map<string, FileDay>();
  for (const d of fileDays)
    fileDayBy.set(
      `${dayKeyOf(d.date)} ${s.elig.channelKey(d.platform, d.platformUserId)}`,
      d,
    );
  const fileGameBy = new Map<
    string,
    { n: number; minutes: number; updatedAfterQa: boolean }
  >();
  for (const r of file) {
    const k = `${dayKeyOf(r.date)} ${s.elig.channelKey(r.platform, r.platformUserId)}`;
    const e = fileGameBy.get(k) ?? { n: 0, minutes: 0, updatedAfterQa: false };
    e.n += 1;
    e.minutes += r.airtimeMinutes;
    e.updatedAfterQa ||= r.updatedAt >= args.qaAt;
    fileGameBy.set(k, e);
  }
  const factLiveBy = new Map<string, Iv[]>();
  for (const p of pieces) {
    const k = `${p.day} ${p.channel}`;
    factLiveBy.set(k, [...(factLiveBy.get(k) ?? []), [p.start, p.end]]);
  }
  const completeness: (string | number)[][] = [];
  const missingFileDays = new Set<string>();
  for (const info of registry.values()) {
    const ours =
      s.identity.internalPlatformForStreamHatchet(info.platform) ??
      info.platform;
    const filePlatform = FILE_PLATFORM[ours as Platform] ?? info.platform;
    let quiet = 0;
    for (const day of extDays) {
      const dk = dayKeyOf(day);
      const k = `${dk} ${info.key}`;
      const fd = fileDayBy.get(k);
      const fg = fileGameBy.get(k);
      const factLive = s.rollups.totalMinutes(
        s.rollups.mergeIntervals(factLiveBy.get(k) ?? []),
      );
      const status =
        importStatus.get(`${filePlatform} ${dk}`) ?? "no import row";
      const importTime = importedAt.get(`${filePlatform} ${dk}`);
      if (!fd && !fg && factLive === 0 && status === "completed") {
        quiet += 1;
        continue;
      }
      const flags: string[] = [];
      if (!fd && factLive >= 5) {
        flags.push("FACTS LIVE, NO FILE DAY");
        missingFileDays.add(k);
      }
      if (status !== "completed") flags.push(`IMPORT ${status.toUpperCase()}`);
      if (createdAfterQa.has(`${filePlatform} ${dk}`)) {
        flags.push("FIRST IMPORTED AFTER QA (missing at QA)");
      } else {
        if (reimportedAfterQa.has(`${filePlatform} ${dk}`))
          flags.push("re-imported after QA (present at QA)");
        if (fd && fd.updatedAt >= args.qaAt)
          flags.push("day row updated after QA");
        if (fg?.updatedAfterQa) flags.push("game rows updated after QA");
      }
      if (!importStatus.has(`${filePlatform} ${dk}`) && (fd || fg))
        flags.push("rows without an import record");
      if (day < since || day >= until) flags.push("outside window");
      completeness.push([
        info.key,
        dk,
        importTime ? `${status} ${importTime}Z` : status,
        fd ? fd.airtimeMinutes : "—",
        fd
          ? ivText(
              s.popular
                .liveIntervalsFromChannelDays([
                  { channelKey: "x", date: fd.date, intervals: fd.intervals },
                ])
                .get(`${dk} x`) ?? [],
            )
          : "—",
        fg ? `${fg.n} rows / ${fg.minutes}` : "—",
        num(factLive, 0),
        flags.join("; ") || "ok",
      ]);
    }
    if (quiet > 0)
      completeness.push([
        info.key,
        `${quiet} other days`,
        "completed",
        "—",
        "—",
        "—",
        "0",
        "nothing live",
      ]);
  }

  // ------------------------------------------------------------- name view
  const nameUse = new Map<
    string,
    {
      raw: string;
      platform: string;
      resolved: string;
      file: number;
      rollup: number;
      fact: number;
    }
  >();
  const inWin = (d: Date) => d >= since && d < until;
  const addName = (
    raw: string,
    platform: string,
    field: "file" | "rollup" | "fact",
    minutes: number,
  ) => {
    if (!raw.trim()) return;
    const ours =
      s.identity.internalPlatformForStreamHatchet(platform) ?? platform;
    const k = `${ours}\u0000${raw}`;
    const id = s.names.gameIdForName(index, raw, platform);
    const e = nameUse.get(k) ?? {
      raw,
      platform: ours,
      resolved: id ? (ctx.catalogNameById.get(id) ?? "?") : "— unresolved",
      file: 0,
      rollup: 0,
      fact: 0,
    };
    e[field] += minutes;
    nameUse.set(k, e);
  };
  for (const r of file)
    if (inWin(r.date))
      addName(r.gameName, r.platform, "file", r.airtimeMinutes);
  for (const r of rollups)
    if (inWin(r.date))
      addName(r.gameName, r.platform, "rollup", r.airtimeMinutes);
  for (const f of facts) {
    if (f.streamBeginsAt < since || f.streamBeginsAt >= until) continue;
    for (const n of new Set([
      ...(f.allGameNames ?? []),
      ...(f.primaryGameName ? [f.primaryGameName] : []),
    ])) {
      addName(n, f.platform, "fact", f.airtimeMinutes);
    }
  }
  // Words that flag a name as a possible spelling of a target. Generic words
  // ("league" would flag League of Legends) are left out.
  const generic = new Set([
    "grand",
    "theft",
    "auto",
    "league",
    "game",
    "games",
    "online",
    "the",
  ]);
  const tokens = targets.flatMap((t) =>
    t.key.split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !generic.has(w)),
  );
  if (targets.some((t) => t.key.startsWith("grand theft auto")))
    tokens.push("gta", "theft");
  const nameRows = [...nameUse.values()]
    .sort(
      (a, b) =>
        b.file + b.rollup - (a.file + a.rollup) || a.raw.localeCompare(b.raw),
    )
    .map((e) => {
      const norm = s.names.normalizePopularGameName(e.raw);
      const target = targets.find(
        (t) =>
          s.names.normalizePopularGameName(e.resolved) === t.key ||
          norm === t.key,
      );
      const nearMiss =
        !target && tokens.some((tok) => norm.split(/[^a-z0-9]+/).includes(tok));
      return [
        e.platform,
        e.raw,
        e.resolved,
        target ? `TARGET: ${target.catalogName}` : nearMiss ? "NEAR MISS?" : "",
        e.file,
        e.rollup,
        e.fact,
      ];
    });

  // -------------------------------------------------------------- per game
  const statusOf = (key: string) => registry.get(key)?.status ?? "unknown";
  const games: GameReport[] = targets.map((target) => {
    const isTarget = (name: string, platform: string) =>
      gameKey(ctx, name, platform) === target.key;
    const contribs = replica.contributions.filter(
      (c) => ctx.s.names.normalizePopularGameName(c.gameName) === target.key,
    );

    // Every tier's minutes per day x channel, counted or not.
    const cell = new Map<string, DayChannelRow>();
    const rowFor = (day: string, channel: string): DayChannelRow => {
      const k = `${day} ${channel}`;
      let r = cell.get(k);
      if (!r) {
        const live = replica.live.get(k) ?? [];
        r = {
          day,
          channel,
          status: statusOf(channel),
          tierUsed: "—",
          rawNames: "",
          fileMin: null,
          fileMissingAtQa: 0,
          fileRewrittenAfterQa: 0,
          rollupMin: null,
          factMin: null,
          factBasis: "",
          factSegments: null,
          dayAirtime: fileDayBy.get(k)?.airtimeMinutes ?? null,
          live: s.rollups.mergeIntervals(live),
          liveSource: replica.liveSource.get(k) ?? "none",
          share: null,
          before: 0,
          after: 0,
          removed: 0,
        };
        cell.set(k, r);
      }
      return r;
    };
    const rawNames = new Map<string, Set<string>>();
    const addRaw = (k: string, name: string) => {
      const set = rawNames.get(k) ?? new Set<string>();
      set.add(name);
      rawNames.set(k, set);
    };
    for (const r of file) {
      if (!isTarget(r.gameName, r.platform)) continue;
      const ch = s.elig.channelKey(r.platform, r.platformUserId);
      const row = rowFor(dayKeyOf(r.date), ch);
      row.fileMin = (row.fileMin ?? 0) + r.airtimeMinutes;
      if (missingAtQa(r)) row.fileMissingAtQa += r.airtimeMinutes;
      else if (rewrittenAfterQa(r))
        row.fileRewrittenAfterQa += r.airtimeMinutes;
      addRaw(`${row.day} ${ch}`, `file:"${r.gameName}"`);
    }
    for (const r of rollups) {
      if (!isTarget(r.gameName, r.platform)) continue;
      const ch = s.elig.channelKey(r.platform, r.platformUserId);
      const row = rowFor(dayKeyOf(r.date), ch);
      row.rollupMin = (row.rollupMin ?? 0) + r.airtimeMinutes;
      addRaw(`${row.day} ${ch}`, `rollup:"${r.gameName}"`);
    }
    const piecesBy = new Map<string, FactPiece[]>();
    for (const p of pieces) {
      const minutes = p.games.get(target.key) ?? 0;
      if (minutes <= 0) continue;
      const k = `${p.day} ${p.channel}`;
      piecesBy.set(k, [...(piecesBy.get(k) ?? []), p]);
    }
    for (const [k, list] of piecesBy) {
      const [day, channel] = [k.slice(0, 10), k.slice(11)];
      const row = rowFor(day, channel);
      row.factMin = list.reduce(
        (sum, p) => sum + (p.games.get(target.key) ?? 0),
        0,
      );
      row.factBasis = [...new Set(list.map((p) => p.basis))].join("+");
      // Exact timing: every stretch with the game has it the whole time.
      const exact = list.every(
        (p) => (p.games.get(target.key) ?? 0) >= p.end - p.start - 1,
      );
      row.factSegments = exact
        ? s.rollups.mergeIntervals(list.map((p) => [p.start, p.end] as Iv))
        : null;
    }
    for (const c of contribs) {
      if (c.meta.channel === null || c.meta.day === null) continue;
      const row = rowFor(c.meta.day, c.meta.channel);
      row.tierUsed = c.meta.tier;
      row.before += c.meta.before;
      row.after += c.meta.after;
      addRaw(`${row.day} ${c.meta.channel}`, `used:"${c.meta.rawName}"`);
    }
    for (const row of cell.values()) {
      row.removed = row.before - row.after;
      row.rawNames = [
        ...(rawNames.get(`${row.day} ${row.channel}`) ?? []),
      ].join(", ");
      const liveMinutes = s.rollups.totalMinutes(row.live);
      row.share =
        liveMinutes > 0 && row.before > 0
          ? Math.min(1, row.before / liveMinutes)
          : null;
    }
    const rows = [...cell.values()].sort(
      (a, b) =>
        a.day.localeCompare(b.day) || a.channel.localeCompare(b.channel),
    );

    // Per day: overlap removal, exact union, bounds (daily tiers only).
    const groups: DayGroup[] = [];
    const daily = contribs.filter((c) => c.dayKey && c.channelKey);
    const days = [...new Set(daily.map((c) => c.dayKey!))].sort();
    for (const day of days) {
      const byChannel = new Map<string, { before: number; after: number }>();
      for (const c of daily.filter((x) => x.dayKey === day)) {
        const e = byChannel.get(c.channelKey!) ?? { before: 0, after: 0 };
        e.before += c.meta.before;
        e.after += c.meta.after;
        byChannel.set(c.channelKey!, e);
      }
      const chans = [...byChannel.keys()].sort();
      const g = chans.map((ch) => byChannel.get(ch)!.before);
      const L = chans.map((ch) =>
        s.rollups.mergeIntervals(replica.live.get(`${day} ${ch}`) ?? []),
      );
      const sum = g.reduce((a, b) => a + b, 0);
      const estimate = chans.reduce((a, ch) => a + byChannel.get(ch)!.after, 0);
      let pairOverlap = 0;
      let liveOverlap = 0;
      for (let i = 0; i < chans.length; i++) {
        for (let j = i + 1; j < chans.length; j++) {
          const shared =
            L[i]!.length && L[j]!.length
              ? sharedMinutes(L[i]!, L[j]!)
              : Infinity;
          liveOverlap += Number.isFinite(shared) ? shared : 0;
          pairOverlap += Math.min(g[i]!, g[j]!, shared);
        }
      }
      const maxG = Math.max(0, ...g);
      const lowerBound = Math.max(maxG, sum - pairOverlap);
      const allLive = L.every((l) => l.length > 0);
      const unionLive = allLive
        ? s.rollups.totalMinutes(s.rollups.mergeIntervals(L.flat()))
        : Infinity;
      const upperBound = Math.max(lowerBound, Math.min(sum, unionLive));
      const segs = chans.map(
        (ch) => cell.get(`${day} ${ch}`)?.factSegments ?? null,
      );
      const exactUnion =
        chans.length >= 2 && segs.every((x) => x !== null)
          ? s.rollups.totalMinutes(
              s.rollups.mergeIntervals(segs.flatMap((x) => x!)),
            )
          : chans.length === 1
            ? sum
            : null;
      // The union is in session-fact minutes, the estimate in the used
      // tier's (file) minutes: only comparable where the two agree.
      const timingMatchesFile =
        exactUnion !== null &&
        chans.every((ch, i) => {
          const fact = cell.get(`${day} ${ch}`)?.factMin;
          return (
            fact !== null && fact !== undefined && Math.abs(fact - g[i]!) <= 1
          );
        });
      groups.push({
        day,
        channels: chans,
        sum,
        estimate,
        removed: sum - estimate,
        liveOverlap,
        exactUnion,
        timingMatchesFile,
        lowerBound,
        upperBound,
      });
    }

    // Totals.
    const inWindowDay = (day: string) =>
      day >= dayKeyOf(since) && day < dayKeyOf(until);
    const usedBy = (platform: string) =>
      contribs
        .filter((c) => c.platform === platform)
        .reduce((a, c) => a + c.meta.before, 0);
    // A channel-day counts when the service used it, or its channel is
    // looked up (a not-looked-up channel's rows still count when they are
    // filed under the profile itself).
    const isCounted = (r: DayChannelRow) =>
      r.before > 0 || r.status.startsWith("counted");
    const sumRows = (
      pick: (r: DayChannelRow) => number | null,
      platform?: string,
      counted = true,
    ) =>
      rows
        .filter(
          (r) =>
            inWindowDay(r.day) &&
            (!platform || r.channel.startsWith(`${platform}:`)),
        )
        .filter((r) => !counted || isCounted(r))
        .reduce((a, r) => a + (pick(r) ?? 0), 0);
    const sessionOrSnapshotMinutes = contribs
      .filter((c) => c.meta.tier === "session" || c.meta.tier === "snapshot")
      .reduce((a, c) => a + c.meta.after, 0);
    const estimate = contribs.reduce((a, c) => a + c.meta.after, 0);
    const rawSum = contribs.reduce((a, c) => a + c.meta.before, 0);
    const servedGame = served.find(
      (g) => s.names.normalizePopularGameName(g.gameName) === target.key,
    );
    const multi = groups.filter((g) => g.channels.length >= 2);
    const multiExact = multi.filter((g) => g.exactUnion !== null);
    const multiComparable = multi.filter((g) => g.timingMatchesFile);
    const singles = groups
      .filter((g) => g.channels.length < 2)
      .reduce((a, g) => a + g.sum, 0);
    const totals: Record<string, number | null> = {
      "used tier, Twitch only (raw)": usedBy("twitch"),
      "used tier, YouTube only (raw)": usedBy("youtube"),
      "used tier, Kick only (raw)": usedBy("kick"),
      "Combined plain sum (raw)": rawSum,
      "overlap removed by estimator": rawSum - estimate,
      "Combined, our estimate (unrounded)": estimate,
      "Combined, our estimate (rounded)": Math.round(estimate),
      "served by getPopularGames": servedGame
        ? servedGame.airtimeMinutes
        : null,
      "multi-channel same-game days": multi.length,
      "  of which with exact same-game timing (session facts)":
        multiExact.length,
      "  of which fact minutes = file minutes ±1 on every channel":
        multiComparable.length,
      "Combined, lower bound of exact union":
        singles +
        multi.reduce((a, g) => a + g.lowerBound, 0) +
        sessionOrSnapshotMinutes,
      "Combined, upper bound of exact union":
        singles +
        multi.reduce((a, g) => a + g.upperBound, 0) +
        sessionOrSnapshotMinutes,
      "Combined, exact union (fact timing on multi days + file minutes elsewhere; mixed sources; only if every multi day has timing)":
        multi.length === multiExact.length
          ? singles +
            multi.reduce((a, g) => a + g.exactUnion!, 0) +
            sessionOrSnapshotMinutes
          : null,
      "SH file, counted channels, Twitch": sumRows((r) => r.fileMin, "twitch"),
      "SH file, counted channels, YouTube": sumRows(
        (r) => r.fileMin,
        "youtube",
      ),
      "SH file, all channels incl. not counted": sumRows(
        (r) => r.fileMin,
        undefined,
        false,
      ),
      "session facts, counted channels, Twitch": sumRows(
        (r) => r.factMin,
        "twitch",
      ),
      "session facts, counted channels, YouTube": sumRows(
        (r) => r.factMin,
        "youtube",
      ),
      "rollups, counted channels, Twitch": sumRows(
        (r) => r.rollupMin,
        "twitch",
      ),
      "rollups, counted channels, YouTube": sumRows(
        (r) => r.rollupMin,
        "youtube",
      ),
    };

    // Shifted windows (boundary days), same eligibility and rows.
    const altWindows: GameReport["altWindows"] = [];
    const alt = (label: string, a: Date, b: Date) => {
      if (a < extSince || b > extUntil) return;
      const r = replicate(ctx, a, b);
      const minutes = r.contributions
        .filter(
          (c) => s.names.normalizePopularGameName(c.gameName) === target.key,
        )
        .reduce((x, c) => x + c.meta.after, 0);
      altWindows.push({
        label,
        since: dayKeyOf(a),
        until: dayKeyOf(b),
        minutes,
      });
    };
    alt("window as served", since, until);
    alt(
      "1 day earlier",
      new Date(since.getTime() - DAY_MS),
      new Date(until.getTime() - DAY_MS),
    );
    alt(
      "1 day later",
      new Date(since.getTime() + DAY_MS),
      new Date(until.getTime() + DAY_MS),
    );
    alt(
      "31 days incl. the day before",
      new Date(since.getTime() - DAY_MS),
      until,
    );
    alt(
      "31 days incl. the request day",
      since,
      new Date(until.getTime() + DAY_MS),
    );

    // Causes, as minutes SH would have over us if that were the whole cause.
    const notCountedBy = (re: RegExp) =>
      rows
        .filter((r) => inWindowDay(r.day) && re.test(r.status) && !isCounted(r))
        .reduce((a, r) => a + (r.fileMin ?? r.factMin ?? 0), 0);
    const fileTier = (ch: string) =>
      replica.tierByPlatform.get(ch.split(":")[0]!) === "file";
    const missingDays = rows
      .filter(
        (r) =>
          inWindowDay(r.day) &&
          fileTier(r.channel) &&
          missingFileDays.has(`${r.day} ${r.channel}`) &&
          !r.fileMin,
      )
      .reduce((a, r) => a + (r.factMin ?? 0), 0);
    const factsVsFile = rows
      .filter(
        (r) =>
          inWindowDay(r.day) &&
          fileTier(r.channel) &&
          r.status.startsWith("counted"),
      )
      .reduce((a, r) => a + ((r.factMin ?? 0) - (r.fileMin ?? 0)), 0);
    const exactVsEstimate = multiComparable.reduce(
      (a, g) => a + (g.exactUnion! - g.estimate),
      0,
    );
    const base = altWindows[0]?.minutes ?? estimate;
    // The page as it could have read at --qa-at: without the file days
    // first imported since. Days only re-imported since stay in (their rows
    // were there at QA) and are reported apart below.
    const atQaContribs = replicate(asAtQa, since, until).contributions.filter(
      (c) => s.names.normalizePopularGameName(c.gameName) === target.key,
    );
    const atQa = atQaContribs.reduce((a, c) => a + c.meta.after, 0);
    const atQaRawSum = atQaContribs.reduce((a, c) => a + c.meta.before, 0);
    const rewritten = rows
      .filter((r) => inWindowDay(r.day) && isCounted(r))
      .reduce((a, r) => a + r.fileRewrittenAfterQa, 0);
    totals[
      "file minutes rewritten after --qa-at (present at QA; values may differ)"
    ] = rewritten;
    totals["Combined, replay as at --qa-at (unrounded)"] = atQa;
    // Each cause in the frame(s) it applies to. Those computed on today's
    // rows apply to both frames; the late-import cause is a change between
    // the frames, so it explains only the gap at QA.
    const both = (cause: string, minutes: number): Candidate => ({
      cause,
      qa: minutes,
      now: minutes,
    });
    const candidates: Candidate[] = [
      {
        cause: "file days first imported after --qa-at (now − as-at-QA replay)",
        qa: estimate - atQa,
        now: null,
      },
      {
        cause:
          "overlap estimator removal (plain sum − estimate, in each frame's rows)",
        qa: atQaRawSum - atQa,
        now: rawSum - estimate,
      },
      both("excluded channels (eligibility)", notCountedBy(/^EXCLUDED/)),
      both(
        "channels not looked up (contact elsewhere / not authoritative)",
        notCountedBy(/^NOT looked up/),
      ),
      both(
        "channel-days live in facts with no SH file day (today's rows)",
        missingDays,
      ),
      both(
        "session facts − SH file, counted channel-days (signed)",
        factsVsFile,
      ),
      both(
        `exact same-game union (session-fact timing) − estimate (file minutes), signed; mixes sources, only on the ${multiComparable.length} of ${multi.length} multi-channel days where fact = file minutes ±1`,
        exactVsEstimate,
      ),
      ...altWindows
        .slice(1)
        .map((w) =>
          both(`window ${w.label} (${w.since}..${w.until})`, w.minutes - base),
        ),
    ];

    const shCombined = refFor(args.sh, target);
    const qaOurs = refFor(args.qaOurs, target);
    const servedNow = servedGame ? servedGame.airtimeMinutes : null;
    const asAtQaRounded = Math.round(atQa);
    const warnings: string[] = [];
    if (qaOurs !== null && servedNow !== qaOurs) {
      warnings.push(
        `SERVED NOW (${servedNow ?? "absent"}) ≠ QA READING (${qaOurs}): our figure changed since QA.`,
      );
    }
    if (qaOurs !== null && asAtQaRounded !== qaOurs) {
      warnings.push(
        `AS-AT-QA REPLAY (${asAtQaRounded}) ≠ QA READING (${qaOurs}), off by ${signed(asAtQaRounded - qaOurs, 0)}: the replay does not reproduce what QA saw (check --qa-at, re-imports, eligibility or catalog changes since).`,
      );
    }
    if (servedNow !== null && servedNow !== asAtQaRounded) {
      warnings.push(
        `SERVED NOW (${servedNow}) ≠ AS-AT-QA REPLAY (${asAtQaRounded}): days first imported after --qa-at move this game by ${signed(servedNow - asAtQaRounded, 0)}.`,
      );
    }
    const gapAtQa = shCombined === null ? null : shCombined - asAtQaRounded;
    const gapNow =
      shCombined === null || servedNow === null ? null : shCombined - servedNow;
    const tolerance =
      shCombined === null ? null : Math.max(2, shCombined * 0.0005);
    const explain = (
      frame: "qa" | "now",
      gap: number | null,
      label: string,
    ): string => {
      if (gap === null || tolerance === null)
        return `${label}: no SH reference (--sh) or no served figure`;
      const scored = candidates
        .filter((c) => c[frame] !== null)
        .map((c) => ({
          cause: c.cause,
          minutes: c[frame]!,
          residual: gap - c[frame]!,
        }));
      const fits = scored.filter(
        (c) => Math.abs(c.residual) <= tolerance && Math.abs(c.minutes) >= 1,
      );
      const nearest = [...scored].sort(
        (a, b) => Math.abs(a.residual) - Math.abs(b.residual),
      )[0];
      const show = (c: { cause: string; minutes: number; residual: number }) =>
        `${c.cause} ${signed(c.minutes)} min (residual ${signed(c.residual)})`;
      return (
        `${label} = ${signed(gap, 0)} min. gap explained by: ` +
        (fits.length > 0
          ? fits.map(show).join("; ")
          : `no single measured cause within ±${num(tolerance)} min; nearest: ${nearest ? show(nearest) : "none"}`) +
        ". Causes overlap; do not add them."
      );
    };
    return {
      target,
      rows,
      groups,
      sessionOrSnapshotMinutes,
      totals,
      altWindows,
      candidates,
      shCombined,
      shTwitch: refFor(args.shTwitch, target),
      shYoutube: refFor(args.shYoutube, target),
      qaOurs,
      servedNow,
      asAtQa: asAtQaRounded,
      gapAtQa,
      gapNow,
      tolerance,
      warnings,
      explainedAtQa: explain(
        "qa",
        gapAtQa,
        `gap at QA, SH ${shCombined ?? "?"} − as-at-QA replay ${asAtQaRounded}`,
      ),
      explainedNow: explain(
        "now",
        gapNow,
        `gap now, SH ${shCombined ?? "?"} − served now ${servedNow ?? "?"}`,
      ),
    };

    function refFor(refs: Map<string, number>, t: Target): number | null {
      for (const [name, minutes] of refs) {
        const n = s.names.normalizePopularGameName(name);
        if (n === t.key || n === s.names.normalizePopularGameName(t.label))
          return minutes;
      }
      return null;
    }
  });

  // Replica vs service, every game: proves the replay matches the page.
  const mismatches = served
    .map((g) => {
      const key = s.names.normalizePopularGameName(g.gameName);
      const mine = replica.ranked.find(
        (r) => s.names.normalizePopularGameName(r.gameName) === key,
      );
      return {
        game: g.gameName,
        served: g.airtimeMinutes,
        replica: mine?.airtimeMinutes ?? null,
      };
    })
    .filter((m) => m.served !== m.replica);

  // What --sh-stretches reads after the transaction: the counted channels
  // (looked up and kept, or used by the replay) and, for each SH platform
  // they are on, EVERY day of the read range (window ± pad), whether or not
  // our rows show them live: a day SH has and we lack must show up. No
  // listing: one GET per platform-day file, at most (days × platforms).
  const countedKeys = new Set<string>([
    ...[...registry.values()]
      .filter((c) => c.status.startsWith("counted"))
      .map((c) => c.key),
    ...replica.contributions.flatMap((c) =>
      c.meta.channel ? [c.meta.channel] : [],
    ),
  ]);
  const planChannels: StretchPlan["channels"] = [];
  const planDays = new Set<string>();
  const filedChannelDays: string[] = [];
  for (const key of countedKeys) {
    const info = registry.get(key);
    if (!info) continue;
    const ours = (s.identity.internalPlatformForStreamHatchet(info.platform) ??
      info.platform) as Platform;
    const shPlatform = FILE_PLATFORM[ours];
    if (!shPlatform) continue;
    planChannels.push({ key, shPlatform, userId: info.platformUserId });
    for (const day of extDays) {
      const k = `${dayKeyOf(day)} ${key}`;
      planDays.add(`${shPlatform} ${dayKeyOf(day)}`);
      if (fileDayBy.has(k) || fileGameBy.has(k)) filedChannelDays.push(k);
    }
  }
  const stretchPlan: StretchPlan = {
    channels: planChannels,
    filedChannelDays,
    readFirst: dayKeyOf(extSince),
    readUntil: dayKeyOf(extUntil),
    files: [...planDays]
      .sort()
      .map((pd) => ({
        shPlatform: pd.slice(0, pd.indexOf(" ")),
        day: pd.slice(pd.indexOf(" ") + 1),
      })),
    // In memory only (catalog and aliases already read): safe after the
    // transaction has closed.
    gameKeyOf: (name, platform) => gameKey(ctx, name, platform),
  };

  return {
    stretchPlan,
    profile: {
      id: profileId,
      displayName: profile.displayName,
      slug: profile.slug,
    },
    contactId: contactId === null ? null : String(contactId),
    liveMetricsDate: liveMetricsDate ? dayKeyOf(liveMetricsDate) : null,
    window: {
      since: dayKeyOf(since),
      untilExclusive: dayKeyOf(until),
      now: args.now.toISOString(),
      padDays: args.padDays,
    },
    qaAt: args.qaAt.toISOString(),
    eligibility: {
      authoritative: eligibility.authoritative,
      decisions: eligibility.decisions,
    },
    tiers: Object.fromEntries(replica.tierByPlatform),
    channels: [...registry.values()],
    completeness,
    nameRows,
    games,
    served: served.map((g) => ({
      gameName: g.gameName,
      airtimeMinutes: g.airtimeMinutes,
      platforms: g.platforms,
    })),
    replicaMismatches: mismatches,
    counts: {
      fileRows: file.length,
      fileDays: fileDays.length,
      rollups: rollups.length,
      facts: facts.length,
      snapshots: snapshots.length,
    },
    notes,
  };
}

// ------------------------------------------- SH stretches (--sh-stretches)
//
// Hypothesis under test (T-3): SH Combined game airtime = per game per UTC
// day, the union of that game's minute stretches across all of the
// creator's channels (and, per channel, across simultaneous videos).
// SH's per-game file lists one row per (channel, video, game) stretch,
// clipped at UTC midnight (packages/core/src/rollups/game-minutes.ts):
//   s3://streamhatchet-aggregations/daily_sessions_games/sessions_games/
//     {twitch,kick,yt}/day/year=YYYY/month=MM/day=DD/YYYY-MM-DD.csv
// Read as workers/streamhatchet-game-minutes.ts and
// scripts/qa/rl-esports-dec13.ts do (profile streamhatchet-readonly,
// GetObject only), but streamed in memory: no file is written. Rows the
// worker skips silently (bad times) are counted and reported here.

const SH_BUCKET = "streamhatchet-aggregations";
const STRETCH_PREFIX = "daily_sessions_games/sessions_games";
const SH_AWS_PROFILE = "streamhatchet-readonly";
const SH_AWS_REGION = "us-east-1";
/** Connection setup, and socket inactivity while streaming a file. */
const S3_CONNECTION_TIMEOUT_MS = 10_000;
const S3_REQUEST_TIMEOUT_MS = 60_000;
/**
 * The longest CSV record accepted. A real record is under 1 KB; an
 * unbalanced quote would otherwise buffer the rest of the file.
 */
const MAX_CSV_RECORD_CHARS = 1 << 20;

type StretchPlan = {
  /** Counted channels: our channel key, SH's platform code and user id. */
  channels: { key: string; shPlatform: string; userId: string }[];
  /** `${day} ${channel key}` where our profile_game tables have rows. */
  filedChannelDays: string[];
  /** The read range, [readFirst, readUntil) as YYYY-MM-DD. */
  readFirst: string;
  readUntil: string;
  /** The platform-day files to read: every read-range day per platform. */
  files: { shPlatform: string; day: string }[];
  /** Normalised catalog name of an SH game name (as the replay resolves). */
  gameKeyOf: (name: string, platform: string) => string;
};

type Stretch = {
  channel: string;
  videoId: string | null;
  gameKey: string;
  /** Minutes from the file day's 00:00Z, clipped to the day. */
  start: number;
  end: number;
};

type StretchFile = {
  shPlatform: string;
  day: string;
  key: string;
  status: "ok" | "missing" | "error";
  error: string | null;
  rows: number;
  /** Rows of the counted channels. */
  matched: number;
  /** Rows of the counted channels not used, by reason. Never silent. */
  invalid: Record<string, number>;
  /** Stretch minutes outside the file's own UTC day (clipped off). */
  outsideDayMinutes: number;
  stretches: Stretch[];
};

/** One CSV record; game names can hold commas (as the worker parses). */
function parseCsvRecord(line: string): string[] {
  const out: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      out.push(field);
      field = "";
    } else field += ch;
  }
  out.push(field);
  return out;
}

/** CSV records from a byte stream; a quoted newline continues the record. */
async function* csvRecords(
  body: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8");
  let rest = "";
  let pending = "";
  const finish = function* (line: string): Generator<string> {
    const record = pending + line;
    if ((record.match(/"/g)?.length ?? 0) % 2 === 1) {
      pending = `${record}\n`;
      if (pending.length > MAX_CSV_RECORD_CHARS) {
        throw new Error(
          `CSV record longer than ${MAX_CSV_RECORD_CHARS} characters (unbalanced quote?)`,
        );
      }
      return;
    }
    pending = "";
    yield record;
  };
  for await (const chunk of body) {
    rest +=
      typeof chunk === "string"
        ? chunk
        : decoder.decode(chunk, { stream: true });
    const parts = rest.split("\n");
    rest = parts.pop() ?? "";
    for (const part of parts)
      yield* finish(part.endsWith("\r") ? part.slice(0, -1) : part);
    if (rest.length > MAX_CSV_RECORD_CHARS) {
      throw new Error(
        `CSV line longer than ${MAX_CSV_RECORD_CHARS} characters (no newline)`,
      );
    }
  }
  rest += decoder.decode();
  if (rest) yield* finish(rest.endsWith("\r") ? rest.slice(0, -1) : rest);
  if (pending) throw new Error("CSV ends inside a quoted field");
}

function stretchKey(shPlatform: string, day: string): string {
  const [y, m, d] = day.split("-");
  return `${STRETCH_PREFIX}/${shPlatform}/day/year=${y}/month=${m}/day=${d}/${day}.csv`;
}

/** One platform-day file: the counted channels' stretches, clipped to the day. */
async function readStretchFile(
  s3: {
    getObject: (input: {
      Bucket: string;
      Key: string;
    }) => Promise<{ Body?: unknown }>;
  },
  plan: StretchPlan,
  shPlatform: string,
  day: string,
  describe: (error: unknown) => string,
): Promise<StretchFile> {
  const key = stretchKey(shPlatform, day);
  const out: StretchFile = {
    shPlatform,
    day,
    key,
    status: "ok",
    error: null,
    rows: 0,
    matched: 0,
    invalid: {},
    outsideDayMinutes: 0,
    stretches: [],
  };
  const invalid = (reason: string) => {
    out.invalid[reason] = (out.invalid[reason] ?? 0) + 1;
  };
  const channelOf = new Map(
    plan.channels
      .filter((c) => c.shPlatform === shPlatform)
      .map((c) => [c.userId, c.key] as const),
  );
  const ids = [...channelOf.keys()];
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const dayEnd = dayStart + DAY_MS;
  try {
    const { Body } = await s3.getObject({ Bucket: SH_BUCKET, Key: key });
    if (!Body || typeof Body !== "object" || !(Symbol.asyncIterator in Body)) {
      throw new Error("S3 object has no readable body");
    }
    let col: {
      user: number;
      begins: number;
      ends: number;
      game: number;
      video: number;
      count: number;
    } | null = null;
    for await (const record of csvRecords(Body as AsyncIterable<Uint8Array>)) {
      if (!record) continue;
      if (!col) {
        const header = parseCsvRecord(record.replace(/^﻿/, ""));
        const at = (name: string) => {
          const i = header.indexOf(name);
          if (i < 0) throw new Error(`per-game file has no ${name} column`);
          return i;
        };
        col = {
          user: at("user_id"),
          begins: at("stream_begins"),
          ends: at("stream_ends"),
          game: at("game"),
          video: at("video_id"),
          count: header.length,
        };
        continue;
      }
      out.rows += 1;
      // Cheap pre-filter: most of the file is other channels.
      if (!ids.some((id) => record.includes(id))) continue;
      const fields = parseCsvRecord(record);
      if (fields.length !== col.count) {
        invalid("malformed row naming a counted channel id (field count)");
        continue;
      }
      const channel = channelOf.get(fields[col.user] ?? "");
      if (!channel) continue;
      out.matched += 1;
      const beginsRaw = fields[col.begins] ?? "";
      const endsRaw = fields[col.ends] ?? "";
      const begins = Number(beginsRaw) * 1000;
      const ends = Number(endsRaw) * 1000;
      if (
        !beginsRaw.trim() ||
        !endsRaw.trim() ||
        !Number.isFinite(begins) ||
        !Number.isFinite(ends)
      ) {
        invalid("missing or non-numeric stream_begins/stream_ends");
        continue;
      }
      if (ends < begins) {
        invalid("stream_ends before stream_begins");
        continue;
      }
      if (ends === begins) {
        invalid("zero-length stretch (adds no minutes)");
        continue;
      }
      const from = Math.max(begins, dayStart);
      const to = Math.min(ends, dayEnd);
      out.outsideDayMinutes +=
        (ends - begins - Math.max(0, to - from)) / 60_000;
      if (to <= from) {
        invalid("stretch entirely outside the file's day");
        continue;
      }
      out.stretches.push({
        channel,
        videoId: fields[col.video] || null,
        gameKey: plan.gameKeyOf(fields[col.game] ?? "", shPlatform),
        start: (from - dayStart) / 60_000,
        end: (to - dayStart) / 60_000,
      });
    }
    if (!col) throw new Error("empty per-game file (no header)");
  } catch (error) {
    const missing = /NoSuchKey|NotFound|\(404\)/.test(
      `${(error as { name?: unknown })?.name ?? ""} ${error instanceof Error ? error.message : ""}`,
    );
    out.status = missing ? "missing" : "error";
    out.error = describe(error);
    out.stretches = [];
  }
  return out;
}

type StretchDayRow = {
  day: string;
  inWindow: boolean;
  /** Every counted channel's platform-day file for this day was read. */
  complete: boolean;
  perChannel: {
    channel: string;
    stretchUnion: number;
    videos: number;
    fileMinutes: number | null;
  }[];
  /** Union across all counted channels, continuous minutes. */
  union: number;
  /** Whole UTC minutes any stretch touches (an upper reading). */
  unionMinuteBuckets: number;
  /** Our contributions after overlap removal, that day. */
  ourEstimate: number;
};

type StretchGame = {
  catalogName: string;
  days: StretchDayRow[];
  totals: Record<string, number | null>;
  /** Null union: the read range does not cover that window. */
  windows: { label: string; union: number | null; coverage: string }[];
  disagreements: {
    day: string;
    channel: string;
    stretchUnion: number;
    fileMinutes: number | null;
  }[];
  finalLine: string;
};

/** What makes every game's union unreliable, from the files themselves. */
type StretchQuality = {
  /** Planned in-window platform-day files that were not read in full. */
  badInWindowFiles: string[];
  /** Planned pad-day files (outside the window) that were not read in full. */
  badPadFiles: string[];
  /** Counted-channel rows not used, in-window files. */
  invalidInWindow: number;
  /** The same, pad-day files. */
  invalidPad: number;
};

type StretchReport = {
  files: Omit<StretchFile, "stretches">[];
  quality: StretchQuality | null;
  /** Channel-days with SH stretches (any game) and no profile_game row of ours. */
  shOnlyChannelDays: {
    day: string;
    channel: string;
    minutes: number;
    inWindow: boolean;
  }[];
  games: StretchGame[];
  fatal: string | null;
};

function mergeIv(ivs: Iv[]): Iv[] {
  const sorted = ivs.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Iv[] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
const totalIv = (ivs: Iv[]) => ivs.reduce((n, [a, b]) => n + (b - a), 0);
const invalidCount = (f: { invalid: Record<string, number> }) =>
  Object.values(f.invalid).reduce((n, v) => n + v, 0);

function stretchQuality(r: Result, files: StretchFile[]): StretchQuality {
  const byKey = new Map(
    files.map((f) => [`${f.shPlatform} ${f.day}`, f] as const),
  );
  const inWindow = (day: string) =>
    day >= r.window.since && day < r.window.untilExclusive;
  const bad = (pick: (day: string) => boolean) =>
    r.stretchPlan.files
      .filter(
        (f) =>
          pick(f.day) && byKey.get(`${f.shPlatform} ${f.day}`)?.status !== "ok",
      )
      .map(
        (f) =>
          `${f.shPlatform} ${f.day} (${byKey.get(`${f.shPlatform} ${f.day}`)?.status ?? "not read"})`,
      );
  const invalid = (pick: (day: string) => boolean) =>
    files.filter((f) => pick(f.day)).reduce((n, f) => n + invalidCount(f), 0);
  return {
    badInWindowFiles: bad(inWindow),
    badPadFiles: bad((d) => !inWindow(d)),
    invalidInWindow: invalid(inWindow),
    invalidPad: invalid((d) => !inWindow(d)),
  };
}

function shOnlyChannelDays(
  r: Result,
  files: StretchFile[],
): StretchReport["shOnlyChannelDays"] {
  const filed = new Set(r.stretchPlan.filedChannelDays);
  const byChannelDay = new Map<string, Iv[]>();
  for (const f of files) {
    for (const st of f.stretches) {
      const k = `${f.day} ${st.channel}`;
      byChannelDay.set(k, [...(byChannelDay.get(k) ?? []), [st.start, st.end]]);
    }
  }
  return [...byChannelDay]
    .filter(([k]) => !filed.has(k))
    .map(([k, ivs]) => {
      const day = k.slice(0, 10);
      return {
        day,
        channel: k.slice(11),
        minutes: totalIv(mergeIv(ivs)),
        inWindow: day >= r.window.since && day < r.window.untilExclusive,
      };
    })
    .filter((x) => x.minutes > 0)
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) || a.channel.localeCompare(b.channel),
    );
}

function analyseStretches(
  r: Result,
  files: StretchFile[],
  quality: StretchQuality,
): StretchGame[] {
  const plan = r.stretchPlan;
  const okFiles = new Set(
    files
      .filter((f) => f.status === "ok")
      .map((f) => `${f.shPlatform} ${f.day}`),
  );
  const stretches = files.flatMap((f) =>
    f.stretches.map((st) => ({ ...st, day: f.day })),
  );
  const buckets = (ivs: Iv[]) => {
    const set = new Set<number>();
    for (const [a, b] of ivs)
      for (let m = Math.floor(a); m < Math.ceil(b); m++) set.add(m);
    return set.size;
  };
  const platforms = [...new Set(plan.channels.map((c) => c.shPlatform))];
  /** Every counted platform's file for the day was read in full. */
  const dayComplete = (day: string) =>
    platforms.every((p) => okFiles.has(`${p} ${day}`));

  return r.games.map((g): StretchGame => {
    const mine = stretches.filter((st) => st.gameKey === g.target.key);
    // The read range only (window ± pad); earlier fact-only days have no file.
    const days = [
      ...new Set([...g.rows.map((x) => x.day), ...mine.map((st) => st.day)]),
    ]
      .filter((day) => day >= plan.readFirst && day < plan.readUntil)
      .sort();
    const rows: StretchDayRow[] = days.map((day) => {
      const today = mine.filter((st) => st.day === day);
      const channels = [
        ...new Set([
          ...today.map((st) => st.channel),
          ...g.rows
            .filter((x) => x.day === day && x.fileMin !== null)
            .map((x) => x.channel),
        ]),
      ].sort();
      const perChannel = channels.map((channel) => {
        const own = today.filter((st) => st.channel === channel);
        return {
          channel,
          stretchUnion: totalIv(
            mergeIv(own.map((st) => [st.start, st.end] as Iv)),
          ),
          videos: new Set(own.map((st) => st.videoId ?? "")).size,
          fileMinutes:
            g.rows.find((x) => x.day === day && x.channel === channel)
              ?.fileMin ?? null,
        };
      });
      const all = mergeIv(today.map((st) => [st.start, st.end] as Iv));
      return {
        day,
        inWindow: day >= r.window.since && day < r.window.untilExclusive,
        complete: dayComplete(day),
        perChannel,
        union: totalIv(all),
        unionMinuteBuckets: buckets(all),
        ourEstimate: g.rows
          .filter((x) => x.day === day)
          .reduce((n, x) => n + x.after, 0),
      };
    });

    const sumIn = (
      from: string,
      until: string,
      pick: (d: StretchDayRow) => number,
    ) =>
      rows
        .filter((d) => d.day >= from && d.day < until)
        .reduce((n, d) => n + pick(d), 0);
    const shift = (day: string, n: number) =>
      dayKeyOf(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS));
    const { since, untilExclusive: until } = r.window;
    const inWin = rows.filter((d) => d.inWindow);
    const byPlatform = (prefix: string) =>
      inWin.reduce(
        (n, d) =>
          n +
          d.perChannel
            .filter((c) => c.channel.startsWith(prefix))
            .reduce((m, c) => m + c.stretchUnion, 0),
        0,
      );
    const union = sumIn(since, until, (d) => d.union);
    const disagreements = inWin.flatMap((d) =>
      d.perChannel
        .filter((c) =>
          c.fileMinutes === null
            ? c.stretchUnion >= 1
            : Math.abs(c.stretchUnion - c.fileMinutes) > 1,
        )
        .map((c) => ({
          day: d.day,
          channel: c.channel,
          stretchUnion: c.stretchUnion,
          fileMinutes: c.fileMinutes,
        })),
    );
    const ours =
      g.servedNow ??
      Math.round(g.totals["Combined, our estimate (unrounded)"] ?? 0);
    const totals: Record<string, number | null> = {
      "exact union from SH stretches, Combined (continuous minutes)": union,
      "exact union from SH stretches, Combined (whole minutes touched)": sumIn(
        since,
        until,
        (d) => d.unionMinuteBuckets,
      ),
      "per-channel stretch union, Twitch only": byPlatform("twitch:"),
      "per-channel stretch union, YouTube only": byPlatform("youtube:"),
      "per-channel stretch union, Kick only": byPlatform("kick:"),
      "SH file minutes, counted channels (sanity: ≈ per-channel sums above)":
        inWin.reduce(
          (n, d) =>
            n + d.perChannel.reduce((m, c) => m + (c.fileMinutes ?? 0), 0),
          0,
        ),
      "our estimate (unrounded, same days)": sumIn(
        since,
        until,
        (d) => d.ourEstimate,
      ),
      "served now": g.servedNow,
      "SH Combined (--sh)": g.shCombined,
      "SH − exact union": g.shCombined === null ? null : g.shCombined - union,
      "exact union − ours": union - ours,
      "in-window files not read in full (union incomplete)":
        quality.badInWindowFiles.length,
      "in-window counted-channel rows not used (invalid)":
        quality.invalidInWindow,
      "channel-days where stretch union ≠ file minutes (±1)":
        disagreements.length,
    };

    // A shifted window counts only where the read range covers it and every
    // file of its days was read in full.
    const windowUnion = (label: string, from: string, until2: string) => {
      if (from < plan.readFirst || until2 > plan.readUntil) {
        return {
          label: `${label} (${from}..${until2})`,
          union: null,
          coverage: "not covered by the read range (raise --pad-days)",
        };
      }
      const missing = plan.files
        .filter(
          (f) =>
            f.day >= from &&
            f.day < until2 &&
            !okFiles.has(`${f.shPlatform} ${f.day}`),
        )
        .map((f) => `${f.shPlatform} ${f.day}`);
      return {
        label: `${label} (${from}..${until2})`,
        union: sumIn(from, until2, (d) => d.union),
        coverage:
          missing.length > 0 ? `INCOMPLETE: ${missing.join(", ")}` : "complete",
      };
    };
    const windows = [
      windowUnion("window as served", since, until),
      windowUnion("1 day earlier", shift(since, -1), shift(until, -1)),
      windowUnion("1 day later", shift(since, 1), shift(until, 1)),
    ];

    const cautions = [
      quality.badInWindowFiles.length > 0
        ? `INCOMPLETE: ${quality.badInWindowFiles.length} in-window file(s) not read in full (${quality.badInWindowFiles.join(", ")})`
        : "",
      quality.invalidInWindow > 0
        ? `INVALID ROWS: ${quality.invalidInWindow} counted-channel row(s) in in-window files not used (see Files)`
        : "",
      disagreements.length > 0
        ? `CAUTION: ${disagreements.length} channel-day(s) disagree with file minutes`
        : "",
    ].filter(Boolean);
    const finalLine =
      `${g.target.catalogName}: exact stretch union = ${Math.round(union)} (SH ${g.shCombined ?? "?"}, ours ${ours})` +
      (g.shCombined === null
        ? ""
        : `; SH − union ${signed(g.shCombined - union)}`) +
      (cautions.length > 0 ? ` — ${cautions.join(" — ")}` : "");
    return {
      catalogName: g.target.catalogName,
      days: rows,
      totals,
      windows,
      disagreements,
      finalLine,
    };
  });
}

/**
 * The S3 SDK the web workspace installs (the root has none). Its entry file
 * is resolved as Node resolves it from apps/web and imported by file URL:
 * importing the package's directory path instead made tsx, under
 * --tsconfig apps/web/tsconfig.json (jsx: preserve), look for index.jsx and
 * fail with ERR_MODULE_NOT_FOUND. Exported only so a local check can load
 * it without a database or network; loading constructs no client.
 */
export async function loadS3Sdk(): Promise<
  typeof import("../../apps/web/node_modules/@aws-sdk/client-s3")
> {
  const entry = createRequire(
    new URL("../../apps/web/package.json", import.meta.url),
  ).resolve("@aws-sdk/client-s3");
  return (await import(
    pathToFileURL(entry).href
  )) as typeof import("../../apps/web/node_modules/@aws-sdk/client-s3");
}

/**
 * An error in full, every line of its message (not cut at 200 characters
 * like safeErrorMessage), with the same redactions: the database URLs,
 * credentials in URLs, key=value secrets and bearer tokens.
 */
function fullRedactedError(error: unknown): string {
  const name = error instanceof Error ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "unknown error";
  let text = `${name}${typeof code === "string" ? ` ${code}` : ""}: ${message}`;
  for (const secret of [process.env.DATABASE_URL, process.env.DIRECT_URL]) {
    if (secret && secret.length >= 4)
      text = text.split(secret).join("[redacted]");
  }
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(
      /\b(client_secret|access_token|refresh_token|token|password|secret|X-Amz-Credential|X-Amz-Signature|X-Amz-Security-Token)=[^\s&]+/gi,
      "$1=[redacted]",
    )
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted key id]")
    .replace(/[^\P{Cc}\n]|\p{Cf}/gu, " ");
}

/** Reads the planned files (after the DB transaction) and analyses them. */
async function readAndAnalyseStretches(
  _s: S,
  r: Result,
): Promise<StretchReport> {
  const describe = fullRedactedError;
  const files: StretchFile[] = [];
  let fatal: string | null = null;
  let s3: {
    getObject: (input: {
      Bucket: string;
      Key: string;
    }) => Promise<{ Body?: unknown }>;
    destroy: () => void;
  } | null = null;
  try {
    // Same SDK the web workspace and rl-esports-dec13.ts use. Read-only
    // profile; only GetObject is called. Timeouts: a stalled connection or
    // stream fails that file (status "error"), not the run.
    const { S3 } = await loadS3Sdk();
    s3 = new S3({
      region: SH_AWS_REGION,
      profile: SH_AWS_PROFILE,
      requestHandler: {
        connectionTimeout: S3_CONNECTION_TIMEOUT_MS,
        requestTimeout: S3_REQUEST_TIMEOUT_MS,
      },
    });
    for (const f of r.stretchPlan.files) {
      console.error(
        `[alphakep-popular-games] reading ${stretchKey(f.shPlatform, f.day)}`,
      );
      files.push(
        await readStretchFile(s3, r.stretchPlan, f.shPlatform, f.day, describe),
      );
    }
  } catch (error) {
    fatal = describe(error);
  } finally {
    s3?.destroy();
  }
  const quality = fatal ? null : stretchQuality(r, files);
  return {
    files: files.map(({ stretches: _dropped, ...rest }) => rest),
    quality,
    shOnlyChannelDays: fatal ? [] : shOnlyChannelDays(r, files),
    games: quality ? analyseStretches(r, files, quality) : [],
    fatal,
  };
}

function stretchMarkdown(rep: StretchReport, r: Result): string {
  const out: string[] = [];
  out.push(
    "# SH stretches: exact per-minute same-game union (--sh-stretches)\n",
  );
  out.push(
    `Counted channels: ${r.stretchPlan.channels.map((c) => `${c.key} (${c.shPlatform} ${c.userId})`).join(", ") || "none"}. ` +
      `${r.stretchPlan.files.length} platform-day files planned: every day of [${r.stretchPlan.readFirst}, ${r.stretchPlan.readUntil}) for each counted channel's platform.\n`,
  );
  if (rep.quality) {
    const q = rep.quality;
    out.push(
      `Files not read in full: ${q.badInWindowFiles.length} in the window${q.badInWindowFiles.length ? ` (${q.badInWindowFiles.join(", ")})` : ""}, ` +
        `${q.badPadFiles.length} on pad days${q.badPadFiles.length ? ` (${q.badPadFiles.join(", ")})` : ""}. ` +
        `Counted-channel rows not used: ${q.invalidInWindow} in the window, ${q.invalidPad} on pad days.\n`,
    );
  }
  if (rep.fatal) {
    out.push(`**S3 reading failed before any analysis: ${rep.fatal}**\n`);
    return out.join("\n");
  }
  out.push("## Files\n");
  out.push(
    table(
      [
        "platform",
        "day",
        "status",
        "rows",
        "counted-channel rows",
        "not used (reason: rows)",
        "minutes outside the day",
        "error",
      ],
      rep.files.map((f) => [
        f.shPlatform,
        f.day,
        f.status === "ok" ? "ok" : f.status.toUpperCase(),
        f.rows,
        f.matched,
        Object.entries(f.invalid)
          .map(([k, v]) => `${k}: ${v}`)
          .join("; ") || "none",
        num(f.outsideDayMinutes),
        f.error ?? "",
      ]),
    ),
  );
  out.push(
    "## Channel-days with SH stretches and no profile_game row of ours\n",
  );
  out.push(
    table(
      ["day", "channel", "stretch union, all games", "flags"],
      rep.shOnlyChannelDays.map((x) => [
        x.day,
        x.channel,
        num(x.minutes),
        x.inWindow ? "IN WINDOW" : "outside window",
      ]),
    ),
  );
  for (const g of rep.games) {
    out.push(`## ${g.catalogName}: stretch union per UTC day\n`);
    out.push(
      "`per channel` is each channel's union over its videos (SH profile_game counts a channel's simultaneous videos once); `union` is across all counted channels; `file` is ShChannelGameDaily.\n",
    );
    out.push(
      table(
        [
          "day",
          "per channel: stretch union / file (videos)",
          "union",
          "whole minutes",
          "our estimate",
          "union − ours",
          "flags",
        ],
        g.days.map((d) => [
          d.day,
          d.perChannel
            .map(
              (c) =>
                `${c.channel}: ${num(c.stretchUnion)} / ${c.fileMinutes ?? "—"} (${c.videos})`,
            )
            .join("; "),
          num(d.union),
          d.unionMinuteBuckets,
          num(d.ourEstimate),
          signed(d.union - d.ourEstimate),
          [
            d.inWindow ? "" : "outside window",
            d.complete ? "" : "INCOMPLETE (file unreadable)",
          ]
            .filter(Boolean)
            .join("; "),
        ]),
      ),
    );
    out.push("### Totals over the window\n");
    out.push(
      table(
        ["measure", "minutes", "h:mm"],
        Object.entries(g.totals).map(([k, v]) => [
          k,
          v === null ? "—" : num(v),
          v === null ? "—" : hm(v),
        ]),
      ),
    );
    out.push(
      table(
        ["window", "exact union", "coverage"],
        g.windows.map((w) => [
          w.label,
          w.union === null ? "—" : num(w.union),
          w.coverage,
        ]),
      ),
    );
    out.push(
      "### Sanity: per-channel stretch union vs profile_game file minutes (> ±1 min)\n",
    );
    out.push(
      table(
        ["day", "channel", "stretch union", "file", "Δ"],
        g.disagreements.map((x) => [
          x.day,
          x.channel,
          num(x.stretchUnion),
          x.fileMinutes ?? "—",
          x.fileMinutes === null ? "—" : signed(x.stretchUnion - x.fileMinutes),
        ]),
      ),
    );
    out.push(`**${g.finalLine}**\n`);
  }
  return out.join("\n");
}

// ------------------------------------------------------------------- output

type Result = Awaited<ReturnType<typeof diagnose>>;

function markdown(r: Result): string {
  const out: string[] = [];
  out.push(
    `# Popular Games airtime diagnosis: ${r.profile.displayName} (${r.profile.slug})`,
  );
  out.push(
    `Profile \`${r.profile.id}\`, SH contact ${r.contactId ?? "unknown"}, live_metrics day ${r.liveMetricsDate ?? "none"}. ` +
      `Window [${r.window.since}, ${r.window.untilExclusive}) UTC for request time ${r.window.now}; ` +
      `±${r.window.padDays} day(s) read for boundary checks. QA read the page at ${r.qaAt} (--qa-at): ` +
      `profile_game days first imported after it are replayed as missing ("as-at-QA"); days only re-imported after it are flagged, not dropped. ` +
      `Read in one READ ONLY transaction; rows are as stored now.\n`,
  );
  for (const n of r.notes) out.push(`> ${n}`);
  out.push(
    `Eligibility authoritative: **${r.eligibility.authoritative}**. Source tier per platform in the window: ` +
      `${
        Object.entries(r.tiers)
          .map(([p, t]) => `${p}=${t}`)
          .join(", ") || "none"
      }. ` +
      `Rows read: ${Object.entries(r.counts)
        .map(([k, v]) => `${k} ${v}`)
        .join(", ")}.\n`,
  );
  out.push(
    r.replicaMismatches.length === 0
      ? "Replica check: the replay equals getPopularGames for every served game.\n"
      : `**Replica check FAILED** (the replay differs from the service; read the tables below with care): ${r.replicaMismatches
          .map(
            (m) =>
              `${m.game} served ${m.served} vs replica ${m.replica ?? "absent"}`,
          )
          .join("; ")}\n`,
  );

  out.push("## Channels\n");
  out.push(
    table(
      [
        "channel",
        "username",
        "profile",
        "role",
        "Popular Games status",
        "SH 30d airtime (contact file)",
      ],
      r.channels.map((c) => [
        c.key,
        c.username ?? "—",
        c.profileId ?? "—",
        c.role,
        c.status,
        c.shAirtime30d ?? "—",
      ]),
    ),
  );

  out.push("## File completeness per channel and UTC day\n");
  out.push(
    "`day airtime` and `day intervals` are ShChannelDaily (minutes from 00:00Z); `game rows` is ShChannelGameDaily (count / Σ airtime over all games); `facts live` is the union of session-fact stretches that day.\n",
  );
  out.push(
    table(
      [
        "channel",
        "day",
        "profile_game import",
        "day airtime",
        "day intervals",
        "game rows",
        "facts live",
        "flags",
      ],
      r.completeness,
    ),
  );

  out.push("## Raw game names in the window\n");
  out.push(
    "Minutes are airtime per source (facts: whole stream airtime per listed game, not split).\n",
  );
  out.push(
    table(
      [
        "platform",
        "raw name",
        "resolves to",
        "target",
        "file min",
        "rollup min",
        "fact min",
      ],
      r.nameRows,
    ),
  );

  for (const g of r.games) {
    out.push(
      `## ${g.target.catalogName}${g.target.label !== g.target.catalogName ? ` (asked as "${g.target.label}")` : ""}\n`,
    );
    out.push(
      "Per UTC day × channel. `used` is the tier getPopularGames took; `before`/`after` the contribution around overlap removal; `fact` minutes come from the session facts (`per-game file` = SH's per-game minutes, `single game` = the whole stretch, `equal split` = an even share), `segments` only where the game's timing is exact.\n",
    );
    out.push(
      table(
        [
          "day",
          "channel",
          "status",
          "used",
          "raw names",
          "file",
          "rollup",
          "fact",
          "fact basis",
          "segments",
          "day airtime",
          "live (source)",
          "share",
          "before",
          "after",
          "removed",
          "flags",
        ],
        g.rows.map((x) => [
          x.day,
          x.channel,
          x.status.split(" (")[0]!,
          x.tierUsed,
          x.rawNames,
          x.fileMin ?? "—",
          x.rollupMin ?? "—",
          x.factMin === null ? "—" : num(x.factMin),
          x.factBasis || "—",
          x.factSegments ? ivText(x.factSegments) : "—",
          x.dayAirtime ?? "—",
          `${ivText(x.live)} (${x.liveSource})`,
          x.share === null ? "—" : num(x.share, 3),
          num(x.before),
          num(x.after),
          num(x.removed),
          [
            x.day < r.window.since || x.day >= r.window.untilExclusive
              ? "outside window"
              : "",
            x.fileMissingAtQa > 0
              ? `MISSING AT QA ${x.fileMissingAtQa} min`
              : "",
            x.fileRewrittenAfterQa > 0
              ? `rewritten after QA ${x.fileRewrittenAfterQa} min`
              : "",
            x.fileMin !== null &&
            x.factMin !== null &&
            Math.abs(x.fileMin - x.factMin) >= 2
              ? `file−fact ${signed(x.fileMin - x.factMin)}`
              : "",
          ]
            .filter(Boolean)
            .join("; ") || "",
        ]),
      ),
    );
    out.push("### Days with the game on two or more channels\n");
    const multi = g.groups.filter((x) => x.channels.length >= 2);
    out.push(
      multi.length === 0
        ? "**None.** No day has this game on two channels, so the overlap estimator removes nothing here and cannot explain a gap.\n"
        : table(
            [
              "day",
              "channels",
              "plain sum",
              "our estimate",
              "removed",
              "live overlap",
              "same-game union (session-fact timing)",
              "fact = file ±1",
              "union bounds (file minutes)",
            ],
            multi.map((x) => [
              x.day,
              x.channels.join(" + "),
              num(x.sum),
              num(x.estimate),
              num(x.removed),
              num(x.liveOverlap, 0),
              x.exactUnion === null ? "timing unknown" : num(x.exactUnion),
              x.exactUnion === null
                ? "—"
                : x.timingMatchesFile
                  ? "yes"
                  : "NO (not comparable)",
              `${num(x.lowerBound)}–${num(x.upperBound)}`,
            ]),
          ),
    );
    if (g.sessionOrSnapshotMinutes > 0) {
      out.push(
        `Session/snapshot-tier minutes (no day/channel, never overlap-adjusted): ${num(g.sessionOrSnapshotMinutes)}\n`,
      );
    }
    out.push("### Totals\n");
    out.push(
      table(
        ["measure", "minutes", "h:mm"],
        Object.entries(g.totals).map(([k, v]) => [
          k,
          v === null ? "—" : num(v),
          v === null ? "—" : hm(v),
        ]),
      ),
    );
    const shRows: (string | number)[][] = [];
    if (g.shTwitch !== null)
      shRows.push([
        "Twitch only",
        g.shTwitch,
        num(g.totals["used tier, Twitch only (raw)"] ?? 0),
        signed(g.shTwitch - (g.totals["used tier, Twitch only (raw)"] ?? 0)),
      ]);
    if (g.shYoutube !== null)
      shRows.push([
        "YouTube only",
        g.shYoutube,
        num(g.totals["used tier, YouTube only (raw)"] ?? 0),
        signed(g.shYoutube - (g.totals["used tier, YouTube only (raw)"] ?? 0)),
      ]);
    if (g.shCombined !== null) {
      const sh = g.shCombined;
      if (g.qaOurs !== null)
        shRows.push([
          "Combined, ours as QA read it (--qa-ours)",
          sh,
          g.qaOurs,
          signed(sh - g.qaOurs, 0),
        ]);
      shRows.push([
        "Combined, as-at-QA replay (--qa-at)",
        sh,
        g.asAtQa,
        signed(sh - g.asAtQa, 0),
      ]);
      shRows.push([
        "Combined, served now",
        sh,
        g.servedNow ?? "—",
        g.servedNow === null ? "—" : signed(sh - g.servedNow, 0),
      ]);
    } else if (g.qaOurs !== null) {
      shRows.push([
        "Combined, ours as QA read it (--qa-ours)",
        "—",
        g.qaOurs,
        "—",
      ]);
    }
    if (shRows.length > 0) {
      out.push("### Against Stream Hatchet and the QA reading\n");
      out.push(table(["scope", "SH", "ours", "SH − ours"], shRows));
    }
    for (const w of g.warnings) out.push(`> **⚠ ${w}**\n`);
    out.push("### Windows\n");
    out.push(
      table(
        ["window", "from", "until (excl.)", "estimate", "Δ vs served window"],
        g.altWindows.map((w) => [
          w.label,
          w.since,
          w.until,
          num(w.minutes),
          signed(w.minutes - (g.altWindows[0]?.minutes ?? 0)),
        ]),
      ),
    );
    out.push("### Candidate causes\n");
    out.push(
      `Each as the minutes SH would have over us if it were the whole cause. A fit is a residual within ±${g.tolerance === null ? "—" : num(g.tolerance)} min (2 min or 0.05% of SH, whichever is larger). The causes overlap (a missing day can also be an overlap day), so they are never added together.\n`,
    );
    const residual = (gap: number | null, m: number | null) =>
      gap === null || m === null ? "—" : signed(gap - m);
    out.push(
      table(
        [
          "cause",
          "minutes (QA frame)",
          "residual vs gap at QA",
          "minutes (now frame)",
          "residual vs gap now",
        ],
        g.candidates.map((c) => [
          c.cause,
          c.qa === null ? "n/a" : signed(c.qa),
          residual(g.gapAtQa, c.qa),
          c.now === null ? "n/a" : signed(c.now),
          residual(g.gapNow, c.now),
        ]),
      ),
    );
    out.push(`**${g.explainedAtQa}**\n`);
    out.push(`${g.explainedNow}\n`);
  }
  return out.join("\n");
}

async function main() {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `[alphakep-popular-games] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 2;
    return;
  }
  if (!process.env.DATABASE_URL) {
    console.error("[alphakep-popular-games] DATABASE_URL is not set");
    process.exitCode = 1;
    return;
  }
  const s = await loadServices();
  const prisma = new s.prismaPkg.PrismaClient();
  let result: Result | null = null;
  try {
    result = await prisma.$transaction(
      async (tx) => {
        // First statement of the transaction: Postgres rejects any write
        // after it, whatever a service called below might try.
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        // Proof, not trust: stop unless Postgres reports the transaction
        // read-only (a pooler that split the statements would not).
        const readOnly = await tx.$queryRaw<
          { transaction_read_only: string }[]
        >`SHOW transaction_read_only`;
        if (readOnly[0]?.transaction_read_only !== "on") {
          throw new Error("transaction is not read-only; nothing was read");
        }
        await tx.$executeRaw`SET LOCAL statement_timeout = '60s'`;
        return diagnose(s, tx as unknown as PrismaClient, args);
      },
      {
        isolationLevel:
          s.prismaPkg.Prisma.TransactionIsolationLevel.RepeatableRead,
        maxWait: 10_000,
        timeout: RUN_TIMEOUT_MS,
      },
    );
  } catch (error) {
    console.error(
      `[alphakep-popular-games] ${s.discovery.safeErrorMessage(error, [process.env.DATABASE_URL, process.env.DIRECT_URL])}`,
    );
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
  if (!result) return;
  // S3 only after the database transaction has closed: the downloads can
  // take longer than the transaction may stay open.
  const stretchReport = args.stretches
    ? await readAndAnalyseStretches(s, result)
    : null;
  // Exit 1 when the union may be wrong: S3 failed, a planned file was not
  // read in full, or a counted channel's row could not be used.
  if (
    stretchReport &&
    (stretchReport.fatal ||
      stretchReport.files.length !== result.stretchPlan.files.length ||
      stretchReport.files.some((f) => f.status !== "ok" || invalidCount(f) > 0))
  ) {
    process.exitCode = 1;
  }
  console.log(markdown(result));
  if (stretchReport) console.log(stretchMarkdown(stretchReport, result));
  if (args.json) {
    console.log("\n```json");
    console.log(
      JSON.stringify(
        { ...result, stretches: stretchReport },
        (_k, v) =>
          typeof v === "bigint"
            ? v.toString()
            : v === Infinity
              ? "Infinity"
              : v,
        2,
      ),
    );
    console.log("```");
  }
}

void main();
