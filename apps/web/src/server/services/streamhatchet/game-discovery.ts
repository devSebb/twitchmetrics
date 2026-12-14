/**
 * Stream Hatchet's biggest games that have no catalog page: one window, one
 * ranking and one "known game" rule for the two workers that look for them.
 * workers/check-site-parity.ts reports the gaps every night and
 * workers/create-sh-game-pages.ts creates the pages.
 *
 * WHY. Until 2026-12-14 each worker had its own copy: one window ended
 * yesterday and the other on the newest channel day, one sorted by float
 * hours and the other by minutes, and both counted an override as a page
 * even when its slug was not in the catalog. Dragon Warrior, Ghost of
 * Tsushima and Gran Turismo 7 sat in the top 300 with no page while the two
 * disagreed on what was missing.
 *
 * Relative imports only: plain-tsx workers import this file. No Prisma
 * import either: the two queries run on the client the worker passes in,
 * and everything else takes plain arrays.
 */
import { NON_GAME_CATEGORIES } from "../../../lib/constants/categories";
import {
  indexGamesByName,
  normalizePopularGameName,
  YOUTUBE_VIDEO_CATEGORIES,
} from "./game-names";

/** Games checked, by minutes watched over the window. */
export const TOP_GAMES_LIMIT = 300;
/** Days in the window, ending on the data day. */
export const WINDOW_DAYS = 30;
/**
 * Every `platform` value an ShGameDaily row carries: Stream Hatchet's codes,
 * as workers/streamhatchet-profile-game.ts writes them (ALL_PLATFORMS).
 * Named in the query so the (platform, date, ...) indexes serve it.
 */
const SH_GAME_FILE_PLATFORMS: readonly string[] = ["twitch", "kick", "yt"];
/**
 * Stream Hatchet's YouTube feed codes, and ours: a copy of isYouTube in
 * game-names.ts, which does not export them.
 */
export const YOUTUBE_PLATFORM_CODES: readonly string[] = [
  "yt",
  "ytg",
  "youtube",
];

/** The part of PrismaClient the two queries need. */
export type RawQueryClient = {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T>;
};

export type TopGame = { gameName: string; minutes: bigint };
export type GameGap = {
  rank: number;
  gameName: string;
  minutes: bigint;
  /**
   * The name is an alias of two different catalog games, so it resolves to
   * neither: manual review, never a page of its own.
   */
  aliasConflict: boolean;
};
export type UnresolvedOverride = { name: string; slug: string };

/** Days before today (UTC) a data day may lie. */
const DATA_DAY_LOOKBACK_DAYS = 10;

/**
 * The days a data day may be, as YYYY-MM-DD in UTC: `from` (10 days before
 * today) up to but not including `before` (today). Today is still being
 * filled and a later date cannot be data, so neither is ever the data day.
 * The bounds come from here and not from the database's now(), whose day
 * follows the session time zone.
 */
export function dataDayWindow(now: Date = new Date()): {
  from: string;
  before: string;
} {
  const before = now.toISOString().slice(0, 10);
  const from = new Date(
    Date.parse(`${before}T00:00:00Z`) - DATA_DAY_LOOKBACK_DAYS * 86_400_000,
  )
    .toISOString()
    .slice(0, 10);
  return { from, before };
}

/**
 * The days a data day may be, newest first: the 10 complete UTC days before
 * today (dataDayWindow's `before` - 1 down to its `from`).
 */
export function dataDayCandidates(now: Date = new Date()): string[] {
  const { before } = dataDayWindow(now);
  return windowDays(before, DATA_DAY_LOOKBACK_DAYS + 1).slice(1);
}

/**
 * The data day, as YYYY-MM-DD: the newest of the candidate days that has
 * rows in both the game file and the Twitch daily channel file. Null when
 * they share none, so a caller never ranks a window one of the files has
 * not reached. Not the earlier of the two newest days: the game file can
 * hold the 11th and the 13th while the channel file holds the 11th and the
 * 12th. Each EXISTS is an equality on (platform, date), the leading columns
 * of both tables' indexes.
 */
export async function loadDataDay(
  db: RawQueryClient,
  now: Date = new Date(),
): Promise<string | null> {
  const candidates = dataDayCandidates(now);
  const rows = await db.$queryRaw<{ day: Date | string | null }[]>`
    SELECT max(c.day) AS day
    FROM unnest(${candidates}::date[]) AS c(day)
    WHERE EXISTS (SELECT 1 FROM "ShGameDaily" g WHERE g.platform = ANY(${SH_GAME_FILE_PLATFORMS}::text[]) AND g.date = c.day)
      AND EXISTS (SELECT 1 FROM "ShChannelDaily" ch WHERE ch.platform = 'twitch' AND ch.date = c.day)`;
  const day = rows[0]?.day;
  if (day == null) return null;
  const time = new Date(day).getTime();
  return Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
}

export type CatalogGameDays =
  | { ok: true; days: string[] }
  | { ok: false; reason: string };

/**
 * The window of the game ranking for a data day, or why there is none. With
 * no data day the catalog check fails: it never ranks a window that ends on
 * a day only one of the files holds.
 */
export function catalogGameDays(dataDay: string | null): CatalogGameDays {
  if (!dataDay) {
    return {
      ok: false,
      reason:
        "no day both the game file and the Twitch daily channel file hold in the last 10 complete UTC days",
    };
  }
  return { ok: true, days: windowDays(dataDay) };
}

/** `count` days ending on `endDay`, both included, newest first. */
export function windowDays(endDay: string, count = WINDOW_DAYS): string[] {
  const end = Date.parse(`${endDay}T00:00:00Z`);
  if (
    Number.isNaN(end) ||
    new Date(end).toISOString().slice(0, 10) !== endDay
  ) {
    throw new Error("windowDays needs a YYYY-MM-DD day");
  }
  return Array.from({ length: count }, (_, i) =>
    new Date(end - i * 86_400_000).toISOString().slice(0, 10),
  );
}

/**
 * sum() of a bigint column comes back as a numeric (a Decimal object in
 * Prisma). Minutes stay exact integers; anything else is an error.
 */
export function exactMinutes(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (Number.isSafeInteger(value)) return BigInt(value);
  } else if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toFixed?: unknown }).toFixed === "function"
  ) {
    return BigInt((value as { toFixed(): string }).toFixed());
  }
  throw new Error("minutes watched is not an exact integer");
}

/**
 * Stream Hatchet's top games over `days`, biggest first. The rank of a game
 * is its place in the rows (1-based): the order is decided in SQL on exact
 * minutes, with the name as the tie-break, and never re-sorted here.
 *
 * YouTube's video categories (YOUTUBE_VIDEO_CATEGORIES) are left out on
 * YouTube rows only, and before the sum and the limit: YouTube's "Sports"
 * takes no place in the ranking and adds nothing to the Twitch and Kick
 * category of that name, which stays a candidate. The name is normalised as
 * normalizedGameNameSql (game-names.ts) does; for these ASCII names that is
 * equal to normalizePopularGameName.
 */
export async function loadTopGames(
  db: RawQueryClient,
  days: string[],
  limit = TOP_GAMES_LIMIT,
): Promise<TopGame[]> {
  const rows = await db.$queryRaw<{ gameName: string; minutes: unknown }[]>`
    SELECT "gameName", sum("minutesWatched") AS minutes
    FROM "ShGameDaily"
    WHERE date = ANY(${days}::date[]) AND "gameName" <> ''
      AND platform IN ('twitch', 'kick', 'yt', 'ytg', 'youtube')
      AND NOT (
        platform = ANY(${YOUTUBE_PLATFORM_CODES}::text[])
        AND lower(regexp_replace(btrim("gameName"), '\\s+', ' ', 'g')) = ANY(${[...YOUTUBE_VIDEO_CATEGORIES]}::text[])
      )
    GROUP BY "gameName"
    ORDER BY sum("minutesWatched") DESC, "gameName" COLLATE "C" ASC
    LIMIT ${limit}`;
  return rows.map((row) => ({
    gameName: row.gameName,
    minutes: exactMinutes(row.minutes),
  }));
}

/** Hours for a log line or a report. Never used to rank. */
export function displayHours(minutes: bigint): number {
  return Math.round(Number(minutes) / 60);
}

/**
 * The top games no catalog game resolves to, by the site's rule
 * (loadGameNameSources): a catalog name, a name Stream Hatchet's discovery
 * tied to a game, or an override whose slug is in the catalog. An override
 * whose slug is not in the catalog resolves to nothing on the site, so its
 * name stays a gap and the override is returned as unresolved. The names
 * resolve through the site's own index (indexGamesByName): a catalog name
 * wins over an alias, and an alias two games claim resolves to neither, so
 * it stays a gap, marked aliasConflict. No name is dropped here: YouTube's
 * video categories are left out by loadTopGames, on YouTube rows only.
 */
export function findGameGaps(input: {
  top: TopGame[];
  games: { id: string; name: string; slug: string }[];
  mappings: { gameId: string; platformGameName: string | null }[];
  /** Stream Hatchet name -> catalog slug. */
  overrides: Readonly<Record<string, string>>;
}): { gaps: GameGap[]; unresolvedOverrides: UnresolvedOverride[] } {
  const idBySlug = new Map(input.games.map((game) => [game.slug, game.id]));
  const aliases = input.mappings.flatMap((mapping) =>
    mapping.platformGameName
      ? [{ name: mapping.platformGameName, gameId: mapping.gameId }]
      : [],
  );
  const unresolvedOverrides: UnresolvedOverride[] = [];
  for (const [name, slug] of Object.entries(input.overrides)) {
    const gameId = idBySlug.get(slug);
    if (gameId) aliases.push({ name, gameId });
    else unresolvedOverrides.push({ name, slug });
  }
  const index = indexGamesByName(input.games, aliases);
  const claims = new Map<string, Set<string>>();
  for (const alias of aliases) {
    const key = normalizePopularGameName(alias.name);
    claims.set(key, (claims.get(key) ?? new Set<string>()).add(alias.gameId));
  }

  const gaps = input.top.flatMap((game, i) => {
    const key = normalizePopularGameName(game.gameName);
    if (index.has(key)) return [];
    return [
      {
        rank: i + 1,
        gameName: game.gameName,
        minutes: game.minutes,
        aliasConflict: (claims.get(key)?.size ?? 0) > 1,
      },
    ];
  });
  return { gaps, unresolvedOverrides };
}

const CONTENT_CATEGORY_KEYS: ReadonlySet<string> = new Set(
  Object.keys(NON_GAME_CATEGORIES).map(normalizePopularGameName),
);

/**
 * A category such as Kick's "Reaction" or "News & Politics" still ranks
 * on supported non-YouTube feeds. A same-name game does not establish
 * identity, so these gaps need manual review, never automatic creation.
 */
export function isContentCategory(name: string): boolean {
  const key = normalizePopularGameName(name);
  return CONTENT_CATEGORY_KEYS.has(key) || YOUTUBE_VIDEO_CATEGORIES.has(key);
}

/** A category as Twitch's Helix API returns it. */
export type TwitchCategory = {
  id: string;
  name: string;
  box_art_url: string;
  igdb_id: string;
};

/** What Twitch said about a Stream Hatchet name. */
export type TwitchIdentity =
  /** No credentials, no token or a failed request: nothing is known. */
  | { status: "not_validated"; reason: string }
  /** Helix answered; `entries` is its answer, possibly empty. */
  | { status: "validated"; entries: TwitchCategory[] };

export type CatalogGame = {
  name: string;
  slug: string;
  twitchGameId: string | null;
  igdbId: number | null;
};

export type CreateInput = {
  gameName: string;
  /** The slug the page would get. */
  slug: string;
  /**
   * Twitch's answer. Null only for a name Twitch is never asked about: an
   * unsafe name (nameProblem) or a content category (isContentCategory).
   */
  identity: TwitchIdentity | null;
  /** --force-create names this game. */
  force: boolean;
  /** The gap's aliasConflict (findGameGaps). */
  aliasConflict: boolean;
  catalog: CatalogGame[];
  /**
   * The slug of an override for this name that the catalog does not have
   * (findGameGaps' unresolvedOverrides), or null.
   */
  brokenOverrideSlug: string | null;
  /** Slugs and normalised names of the gaps before this one in the run. */
  batchSlugs: ReadonlySet<string>;
  batchNames: ReadonlySet<string>;
  /** Twitch and IGDB ids of the pages planned before this one in the run. */
  batchTwitchIds: ReadonlySet<string>;
  batchIgdbIds: ReadonlySet<number>;
};

export type SkipReason =
  | "invalid_name"
  | "content_category"
  | "identity_not_validated"
  | "alias_conflict"
  | "broken_override"
  | "no_match"
  | "ambiguous"
  | "holder"
  | "slug"
  | "duplicate"
  | "igdb";

const NAME_MAX = 160;
const SLUG_MAX = 100;

/**
 * Why a name from Stream Hatchet is not safe to look up, store or print, or
 * null. Checked on the name as sent. The reasons are fixed texts: the name
 * itself is never part of one.
 */
export function nameProblem(name: string): string | null {
  if (/[<>]/.test(name)) return "contains angle brackets";
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
    return "contains control or format characters";
  }
  if ([...name].length > NAME_MAX) return `longer than ${NAME_MAX} characters`;
  // GitHub Actions workflow commands, legacy and current.
  if (name.includes("::") || name.includes("##[")) {
    return "contains a workflow command sequence";
  }
  return null;
}

type Holder = { name: string; slug: string };

export type CreateDecision =
  | {
      action: "create";
      /** The Twitch category whose id and box art the page gets. */
      twitch: TwitchCategory | null;
      igdbId: number | null;
      /** The game that keeps the Twitch id, on a --force-create. */
      holder: Holder | null;
      detail: string;
    }
  | {
      action: "skip";
      reason: SkipReason;
      /** The catalog game in the way. */
      holder: Holder | null;
      detail: string;
    };

/**
 * Whether a gap gets a page. A page is created only for a safe name that
 * Twitch has exactly one category of, and only when nothing says the game
 * may already be in the catalog under another name: every doubt is a skip
 * with a reason, because a second page for one game splits its data and an
 * override fixes it in one line. A content category is a skip for manual
 * review, and so is a name without Twitch's answer: nothing is created
 * without a validated identity. `force` lifts the Twitch id holder skip and
 * nothing else.
 */
export function decideCreate(input: CreateInput): CreateDecision {
  const { gameName, slug, identity, catalog } = input;
  const key = normalizePopularGameName(gameName);
  const holderOf = (game: CatalogGame): Holder => ({
    name: game.name,
    slug: game.slug,
  });
  const skip = (
    reason: SkipReason,
    detail: string,
    holder: Holder | null = null,
  ): CreateDecision => ({ action: "skip", reason, holder, detail });

  const problem = nameProblem(gameName);
  if (problem) return skip("invalid_name", problem);

  if (isContentCategory(gameName)) {
    return skip(
      "content_category",
      "content category: manual review, no Twitch lookup",
    );
  }

  if (!identity || identity.status !== "validated") {
    return skip(
      "identity_not_validated",
      identity?.status === "not_validated"
        ? identity.reason
        : "Twitch was not asked about this name",
    );
  }

  if (input.aliasConflict) {
    return skip(
      "alias_conflict",
      "name is an alias of two games: manual review",
    );
  }

  if (slug.length > SLUG_MAX) {
    return skip("invalid_name", `slug longer than ${SLUG_MAX} characters`);
  }
  if (input.brokenOverrideSlug !== null && input.brokenOverrideSlug !== slug) {
    return skip(
      "broken_override",
      "Fix the override: the target slug is not in the catalog.",
    );
  }

  let twitch: TwitchCategory | null = null;
  let forcedOver: Holder | null = null;
  let detail: string;
  const matches = identity.entries.filter(
    (entry) => normalizePopularGameName(entry.name) === key,
  );
  const [match] = matches;
  if (!match) {
    return skip(
      "no_match",
      "no Twitch category of exactly that name: needs manual review",
    );
  }
  if (matches.length > 1) {
    return skip(
      "ambiguous",
      `${matches.length} Twitch categories of that name: pick one by hand`,
    );
  }
  const holder = catalog.find((game) => game.twitchGameId === match.id);
  if (holder && !input.force) {
    return skip(
      "holder",
      `Twitch id ${match.id} held by ${holder.slug}: needs an override, not a page`,
      holderOf(holder),
    );
  }
  if (holder) {
    forcedOver = holderOf(holder);
    detail = `Twitch id ${match.id} held by ${holder.slug}: forced, without the id`;
  } else {
    twitch = match;
    detail = `Twitch id ${match.id}`;
  }

  if (!slug) {
    return skip(
      "slug",
      "the name gives no slug: create the page by hand or add an override",
    );
  }
  const slugHolder = catalog.find((game) => game.slug === slug);
  if (slugHolder) {
    return skip(
      "slug",
      `slug held by ${slugHolder.slug}, probably an alias: add an override`,
      holderOf(slugHolder),
    );
  }
  if (input.batchSlugs.has(slug) || input.batchNames.has(key)) {
    return skip("duplicate", "same slug or name as an earlier gap in this run");
  }
  if (twitch && input.batchTwitchIds.has(twitch.id)) {
    return skip(
      "duplicate",
      `Twitch id ${twitch.id} already used by an earlier gap in this run`,
    );
  }

  const igdbId =
    twitch && /^\d+$/.test(twitch.igdb_id) && Number(twitch.igdb_id) > 0
      ? Number(twitch.igdb_id)
      : null;
  const igdbHolder =
    igdbId === null
      ? undefined
      : catalog.find((game) => game.igdbId === igdbId);
  if (igdbHolder) {
    return skip(
      "igdb",
      `IGDB id ${igdbId} held by ${igdbHolder.slug}: probably the same game, add an override`,
      holderOf(igdbHolder),
    );
  }
  if (igdbId !== null && input.batchIgdbIds.has(igdbId)) {
    return skip(
      "duplicate",
      `IGDB id ${igdbId} already used by an earlier gap in this run`,
    );
  }

  return { action: "create", twitch, igdbId, holder: forcedOver, detail };
}

/**
 * Twitch's app-token request. The secret travels in the form body: a URL
 * ends up in proxy and server logs.
 */
export function twitchTokenRequest(
  clientId: string,
  clientSecret: string,
): {
  url: string;
  init: { method: "POST"; headers: Record<string, string>; body: string };
} {
  return {
    url: "https://id.twitch.tv/oauth2/token",
    init: {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
      }).toString(),
    },
  };
}

const SAFE_CELL_MAX = 80;

/**
 * A name from outside (Stream Hatchet, Twitch) as text for a Markdown table
 * cell or list item: one line, no markup, at most 80 characters. Never a
 * GitHub Actions workflow command either: "##[" is broken up by the escapes
 * and so is "::", by escaping every colon that follows a colon.
 */
export function safeCell(text: string): string {
  const clean = text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...clean];
  const pieces = chars.map((char, i) =>
    /[\\`*_[\]<>|#]/.test(char) || (char === ":" && chars[i - 1] === ":")
      ? `\\${char}`
      : char,
  );
  const fits = (list: string[]) => list.join("").length <= SAFE_CELL_MAX;
  if (fits(pieces)) return pieces.join("");
  // Whole pieces only, so the cut never leaves a lone backslash.
  while (pieces.length > 0 && !fits([...pieces, "…"])) pieces.pop();
  return `${pieces.join("")}…`;
}

/**
 * An error as one line for a log or a report: its name, its code when it has
 * one, and the first line of its message, at most 200 characters. Never the
 * stack or the object itself. Credentials inside a URL, key=value secrets
 * and every value in `secrets` are blanked.
 */
export function safeErrorMessage(
  error: unknown,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const firstLine =
    message
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? "unknown error";
  const name = error instanceof Error ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  let text = `${name}${typeof code === "string" ? ` ${code}` : ""}: ${firstLine}`;
  for (const secret of secrets) {
    if (secret && secret.length >= 4)
      text = text.split(secret).join("[redacted]");
  }
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(
      /\b(client_secret|access_token|refresh_token|token|password|secret)=[^\s&]+/gi,
      "$1=[redacted]",
    )
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .slice(0, 200);
}

/** The flags of workers/check-site-parity.ts. */
export function parseParityArgs(argv: readonly string[]): { dryRun: boolean } {
  return { dryRun: argv.includes("--dry-run") };
}
