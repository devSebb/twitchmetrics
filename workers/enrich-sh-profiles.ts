/**
 * Enrichment for StreamHatchet-born creator profiles.
 *
 * SH-born profiles (catalogSource = 'streamhatchet', ~975k) are never touched
 * by the API tier crons or `enrich-creators` (both scoped to API-born /
 * claimed profiles), so as of the 2026-08-16 healthcheck: 199k listed twitch
 * + 25k listed kick creators had NO avatar (the S3 daily files carry no logo
 * for those platforms), and 0 SH-born profiles had primaryGame /
 * lastStreamAt / isActiveLast30d — the /creators game filter only worked for
 * the 40k API-born rows. This worker fills those from cheap sources:
 *
 *   --twitch-avatars  Twitch Helix GET /users (100 ids/call, app token) →
 *                     PlatformAccount.platformAvatarUrl/platformDisplayName,
 *                     CreatorProfile.avatarUrl (+bio) when empty.
 *   --kick-avatars    Kick public API GET /channels?slug= (50/call, app token)
 *                     → PlatformAccount.platformAvatarUrl, CreatorProfile
 *                     avatarUrl/bannerUrl/bio when empty. Kick platformUserIds
 *                     from SH are not Kick broadcaster ids, so lookups go by
 *                     slug (= platformUsername).
 *   --activity        Set-based, from our own SH tables: lastStreamAt +
 *                     isActiveLast30d from ChannelDailyRollup and
 *                     ShChannelDaily (the later day wins), primaryGameName
 *                     (top game by minutes watched, last 30d) + primaryGameSlug
 *                     (Game.name match) from ShChannelGameDaily, or
 *                     ChannelGameDailyRollup where that file has nothing. Covers
 *                     every UNCLAIMED profile, SH-born or API-born: the daily
 *                     `enrich-creators` job reads MetricSnapshot 500 profiles
 *                     at a time and cannot keep up (see the comment on the
 *                     `owned` CTE). Claimed profiles are left to
 *                     enrich-claimed-profiles. A profile with no game in that
 *                     window keeps its saved game, re-matched by the same rule.
 *
 * All modes are idempotent and safe to re-run weekly. Dry-run by default.
 *
 * Options: --write, --limit N (accounts per avatar mode), --sleep-ms N
 *          (between API calls, default 150), --only-missing (default; avatar
 *          modes only look at accounts with no platformAvatarUrl yet).
 *
 * Usage: pnpm worker:enrich-sh-profiles -- --twitch-avatars --kick-avatars --activity --write
 */
import { PrismaClient, Prisma } from "@prisma/client";
// Alias-free on purpose, so this plain-tsx worker can share the app's Helix
// pacing (priority from TWITCH_RATE_PRIORITY, set by the workflow).
import {
  getTwitchRateStats,
  twitchRateLimitedFetch,
} from "../apps/web/src/server/adapters/twitch-rate";
import {
  STREAMHATCHET_GAME_NAME_OVERRIDES,
  YOUTUBE_VIDEO_CATEGORIES,
} from "../apps/web/src/server/services/streamhatchet/game-names";

const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const DO_TWITCH = args.includes("--twitch-avatars");
const DO_KICK = args.includes("--kick-avatars");
const DO_ACTIVITY = args.includes("--activity");
const argValue = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const LIMIT = Number.parseInt(argValue("--limit") ?? "0", 10) || 0;
const SLEEP_MS = Number.parseInt(argValue("--sleep-ms") ?? "150", 10) || 0;

// One connection on the DIRECT url. The activity pass no longer depends on
// keeping it (see ACTIVITY_TABLE); this just keeps the job to one backend.
const directUrl = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
const prisma = new PrismaClient({
  datasources: {
    db: {
      url: directUrl
        ? `${directUrl}${directUrl.includes("?") ? "&" : "?"}connection_limit=1`
        : undefined,
    },
  },
});

function log(msg: string, data?: unknown) {
  const payload =
    data === undefined
      ? ""
      : " " +
        JSON.stringify(data, (_k, v) =>
          typeof v === "bigint" ? v.toString() : v,
        );
  console.log(
    `[${new Date().toISOString()}] [enrich-sh-profiles] ${msg}${payload}`,
  );
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Postgres text cannot hold NUL; Prisma's param encoder also chokes on stray
 *  control chars ("unexpected end of hex escape"). Strip them from API text. */
function clean(v: string | null | undefined): string | null {
  if (v == null) return null;
  const out = v
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    // Lone surrogates (e.g. an emoji pair cut in half by a slice) serialize
    // to a dangling \uD8xx escape that the query engine rejects.
    .replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      "",
    )
    .trim();
  return out.length ? out : null;
}

function isRetryableDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /closed the connection|Connection terminated|ECONNRESET|timed out|Timed out|Can't reach database|connection pool/i.test(
      msg,
    ) ||
    (err instanceof Prisma.PrismaClientKnownRequestError &&
      ["P1001", "P1002", "P1008", "P1017", "P2024", "P2034"].includes(err.code))
  );
}

/** Neon drops idle-ish connections every ~15 min; absorb that instead of dying. */
async function withRetry<T>(fn: () => Promise<T>, maxRetries = 60): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      attempt++;
      if (!isRetryableDbError(e) || attempt > maxRetries) throw e;
      const wait = Math.min(30_000, 1_000 * 2 ** attempt);
      log(`retryable DB error, retry ${attempt}/${maxRetries} in ${wait}ms`, {
        error: e instanceof Error ? e.message.split("\n").pop() : String(e),
      });
      await sleep(wait);
    }
  }
}

// ---------------------------------------------------------------------------
// Tokens (client credentials; adapters live under apps/web with `@/` imports)
// ---------------------------------------------------------------------------

async function twitchToken(): Promise<string> {
  const id = process.env.TWITCH_CLIENT_ID;
  const secret = process.env.TWITCH_CLIENT_SECRET;
  if (!id || !secret)
    throw new Error("TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET missing");
  // Same shape as apps/web/src/server/adapters/twitch.ts getAppAccessToken:
  // params in the query string of a bodiless POST.
  const params = new URLSearchParams({
    client_id: id,
    client_secret: secret,
    grant_type: "client_credentials",
  });
  const res = await fetch(`https://id.twitch.tv/oauth2/token?${params}`, {
    method: "POST",
  });
  if (!res.ok)
    throw new Error(
      `twitch token ${res.status} ${await res.text().catch(() => "")}`.slice(
        0,
        200,
      ),
    );
  const json = (await res.json()) as { access_token: string };
  return json.access_token;
}

async function kickToken(): Promise<string> {
  const id = process.env.KICK_CLIENT_ID;
  const secret = process.env.KICK_CLIENT_SECRET;
  if (!id || !secret)
    throw new Error("KICK_CLIENT_ID / KICK_CLIENT_SECRET missing");
  const res = await fetch("https://id.kick.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: id,
      client_secret: secret,
      grant_type: "client_credentials",
    }),
  });
  if (!res.ok) throw new Error(`kick token ${res.status}`);
  const json = (await res.json()) as { access_token: string };
  return json.access_token;
}

async function fetchJsonWithBackoff<T>(
  url: string,
  headers: Record<string, string>,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<T | null> {
  for (let attempt = 0; attempt < 30; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      // ECONNRESET / DNS blip / 30s stall — retry like a 5xx.
      const wait = Math.min(60_000, 1_000 * 2 ** attempt);
      log(`api network error, retrying in ${wait}ms`, {
        error: e instanceof Error ? e.message : String(e),
        url: url.slice(0, 80),
      });
      await sleep(wait);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      const wait = Math.min(60_000, 1_000 * 2 ** attempt);
      log(`api ${res.status}, backing off ${wait}ms`, {
        url: url.slice(0, 80),
      });
      await sleep(wait);
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok)
      throw new Error(
        `api ${res.status} ${await res.text().catch(() => "")}`.slice(0, 300),
      );
    return (await res.json()) as T;
  }
  throw new Error("api: gave up after retries");
}

// ---------------------------------------------------------------------------
// Avatar targets
// ---------------------------------------------------------------------------

type Target = {
  account_id: string;
  profile_id: string;
  platform_user_id: string;
  username: string;
  primary: boolean; // account.platform == profile.primaryPlatform
  profile_avatar: string | null;
  profile_bio: string | null;
  profile_banner: string | null;
};

async function loadTargets(platform: "twitch" | "kick"): Promise<Target[]> {
  const limitSql = LIMIT ? Prisma.sql`LIMIT ${LIMIT}` : Prisma.empty;
  return withRetry(
    () => prisma.$queryRaw<Target[]>`
    SELECT pa.id AS account_id, cp.id AS profile_id, pa."platformUserId" AS platform_user_id,
           pa."platformUsername" AS username, (pa.platform = cp."primaryPlatform") AS "primary",
           cp."avatarUrl" AS profile_avatar, cp.bio AS profile_bio, cp."bannerUrl" AS profile_banner
    FROM "PlatformAccount" pa
    JOIN "CreatorProfile" cp ON cp.id = pa."creatorProfileId"
    WHERE pa.platform = ${platform}::"Platform"
      AND pa."discoverySource" IS NULL
      AND pa."platformAvatarUrl" IS NULL
      AND cp."mergedIntoId" IS NULL
      AND cp."catalogSource" = 'streamhatchet'
    ORDER BY cp.listed DESC, cp."totalFollowers" DESC
    ${limitSql}
  `,
  );
}

type TwitchUser = {
  id: string;
  login: string;
  display_name: string;
  profile_image_url: string;
  description: string;
};
type KickChannel = {
  slug?: string;
  broadcaster_user_id?: number | string;
  banner_picture?: string | null;
  channel_description?: string | null;
};
type KickUser = {
  user_id?: number | string;
  name?: string | null;
  profile_picture?: string | null;
};

type AvatarUpdate = {
  target: Target;
  avatar: string | null;
  displayName?: string | null;
  bio?: string | null;
  banner?: string | null;
};

/**
 * Apply one API batch as two set-based UPDATEs (VALUES join) instead of
 * hundreds of single-row round trips — ~500k accounts would otherwise take
 * hours on Neon latency alone. Profile fields only fill EMPTY values and only
 * from the profile's primary-platform account.
 */
async function applyAvatarBatch(updates: AvatarUpdate[]) {
  if (!WRITE || updates.length === 0) return;
  const accountRows = updates.filter((u) => u.avatar || u.displayName);
  if (accountRows.length) {
    await withRetry(
      () => prisma.$executeRaw`
      UPDATE "PlatformAccount" pa
      SET "platformAvatarUrl" = COALESCE(v.avatar, pa."platformAvatarUrl"),
          "platformDisplayName" = COALESCE(v.display_name, pa."platformDisplayName")
      FROM (VALUES ${Prisma.join(
        accountRows.map(
          (u) =>
            Prisma.sql`(${u.target.account_id}::uuid, ${u.avatar ?? null}::text, ${u.displayName ?? null}::text)`,
        ),
      )}) AS v(id, avatar, display_name)
      WHERE pa.id = v.id`,
    );
  }
  const profileRows = updates.filter(
    (u) =>
      u.target.primary &&
      ((u.avatar && !u.target.profile_avatar) ||
        (u.bio && !u.target.profile_bio) ||
        (u.banner && !u.target.profile_banner)),
  );
  if (profileRows.length) {
    await withRetry(
      () => prisma.$executeRaw`
      UPDATE "CreatorProfile" cp
      SET "avatarUrl" = COALESCE(cp."avatarUrl", v.avatar),
          bio = COALESCE(NULLIF(cp.bio, ''), v.bio),
          "bannerUrl" = COALESCE(cp."bannerUrl", v.banner)
      FROM (VALUES ${Prisma.join(
        profileRows.map(
          (u) =>
            Prisma.sql`(${u.target.profile_id}::uuid, ${u.avatar ?? null}::text, ${u.bio ? clean(u.bio.slice(0, 500)) : null}::text, ${u.banner ?? null}::text)`,
        ),
      )}) AS v(id, avatar, bio, banner)
      WHERE cp.id = v.id`,
    );
  }
}

async function twitchAvatars() {
  const targets = await loadTargets("twitch");
  log(`twitch accounts without avatar (SH-born): ${targets.length}`);
  if (!targets.length) return;
  const token = await twitchToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Client-Id": process.env.TWITCH_CLIENT_ID!,
  };
  let found = 0,
    missing = 0,
    calls = 0;
  for (let i = 0; i < targets.length; i += 100) {
    const batch = targets.slice(i, i + 100);
    // Twitch user ids are numeric; anything else in the catalog is junk that
    // makes Helix reject the whole batch (400 "Bad Identifiers").
    const valid = batch.filter((t) => /^\d+$/.test(t.platform_user_id));
    const byId = new Map(valid.map((t) => [t.platform_user_id, t]));
    let res: { data: TwitchUser[] } | null = null;
    if (valid.length) {
      const query = valid.map((t) => `id=${t.platform_user_id}`).join("&");
      try {
        res = await fetchJsonWithBackoff<{ data: TwitchUser[] }>(
          `https://api.twitch.tv/helix/users?${query}`,
          headers,
          twitchRateLimitedFetch,
        );
      } catch (e) {
        // A 4xx on one batch (bad identifiers etc.) must not kill a 500k pass.
        log(`twitch batch skipped`, {
          at: i,
          error: e instanceof Error ? e.message.slice(0, 160) : String(e),
        });
      }
      calls++;
    }
    const seen = new Set<string>();
    const updates: AvatarUpdate[] = [];
    for (const u of res?.data ?? []) {
      const t = byId.get(u.id);
      if (!t) continue;
      seen.add(u.id);
      found++;
      updates.push({
        target: t,
        avatar: clean(u.profile_image_url),
        displayName: clean(u.display_name),
        bio: clean(u.description),
      });
    }
    await applyAvatarBatch(updates);
    missing += batch.length - seen.size; // banned/deleted/renamed-away users
    if (calls % 50 === 0)
      log(`twitch progress`, {
        done: i + batch.length,
        total: targets.length,
        found,
        missing,
      });
    await sleep(SLEEP_MS);
  }
  log(`twitch avatars ${WRITE ? "applied" : "dry-run"}`, {
    found,
    missing,
    calls,
    rate: getTwitchRateStats(),
  });
}

async function kickAvatars() {
  const targets = await loadTargets("kick");
  log(`kick accounts without avatar (SH-born): ${targets.length}`);
  if (!targets.length) return;
  const token = await kickToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  let found = 0,
    missing = 0,
    calls = 0;
  for (let i = 0; i < targets.length; i += 50) {
    const batch = targets.slice(i, i + 50);
    const bySlug = new Map(batch.map((t) => [t.username.toLowerCase(), t]));
    const url = new URL("https://api.kick.com/public/v1/channels");
    for (const t of batch)
      url.searchParams.append("slug", t.username.toLowerCase());
    const res = await fetchJsonWithBackoff<{ data?: KickChannel[] }>(
      url.toString(),
      headers,
    );
    calls++;
    const seen = new Set<string>();
    const updates: AvatarUpdate[] = [];
    // /channels carries banner + description but NO avatar; avatars come from
    // /users?id=<broadcaster_user_id> (profile_picture), so do the two-hop.
    const channelBySlug = new Map<string, KickChannel>();
    for (const c of res?.data ?? []) {
      const slug = (c.slug ?? "").toLowerCase();
      if (bySlug.has(slug)) channelBySlug.set(slug, c);
    }
    const userIds = [...channelBySlug.values()]
      .map((c) => c.broadcaster_user_id)
      .filter((v): v is number | string => v != null)
      .map(String);
    const avatarByUserId = new Map<
      string,
      { avatar: string | null; name: string | null }
    >();
    if (userIds.length) {
      const uurl = new URL("https://api.kick.com/public/v1/users");
      for (const id of userIds) uurl.searchParams.append("id", id);
      const ures = await fetchJsonWithBackoff<{ data?: KickUser[] }>(
        uurl.toString(),
        headers,
      );
      calls++;
      for (const u of ures?.data ?? []) {
        if (u.user_id == null) continue;
        avatarByUserId.set(String(u.user_id), {
          avatar: u.profile_picture ?? null,
          name: u.name ?? null,
        });
      }
    }
    for (const [slug, c] of channelBySlug) {
      const t = bySlug.get(slug);
      if (!t) continue;
      seen.add(slug);
      const user =
        c.broadcaster_user_id != null
          ? avatarByUserId.get(String(c.broadcaster_user_id))
          : undefined;
      if (user?.avatar) found++;
      updates.push({
        target: t,
        avatar: clean(user?.avatar),
        displayName: clean(user?.name),
        bio: clean(c.channel_description),
        banner: clean(c.banner_picture),
      });
    }
    await applyAvatarBatch(updates);
    missing += batch.length - seen.size;
    if (calls % 50 === 0)
      log(`kick progress`, {
        done: i + batch.length,
        total: targets.length,
        found,
        missing,
      });
    await sleep(SLEEP_MS);
  }
  log(`kick avatars ${WRITE ? "applied" : "dry-run"}`, {
    found,
    missing,
    calls,
  });
}

// ---------------------------------------------------------------------------
// Activity + primary game from SH rollups
// ---------------------------------------------------------------------------

/** normalizedGameNameSql (game-names.ts), for this file's plain SQL strings. */
const NORM_SQL = (column: string) =>
  `lower(regexp_replace(btrim(${column}), '\\s+', ' ', 'g'))`;

const quoteSql = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** STREAMHATCHET_GAME_NAME_OVERRIDES as a VALUES list. */
function overrideValues(): string {
  return Object.entries(STREAMHATCHET_GAME_NAME_OVERRIDES)
    .map(([name, slug]) => `(${quoteSql(name)}, ${quoteSql(slug)})`)
    .join(", ");
}

/** isYouTubeVideoCategory (game-names.ts), for this file's plain SQL strings. */
const IS_YOUTUBE_CATEGORY_SQL = (column: string) =>
  `${NORM_SQL(column)} IN (${[...YOUTUBE_VIDEO_CATEGORIES].map(quoteSql).join(", ")})`;

const UNCLAIMED_SQL = `cp."mergedIntoId" IS NULL AND cp.state = 'unclaimed' AND cp."userId" IS NULL`;

/**
 * SH's names for catalog games, by the rule in game-names.ts, ending in
 * game_slug(lname, slug): catalog name first, then discovery's aliases and
 * the hand-checked overrides; an alias two games claim is dropped. SH renamed
 * games in October, so a 30-day window holds both spellings ("Helldivers II",
 * "Helldivers 2").
 */
function gameSlugCtes(): string {
  return `
    names AS (
      SELECT ${NORM_SQL("name")} AS lname, slug, 0 AS prio FROM "Game"
      UNION ALL
      SELECT ${NORM_SQL('m."platformGameName"')}, gm.slug, 1
      FROM "PlatformGameMapping" m JOIN "Game" gm ON gm.id = m."gameId"
      WHERE m.source = 'streamhatchet_discovery' AND m."platformGameName" IS NOT NULL
      UNION ALL
      SELECT ${NORM_SQL("v.name")}, v.slug, 1 FROM (VALUES ${overrideValues()}) AS v(name, slug)
    ),
    ranked_names AS (
      SELECT lname, slug, prio, MIN(prio) OVER (PARTITION BY lname) AS best FROM names
    ),
    game_slug AS (
      SELECT lname, MIN(slug) AS slug FROM ranked_names
      WHERE prio = best
      GROUP BY lname, best
      HAVING best = 0 OR COUNT(DISTINCT slug) = 1
    )`;
}

/**
 * Scratch tables for the activity pass. They are ordinary (unlogged) tables,
 * not TEMP ones: Prisma swaps out a connection about 5 minutes after opening
 * it, so a TEMP table vanishes mid-run. On 2026-11-08 and 2026-11-09 the run
 * lost tmp_sh_saved_game 5m09s and 5m06s in (chunk 1 and chunk 4); the
 * 2026-11-05 run passed only because it finished in 4m37s. Only one run at a
 * time: the GitHub job's concurrency group keeps it that way.
 */
const ACTIVITY_TABLE = "sh_enrich_activity_scratch";
const SAVED_GAME_TABLE = "sh_enrich_saved_game_scratch";

/**
 * Run one statement with a 20-minute timeout. SET LOCAL lives and dies with
 * its transaction, so the timeout holds on whatever connection runs the
 * statement and never leaks to other clients (a plain SET is lost when the
 * connection is swapped, and through the pooler it sticks to a shared backend).
 */
async function runLong(
  sql: string,
  opts: { noNestedLoops?: boolean } = {},
): Promise<number> {
  const results = await prisma.$transaction([
    prisma.$executeRawUnsafe(`SET LOCAL statement_timeout = '20min'`),
    ...(opts.noNestedLoops
      ? [prisma.$executeRawUnsafe(`SET LOCAL enable_nestloop = off`)]
      : []),
    prisma.$executeRawUnsafe(sql),
  ]);
  return results[results.length - 1] as number;
}

/**
 * For the two statements that join every rollup row to game_slug by its
 * normalised name. Postgres expects one row from game_slug (it has ~2,400)
 * and from 2026-12-02 chose a nested loop: 4.7 million rollup rows, each
 * compared by regexp with every name, and the statement ran into the
 * 20-minute timeout where it had taken 3 minutes. Without nested loops it
 * hashes the names once.
 */
const GAME_NAME_JOIN = { noNestedLoops: true };

async function dropScratchTables(): Promise<void> {
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${ACTIVITY_TABLE}`);
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${SAVED_GAME_TABLE}`);
}

async function activity() {
  await dropScratchTables();
  try {
    await activityPass();
  } finally {
    await dropScratchTables();
  }
}

async function activityPass() {
  log(
    "activity: building per-profile activity + top-game scratch table (last 90d / 30d)…",
  );
  // Scope: every UNCLAIMED profile, whatever minted it. This was SH-born only,
  // on the premise that the daily enrich-creators job owned the API-born ones —
  // but that job derives from MetricSnapshot 500 profiles at a time, so on
  // 2026-09-19, 95,285 listed profiles were over 30 days stale and 73 % of the
  // API-born ones flagged inactive were in fact streaming. ChannelDailyRollup
  // covers them too (30,353 of the 42,248 API-born listed profiles have rollups
  // in the last 30 days) and these fields are derived, so the freshest source
  // should win. Claimed profiles stay out: enrich-claimed-profiles owns those.
  await runLong(
    `
    CREATE UNLOGGED TABLE ${ACTIVITY_TABLE} AS
    WITH owned AS (
      SELECT cp.id FROM "CreatorProfile" cp WHERE ${UNCLAIMED_SQL}
    ),
    -- A channel left on a merged profile counts for the profile it was
    -- merged into, as the creator's charts read it.
    target AS (
      SELECT src.id AS source_id, COALESCE(src."mergedIntoId", src.id) AS id
      FROM "CreatorProfile" src
      JOIN owned o ON o.id = COALESCE(src."mergedIntoId", src.id)
    ),
    -- Two sources, the later day wins. The session files alone miss channels
    -- Stream Hatchet's daily channel file has: on 2026-12-02, 136,973 listed
    -- creators with airtime in the last 7 days showed a "last streamed" over
    -- 9 days old, and the channel file had 135,001 of them (trainwreckstv:
    -- sessions end 11-16, channel file runs to 12-01).
    days AS (
      SELECT t.id, COALESCE(r."lastStreamAt", r.date::timestamp) AS at, r.date
      FROM "ChannelDailyRollup" r
      JOIN target t ON t.source_id = r."creatorProfileId"
      WHERE r.date >= CURRENT_DATE - 90
      UNION ALL
      SELECT t.id, COALESCE(d."peakViewersAt", d.date::timestamp) AS at, d.date
      FROM "ShChannelDaily" d
      JOIN target t ON t.source_id = d."creatorProfileId"
      WHERE d.date >= CURRENT_DATE - 90 AND d."airtimeMinutes" > 0
    ),
    act AS (
      SELECT id,
             MAX(at) AS last_stream_at,
             BOOL_OR(date >= CURRENT_DATE - 30) AS active30
      FROM days
      GROUP BY 1
    ),
    ${gameSlugCtes()},
    -- Main game from the daily channel-and-game file, the one Popular Games
    -- reads; the session rollup only for a profile that file does not have.
    file_games AS (
      SELECT t.id, r.platform, r."gameName", SUM(r."minutesWatched") AS mw
      FROM "ShChannelGameDaily" r
      JOIN target t ON t.source_id = r."creatorProfileId"
      WHERE r.date >= CURRENT_DATE - 30 AND r."gameName" <> ''
      GROUP BY 1, 2, 3
    ),
    session_games AS (
      SELECT t.id, r.platform, r."gameName", SUM(r."minutesWatched") AS mw
      FROM "ChannelGameDailyRollup" r
      JOIN target t ON t.source_id = r."creatorProfileId"
      WHERE r.date >= CURRENT_DATE - 30 AND r."gameName" IS NOT NULL AND r."gameName" <> ''
        AND NOT EXISTS (SELECT 1 FROM file_games f WHERE f.id = t.id)
      GROUP BY 1, 2, 3
    ),
    g AS (
      SELECT r.id, r."gameName", gs.slug, SUM(r.mw) AS mw
      FROM (SELECT * FROM file_games UNION ALL SELECT * FROM session_games) r
      LEFT JOIN game_slug gs ON gs.lname = ${NORM_SQL('r."gameName"')}
        AND NOT (r.platform IN ('yt', 'ytg') AND ${IS_YOUTUBE_CATEGORY_SQL('r."gameName"')})
      GROUP BY 1, 2, 3
    ),
    -- One game's spellings add up before the top game is picked.
    per_game AS (
      SELECT id, slug, SUM(mw) AS mw, (ARRAY_AGG("gameName" ORDER BY mw DESC))[1] AS raw_name
      FROM g
      GROUP BY id, slug, COALESCE(slug, ${NORM_SQL('"gameName"')})
    ),
    top AS (
      SELECT DISTINCT ON (pg.id) pg.id, COALESCE(BTRIM(gm.name), pg.raw_name) AS "gameName", pg.slug
      FROM per_game pg LEFT JOIN "Game" gm ON gm.slug = pg.slug
      ORDER BY pg.id, pg.mw DESC
    )
    SELECT a.id, a.last_stream_at, a.active30, t."gameName" AS game_name, t.slug AS game_slug
    FROM act a
    LEFT JOIN top t ON t.id = a.id
  `,
    GAME_NAME_JOIN,
  );
  const stats = await prisma.$queryRawUnsafe<
    { n: bigint; with_game: bigint; with_slug: bigint; active30: bigint }[]
  >(`
    SELECT COUNT(*) n, COUNT(game_name) with_game, COUNT(game_slug) with_slug, COUNT(*) FILTER (WHERE active30) active30 FROM ${ACTIVITY_TABLE}`);
  log("activity: computed", stats[0]);

  // A profile with no game in the 30-day window keeps its saved game, so a
  // link the old code got wrong would stay until the creator streams again
  // (397 inactive Counter-Strike players listed under PUBG, 2026-11). Re-match
  // the saved name by the same rule. Which platform a saved name came from
  // isn't recorded, so a video category only counts as YouTube's on a profile
  // with no other platform.
  await runLong(
    `
    CREATE UNLOGGED TABLE ${SAVED_GAME_TABLE} AS
    WITH ${gameSlugCtes()}
    SELECT cp.id,
           COALESCE(BTRIM(gm.name), cp."primaryGameName") AS game_name,
           gs.slug AS game_slug,
           cp."primaryGameSlug" AS old_slug
    FROM "CreatorProfile" cp
    LEFT JOIN ${ACTIVITY_TABLE} t ON t.id = cp.id
    LEFT JOIN game_slug gs ON gs.lname = ${NORM_SQL('cp."primaryGameName"')}
      AND NOT (${IS_YOUTUBE_CATEGORY_SQL('cp."primaryGameName"')} AND NOT EXISTS (
        SELECT 1 FROM "PlatformAccount" pa
        WHERE pa."creatorProfileId" = cp.id AND pa.platform <> 'youtube'))
    LEFT JOIN "Game" gm ON gm.slug = gs.slug
    WHERE ${UNCLAIMED_SQL}
      AND cp."primaryGameName" IS NOT NULL
      AND t.game_name IS NULL
      AND (cp."primaryGameSlug" IS DISTINCT FROM gs.slug
        OR cp."primaryGameName" IS DISTINCT FROM COALESCE(BTRIM(gm.name), cp."primaryGameName"))
  `,
    GAME_NAME_JOIN,
  );
  const savedStats = await prisma.$queryRawUnsafe<
    { n: bigint; linked: bigint; corrected: bigint; cleared: bigint }[]
  >(`
    SELECT COUNT(*) n,
           COUNT(*) FILTER (WHERE old_slug IS NULL AND game_slug IS NOT NULL) linked,
           COUNT(*) FILTER (WHERE old_slug <> game_slug) corrected,
           COUNT(*) FILTER (WHERE old_slug IS NOT NULL AND game_slug IS NULL) cleared
    FROM ${SAVED_GAME_TABLE}`);
  log("activity: saved games to re-match", savedStats[0]);
  if (!WRITE) return;

  // Chunk by uuid prefix so each UPDATE stays small and commits on its own.
  const hex = "0123456789abcdef".split("");
  let updated = 0;
  let savedGames = 0;
  for (const h of hex) {
    const n = await runLong(`
      UPDATE "CreatorProfile" cp
      SET "lastStreamAt" = t.last_stream_at,
          "isActiveLast30d" = t.active30,
          "primaryGameName" = COALESCE(t.game_name, cp."primaryGameName"),
          -- A top game outside the catalog clears the slug: keeping the old
          -- one listed Counter-Strike players under PUBG (2026-11).
          "primaryGameSlug" = CASE WHEN t.game_name IS NULL THEN cp."primaryGameSlug" ELSE t.game_slug END,
          "lastEnrichedAt" = NOW()
      FROM ${ACTIVITY_TABLE} t
      WHERE t.id = cp.id AND cp.id::text LIKE '${h}%'
        AND (cp."lastStreamAt" IS DISTINCT FROM t.last_stream_at
          OR cp."isActiveLast30d" IS DISTINCT FROM t.active30
          OR (t.game_name IS NOT NULL AND cp."primaryGameName" IS DISTINCT FROM t.game_name)
          OR (t.game_name IS NOT NULL AND cp."primaryGameSlug" IS DISTINCT FROM t.game_slug))
    `);
    const saved = await runLong(`
      UPDATE "CreatorProfile" cp
      SET "primaryGameName" = t.game_name, "primaryGameSlug" = t.game_slug
      FROM ${SAVED_GAME_TABLE} t
      WHERE t.id = cp.id AND cp.id::text LIKE '${h}%'
    `);
    updated += n;
    savedGames += saved;
    log(`activity chunk ${h}`, { updated: n, savedGames: saved });
  }
  // Profiles that streamed >90d ago (or never in our data): mark inactive.
  const inactive = await runLong(`
    UPDATE "CreatorProfile" cp SET "isActiveLast30d" = false
    WHERE ${UNCLAIMED_SQL}
      AND cp."isActiveLast30d" = true
      AND NOT EXISTS (SELECT 1 FROM ${ACTIVITY_TABLE} t WHERE t.id = cp.id AND t.active30)`);
  log("activity applied", { updated, savedGames, markedInactive: inactive });
}

async function main() {
  if (!DO_TWITCH && !DO_KICK && !DO_ACTIVITY) {
    console.error(
      "nothing to do: pass --twitch-avatars / --kick-avatars / --activity",
    );
    process.exitCode = 2;
    return;
  }
  log(`start mode=${WRITE ? "WRITE" : "dry-run"}`, {
    twitch: DO_TWITCH,
    kick: DO_KICK,
    activity: DO_ACTIVITY,
    limit: LIMIT || null,
  });
  if (DO_ACTIVITY) await activity();
  if (DO_TWITCH) await twitchAvatars();
  if (DO_KICK) await kickAvatars();
  log("done");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
