/**
 * Old twitchmetrics.net (Rails) URLs that need no database to map.
 *
 * Pure and edge-safe: the middleware answers these before anything else, so
 * an old URL reaches its final page in one redirect. The database-backed
 * shapes (/c/<id>-<login>, /g/<id>-<slug>, /channels/<list>) are route
 * handlers under app/(legacy)/ and use the helpers at the end of this file.
 */
import { SITE_URL } from "@/lib/constants/seo";
import { TALENT_MANAGERS_ENABLED } from "@/lib/features";
import {
  categoryRankingPath,
  gameRankingPath,
  rankingPath,
} from "@/lib/rankings";

/** Hosts whose every request moves to SITE_URL. Comma-separated override. */
const DEFAULT_LEGACY_HOSTS = "twitchmetrics.net,www.twitchmetrics.net";

function parseHosts(value: string | undefined): Set<string> {
  return new Set(
    (value || DEFAULT_LEGACY_HOSTS)
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

function bareHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, "");
}

/**
 * Whether a request host is an old domain. The site's own host never is,
 * whatever the list says: that would redirect the site to itself for ever.
 */
export function isLegacyHost(
  host: string | null | undefined,
  hosts: Set<string> = parseHosts(process.env.LEGACY_HOSTS),
  siteUrl: string = SITE_URL,
): boolean {
  if (!host) return false;
  const name = bareHost(host);
  if (name === bareHost(new URL(siteUrl).host)) return false;
  return hosts.has(name);
}

/** "/key-campaigns/" and "/key-campaigns" are the same old page. */
export function stripTrailingSlash(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") || "/" : pathname;
}

export type LegacyMatch =
  | { kind: "redirect"; to: string }
  | { kind: "gone"; subject: string };

const redirect = (to: string): LegacyMatch => ({ kind: "redirect", to });
const gone = (subject: string): LegacyMatch => ({ kind: "gone", subject });

/** Old sales pages have no equivalent; the contact page is the closest. */
const CONTACT = "/contact";

/**
 * One old path, one new page. The old query string is never carried over:
 * the old filters (?lang=, ?game=, ?country=, ?page=) do not exist here.
 * "Most Popular" on the old site ranked by average viewers.
 */
const EXACT: Record<string, string> = {
  // Game lists
  "/games": "/browse",
  "/games/viewership": categoryRankingPath("most-watched"),
  "/games/peak": categoryRankingPath("most-watched"),
  "/games/popularity": categoryRankingPath("most-watched"),
  "/games/played": categoryRankingPath("most-streamed"),
  // Platform overviews: live totals and the top live channels
  "/overviews/twitch": rankingPath("twitch", "most-watched"),
  "/overviews/kick": rankingPath("kick", "most-watched"),
  // Kick lists
  "/kick_channels": "/creators?platform=kick",
  "/kick_channels/viewership": rankingPath("kick", "most-watched"),
  "/kick_channels/peak": rankingPath("kick", "peak-viewers"),
  "/kick_channels/popularity": rankingPath("kick", "average-viewers"),
  // YouTube lists
  "/youtube_channels": "/creators?platform=youtube",
  "/youtube_channels/viewership": rankingPath("youtube", "most-watched"),
  "/youtube_channels/subscriber": rankingPath("youtube", "most-followed"),
  "/youtube_channels/peak": rankingPath("youtube", "peak-viewers"),
  "/youtube_channels/popularity": rankingPath("youtube", "average-viewers"),
  // Account pages
  "/auth/signin": "/login",
  "/auth/sign_up": "/register",
  "/faq": "/about",
  // Sales pages: no Google traffic, but linked from other sites
  "/pro": "/",
  "/creator-management": TALENT_MANAGERS_ENABLED
    ? "/solutions/talent-managers"
    : CONTACT,
  "/request-a-demo": CONTACT,
  "/key-campaigns": CONTACT,
  "/reporting-for-campaigns": CONTACT,
  "/influencer-marketing-feature": CONTACT,
  "/analytics-and-data-feeds": CONTACT,
  // The old API sales page. Exact path only: /api/* are this app's routes.
  "/api": CONTACT,
};

/**
 * The new page for an old path, "gone" for page types that were retired, or
 * null when the path is not one of these. `pathname` may end in a slash.
 */
export function resolveStaticLegacy(
  pathname: string,
  searchParams: URLSearchParams,
): LegacyMatch | null {
  const path = stripTrailingSlash(pathname);

  const exact = EXACT[path];
  if (exact) return redirect(exact);

  // Any other list name: the platform's channel directory.
  if (path.startsWith("/games/")) return redirect("/browse");
  if (path.startsWith("/kick_channels/")) {
    return redirect("/creators?platform=kick");
  }
  if (path.startsWith("/youtube_channels/")) {
    return redirect("/creators?platform=youtube");
  }
  if (path.startsWith("/auth/password/") || path === "/auth/password") {
    return redirect("/forgot-password");
  }

  // The old search had one page per type; the search here covers both.
  if (path === "/search/channel" || path === "/search/game") {
    const query = searchParams.get("q")?.trim();
    return redirect(
      query ? `/search?${new URLSearchParams({ q: query })}` : "/search",
    );
  }

  // Emotes and subscriber counts are not part of this site.
  if (path === "/emotes" || path.startsWith("/emotes/")) {
    return gone("The emote gallery");
  }
  if (path.startsWith("/e/")) return gone("This emote page");
  if (path === "/subscribers" || path.startsWith("/subscribers/")) {
    return gone("The subscriber ranking");
  }

  return null;
}

/** Paths the route handlers under app/(legacy)/ answer from the database. */
export function isDatabaseLegacyPath(pathname: string): boolean {
  return (
    pathname.startsWith("/c/") ||
    pathname.startsWith("/g/") ||
    pathname.startsWith("/channels/")
  );
}

/**
 * Old /channels/<list> pages (Twitch only) and the Twitch ranking each one
 * was. The last three are older aliases, kept for long-lived backlinks.
 */
type LegacyChannelMetric =
  | "viewership"
  | "follower"
  | "growth"
  | "peak"
  | "popularity";

const CHANNEL_LIST_METRIC: Record<string, LegacyChannelMetric> = {
  viewership: "viewership",
  follower: "follower",
  growth: "growth",
  peak: "peak",
  popularity: "popularity",
  most_watched: "viewership",
  most_followed: "follower",
  fastest_growing: "growth",
};

const CHANNEL_METRIC_RANKING: Record<LegacyChannelMetric, string> = {
  viewership: rankingPath("twitch", "most-watched"),
  follower: rankingPath("twitch", "most-followed"),
  growth: rankingPath("twitch", "fastest-growing"),
  peak: rankingPath("twitch", "peak-viewers"),
  popularity: rankingPath("twitch", "average-viewers"),
};

/**
 * The /creators sort that answers each old metric for one game. The list has
 * no average-viewers sort, so "popularity" lands on most watched, the
 * closest. `null` is the default sort (followers), left out of the URL.
 */
const CHANNEL_METRIC_GAME_SORT: Record<LegacyChannelMetric, string | null> = {
  viewership: "viewership",
  follower: null,
  growth: "trending",
  peak: "peak",
  popularity: "viewership",
};

/**
 * Where an old /channels/<list>[?game=] page lives now, or null for a list
 * name the old site never had.
 *
 * With a game, the metric is kept: most watched goes to the game's ranking
 * when one is published (only the most watched games have one), everything
 * else to the Twitch channel list for that game with the matching sort.
 * Parameters are written in the order /creators puts in its canonical URL.
 */
export function legacyChannelListTarget(
  list: string,
  game: { slug: string; hasRanking: boolean } | null,
): string | null {
  const metric = CHANNEL_LIST_METRIC[list];
  if (!metric) return null;
  if (!game) return CHANNEL_METRIC_RANKING[metric];

  if (metric === "viewership" && game.hasRanking) {
    return gameRankingPath(game.slug);
  }
  const params = new URLSearchParams({ platform: "twitch" });
  const sort = CHANNEL_METRIC_GAME_SORT[metric];
  if (sort) params.set("sort", sort);
  params.set("game", game.slug);
  return `/creators?${params}`;
}

/**
 * Old game ids whose game has a different id today. Twitch replaced
 * "Overwatch" (488552) with "Overwatch 2"; the old page's visitors want the
 * current one.
 */
export const LEGACY_GAME_ID_SLUG: Record<string, string> = {
  "488552": "overwatch-2",
};

/** Standard cache policy for legacy answers: the CDN absorbs repeat crawls. */
export const LEGACY_REDIRECT_CACHE_CONTROL =
  "public, s-maxage=86400, stale-while-revalidate=604800";
