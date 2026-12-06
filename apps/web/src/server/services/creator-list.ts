import { Prisma, type Platform } from "@twitchmetrics/database";
import { db } from "@/server/db";
import { serializeBigInt } from "@/app/api/_lib/serialize";
import { buildMeta } from "@/app/api/_lib/pagination";
import { CACHE_TTL } from "@/server/services/cache";
import { cacheGetOrRefresh } from "@/server/services/cache-swr";
import {
  DISCOVERABLE_CREATOR_SQL,
  DISCOVERABLE_CREATOR_WHERE,
} from "@/server/services/creator-visibility";
import { isKnownGrowthRollup } from "@/server/services/creator-growth";
import { MAX_PLAUSIBLE_PCT_7D } from "@/server/services/trending";
import {
  getStreamingStatsBatch,
  emptyStreamingStats,
} from "@/server/services/creator-streaming-stats";
import { creatorSearchSql } from "@/server/services/creator-search";
import { platformFollowerCount } from "@/lib/platform-follower-count";
import {
  getViewershipRankedIds,
  hasViewershipData,
  isViewershipSort,
  type GameFilter,
} from "@/server/services/creator-ranking";

/**
 * The single implementation behind both /creators (server render) and
 * GET /api/creators (the client refetch that CreatorGrid issues on every
 * filter click).
 *
 * These two used to be separate copies of the same SQL and had drifted:
 * the API's trending subquery was missing both the MAX_PLAUSIBLE_PCT_7D
 * guard and the ORDER BY computedAt DESC, so the server-rendered trending
 * list and the list the client fetched a moment later were ranked
 * differently. The page's (correct) version is what survives here.
 *
 * The API path already cached its result in Redis; the page path did not
 * and re-ran the raw SQL on every request. Caching lives here now, so both
 * callers share one cache entry — which also means CreatorGrid's duplicate
 * fetch usually lands on a warm key instead of the database.
 *
 * Everything served here is public, anonymous data (listed, unmerged
 * profiles only), so a shared cache key carries no per-user state.
 */

export type CreatorListSort =
  | "followers"
  | "viewership"
  | "peak"
  | "trending"
  | "recent";

export type CreatorListParams = {
  page: number;
  limit: number;
  sort: CreatorListSort;
  platform: Platform | null;
  /** Already resolved against the Game table; unknown slugs arrive as null. */
  game: GameFilter | null;
  query: string | null;
  view: "grid" | "list";
};

export type CreatorListItem = {
  id: string;
  displayName: string;
  slug: string;
  avatarUrl: string | null;
  primaryPlatform: Platform;
  totalFollowers: string;
  displayFollowers: string;
  state: string;
  snapshotTier: string;
  platformAccounts: Array<{
    platform: Platform;
    platformUsername: string;
    followerCount: string;
  }>;
  growthRollup: {
    delta7d: string;
    pct7d: number;
    trendDirection: string;
  } | null;
  /** ISO time of the last stream, for "Not live this week" on the card. */
  lastStreamAt: string | null;
  airTimeSeconds?: number | null;
  avgAirTimeSeconds?: number | null;
  peakViewers?: number | null;
  avgViewers?: number | null;
};

export type CreatorListResult = {
  data: CreatorListItem[];
  meta: ReturnType<typeof buildMeta>;
};

type CreatorIdRow = { id: string };
type TotalRow = { total: bigint };

/**
 * Deepest offset the list will serve. 500 pages of 32 is far past anything a
 * human pages to; beyond it every request pays a ~1 s offset scan (offset
 * 12,000 measured at 1.0 s on prod) and 18.5k pages exist for crawlers to
 * walk. Capping the OFFSET rather than the page number keeps the limit honest
 * for /api/creators, which accepts limit up to 100.
 */
export const MAX_LIST_OFFSET = 16_000;

/** Thrown when a request asks for a page past MAX_LIST_OFFSET. */
export class ListOffsetOutOfRangeError extends Error {
  constructor(readonly maxPage: number) {
    super(`Page out of range (max ${maxPage})`);
    this.name = "ListOffsetOutOfRangeError";
  }
}

export function maxListPage(limit: number): number {
  return Math.max(1, Math.floor(MAX_LIST_OFFSET / Math.max(1, limit)));
}

/**
 * Cache key. `game` is the resolved slug rather than the raw ?game= value so
 * unknown/garbage slugs (already normalised to null) cannot spray distinct
 * keys into Redis. `view` splits list/grid because list responses carry the
 * extra streaming-stat fields.
 */
/**
 * buildMeta, with totalPages clamped to the servable range — CreatorGrid
 * renders links up to totalPages and would otherwise point at pages that now
 * 404 (see MAX_LIST_OFFSET).
 */
function cappedMeta(total: number, page: number, limit: number) {
  const meta = buildMeta(total, page, limit);
  const totalPages = Math.min(meta.totalPages, maxListPage(limit));
  return { ...meta, totalPages, hasMore: meta.hasMore && page < totalPages };
}

function cacheKeyFor(params: CreatorListParams): string {
  return [
    // v9 (2026-12-06): platform-tab counts include other channels; stored
    // v8 lists would serve the old card figure for up to a day.
    "creators:list:v9",
    `p${params.page}`,
    `l${params.limit}`,
    `s${params.sort}`,
    `q${params.query ?? ""}`,
    `pl${params.platform ?? ""}`,
    `g${params.game?.slug ?? ""}`,
    `v${params.view}`,
  ].join(":");
}

// Platform filtering joins PlatformAccount (unique on creatorProfileId +
// platform, so no row fanout) so ranking can use that platform's own count
// instead of the cross-platform total.
function buildPlatformJoin(platform: Platform | null): Prisma.Sql {
  if (!platform) return Prisma.empty;
  return Prisma.sql`
    JOIN "PlatformAccount" pa
      ON pa."creatorProfileId" = cp.id
     AND pa.platform = ${platform}::"Platform"
  `;
}

function buildWhereClause(
  query: string | null,
  game: GameFilter | null,
  extra: Prisma.Sql[] = [],
) {
  const conditions: Prisma.Sql[] = [DISCOVERABLE_CREATOR_SQL, ...extra];

  if (query) {
    conditions.push(creatorSearchSql(query).matches);
  }

  if (game) {
    conditions.push(Prisma.sql`cp."primaryGameSlug" = ${game.slug}`);
  }

  return Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}`;
}

function getOrderClause(
  sort: CreatorListSort,
  platform: Platform | null,
): Prisma.Sql {
  // YouTube stores audience size in subscriberCount, others in followerCount.
  // The COALESCE + DESC NULLS LAST shape here is what
  // PlatformAccount_platform_audience_idx is built to match — changing
  // either side of that pair reintroduces a 578k-row seq scan.
  const platformFollowersSql = Prisma.sql`COALESCE(pa."followerCount", pa."subscriberCount")`;

  if (sort === "trending") {
    return Prisma.sql`
      ORDER BY COALESCE(
        (
          SELECT cgr."delta7d"
          FROM "CreatorGrowthRollup" cgr
          WHERE cgr."creatorProfileId" = cp.id
            AND cgr.platform = ${platform ? Prisma.sql`${platform}::"Platform"` : Prisma.sql`cp."primaryPlatform"`}
            AND (cgr."pct7d" IS NULL OR cgr."pct7d" <= ${MAX_PLAUSIBLE_PCT_7D})
          ORDER BY cgr."computedAt" DESC
          LIMIT 1
        ),
        0
      ) DESC, ${platform ? Prisma.sql`${platformFollowersSql} DESC NULLS LAST` : Prisma.sql`cp."totalFollowers" DESC`}
    `;
  }

  if (sort === "recent") {
    return Prisma.sql`ORDER BY cp."createdAt" DESC`;
  }

  return platform
    ? Prisma.sql`ORDER BY ${platformFollowersSql} DESC NULLS LAST, cp."totalFollowers" DESC`
    : Prisma.sql`ORDER BY cp."totalFollowers" DESC`;
}

/**
 * The trending page without sorting every listed creator.
 *
 * getOrderClause("trending") scores each listed creator (about 920k) with a
 * subquery and sorts them all: 3-3.5 s on prod. Only the ~49k creators with
 * a growth row can score anything but 0, so the same order is read in three
 * bands instead:
 *   1. growth above 0, from CreatorGrowthRollup in delta7d order;
 *   2. everyone scoring 0 (no growth row, an unknown or implausible one, or
 *      a flat week), in followers order, which the list indexes serve;
 *   3. negative growth: last, behind hundreds of thousands of rows in band
 *      2, so in practice only a filtered list reaches it.
 * Returns null when the page reaches band 3, or lies deeper than
 * TRENDING_BANDS_MAX_OFFSET; the caller then runs the full sort.
 * CreatorGrowthRollup holds one row per (creator, platform), so the
 * subquery's "latest row" is that row.
 */
// Reading a band costs one profile lookup per row before the page. Up to
// here that is milliseconds; at offset 10,000 it measured 11 s when the
// rows were not in memory, against 3 s for the full sort.
const TRENDING_BANDS_MAX_OFFSET = 3_200;

async function queryTrendingIds(opts: {
  platform: Platform | null;
  query: string | null;
  game: GameFilter | null;
  limit: number;
  skip: number;
}): Promise<CreatorIdRow[] | null> {
  const { platform, query, game, limit, skip } = opts;
  if (skip + limit > TRENDING_BANDS_MAX_OFFSET) return null;
  const joinClause = buildPlatformJoin(platform);
  const rollupPlatform = platform
    ? Prisma.sql`${platform}::"Platform"`
    : Prisma.sql`cp."primaryPlatform"`;
  const plausible = Prisma.sql`(cgr."pct7d" IS NULL OR cgr."pct7d" <= ${MAX_PLAUSIBLE_PCT_7D})`;
  const followersOrder = platform
    ? Prisma.sql`COALESCE(pa."followerCount", pa."subscriberCount") DESC NULLS LAST`
    : Prisma.sql`cp."totalFollowers" DESC`;

  const risingFrom = Prisma.sql`
    FROM "CreatorGrowthRollup" cgr
    JOIN "CreatorProfile" cp ON cp.id = cgr."creatorProfileId"
    ${joinClause}
    ${buildWhereClause(query, game, [
      Prisma.sql`cgr.platform = ${rollupPlatform}`,
      Prisma.sql`cgr."delta7d" > 0`,
      plausible,
    ])}
  `;
  const rising = await db.$queryRaw<CreatorIdRow[]>(Prisma.sql`
    SELECT cp.id
    ${risingFrom}
    ORDER BY cgr."delta7d" DESC, ${followersOrder}
    LIMIT ${limit}
    OFFSET ${skip}
  `);
  if (rising.length === limit) return rising;

  // How many rows of band 1 lie before this page. A partly filled page says
  // so itself; an empty one past the first page needs the count.
  let risingTotal = skip + rising.length;
  if (rising.length === 0 && skip > 0) {
    const rows = await db.$queryRaw<TotalRow[]>(Prisma.sql`
      SELECT COUNT(*)::bigint AS total
      ${risingFrom}
    `);
    risingTotal = Number(rows[0]?.total ?? 0n);
  }

  const need = limit - rising.length;
  const flat = await db.$queryRaw<CreatorIdRow[]>(Prisma.sql`
    SELECT cp.id
    FROM "CreatorProfile" cp
    ${joinClause}
    ${buildWhereClause(query, game, [
      Prisma.sql`NOT EXISTS (
        SELECT 1 FROM "CreatorGrowthRollup" cgr
        WHERE cgr."creatorProfileId" = cp.id
          AND cgr.platform = ${rollupPlatform}
          AND cgr."delta7d" <> 0
          AND ${plausible}
      )`,
    ])}
    ORDER BY ${followersOrder}
    LIMIT ${need}
    OFFSET ${Math.max(0, skip - risingTotal)}
  `);
  // Band 2 ran out inside this page: the rest is band 3.
  if (flat.length < need) return null;
  return [...rising, ...flat];
}

/**
 * Viewership/peak rank from Stream Hatchet daily rollups. Platforms without
 * stream data (instagram/tiktok/x) have no viewership ranking, and the
 * ranked candidate set ignores free text, so both cases fall back to the
 * followers ordering.
 */
function resolveEffectiveSort(params: CreatorListParams): {
  sort: CreatorListSort;
  useViewershipRanking: boolean;
} {
  const useViewershipRanking =
    isViewershipSort(params.sort) &&
    hasViewershipData(params.platform) &&
    !params.query;

  if (useViewershipRanking) {
    return { sort: params.sort, useViewershipRanking: true };
  }

  return {
    sort: isViewershipSort(params.sort) ? "followers" : params.sort,
    useViewershipRanking: false,
  };
}

export async function listPublicCreators(
  params: CreatorListParams,
): Promise<CreatorListResult> {
  if ((params.page - 1) * params.limit >= MAX_LIST_OFFSET) {
    throw new ListOffsetOutOfRangeError(maxListPage(params.limit));
  }

  return cacheGetOrRefresh(
    cacheKeyFor(params),
    {
      freshSeconds: CACHE_TTL.CREATOR_LIST,
      keepSeconds: keepsStaleCopy(params)
        ? CACHE_TTL.CREATOR_LIST_STALE
        : CACHE_TTL.CREATOR_LIST,
    },
    () => queryPublicCreators(params),
  );
}

/**
 * Which lists keep a copy to serve while they are recomputed (see
 * cacheGetOrRefresh). The viewership, trending and list-view queries take
 * seconds when the database has to read from disk, and the 2-minute cache
 * made the next visitor wait for them. Limited to the pages people open
 * (first pages, no free text), so the copies kept in Redis stay a bounded
 * set; everything else expires after 2 minutes as before.
 */
function keepsStaleCopy(params: CreatorListParams): boolean {
  if (params.query || params.limit > 48) return false;
  return params.game ? params.page === 1 : params.page <= 3;
}

async function queryPublicCreators(
  params: CreatorListParams,
): Promise<CreatorListResult> {
  const { page, limit, platform, game, query, view } = params;
  const skip = (page - 1) * limit;
  const { sort, useViewershipRanking } = resolveEffectiveSort(params);

  const joinClause = buildPlatformJoin(platform);
  const whereClause = buildWhereClause(query, game);

  /**
   * The unfiltered COUNT(*) over 593k listed rows takes ~3.5 s and used to run
   * on every CREATOR_LIST miss (key space = page × sort × platform × game ×
   * query × view), so most non-first-page loads paid it. It only depends on
   * the platform filter, and the catalog changes weekly, so cache it for an
   * hour under its own key. Free-text and game-filtered counts stay inline:
   * those are index-bounded and their key space is unbounded.
   */
  const totalIsCacheable = !query && !game;
  const totalCacheKey = `creators:total:v2:${platform ?? "all"}`;

  const countRows = async (): Promise<number> => {
    const rows = await db.$queryRaw<TotalRow[]>(Prisma.sql`
      SELECT COUNT(*)::bigint AS total
      FROM "CreatorProfile" cp
      ${joinClause}
      ${whereClause}
    `);
    // A plain number — Upstash cannot serialize a bigint.
    return Number(rows[0]?.total ?? 0n);
  };

  // A platform count reads both tables in full (1-5 s on prod). Past the
  // hour the stored count is still served, and recounted after the response.
  const resolveTotal = (): Promise<number> =>
    totalIsCacheable
      ? cacheGetOrRefresh(
          totalCacheKey,
          {
            freshSeconds: CACHE_TTL.CREATOR_TOTAL,
            keepSeconds: CACHE_TTL.CREATOR_TOTAL_STALE,
          },
          countRows,
        )
      : countRows();

  const queryOrderedIds = async (): Promise<CreatorIdRow[]> => {
    if (sort === "trending") {
      const rows = await queryTrendingIds({
        platform,
        query,
        game,
        limit,
        skip,
      });
      if (rows) return rows;
    }
    return db.$queryRaw<CreatorIdRow[]>(Prisma.sql`
      SELECT cp.id
      FROM "CreatorProfile" cp
      ${joinClause}
      ${whereClause}
      ${getOrderClause(sort, platform)}
      LIMIT ${limit}
      OFFSET ${skip}
    `);
  };

  const [idRows, total] = await Promise.all([
    useViewershipRanking && isViewershipSort(sort)
      ? getViewershipRankedIds({
          sort,
          platform: platform ?? undefined,
          gameId: game?.id ?? null,
          take: limit,
          skip,
        }).then((ids) => ids.map((id) => ({ id })))
      : queryOrderedIds(),
    resolveTotal(),
  ]);

  const ids = idRows.map((row) => row.id);

  if (!ids.length) {
    return { data: [], meta: cappedMeta(total, page, limit) };
  }

  const creators = await db.creatorProfile.findMany({
    where: { ...DISCOVERABLE_CREATOR_WHERE, id: { in: ids } },
    select: {
      id: true,
      displayName: true,
      slug: true,
      avatarUrl: true,
      primaryPlatform: true,
      totalFollowers: true,
      state: true,
      snapshotTier: true,
      lastStreamAt: true,
      platformAccounts: {
        select: {
          platform: true,
          platformUsername: true,
          followerCount: true,
          otherChannelsFollowerCount: true,
          subscriberCount: true,
        },
      },
      growthRollups: {
        orderBy: { computedAt: "desc" },
        select: {
          platform: true,
          delta7d: true,
          pct7d: true,
          trendDirection: true,
        },
      },
    },
  });

  const creatorById = new Map(creators.map((creator) => [creator.id, creator]));
  const data = ids
    .map((id) => creatorById.get(id))
    .filter((creator): creator is NonNullable<typeof creator> =>
      Boolean(creator),
    )
    .map((creator): CreatorListItem => {
      // On a platform tab, trend and follower count both come from that
      // platform (matching the sort); no cross-platform fallback.
      const rollupRow = platform
        ? (creator.growthRollups.find(
            (rollup) => rollup.platform === platform,
          ) ?? null)
        : (creator.growthRollups.find(
            (rollup) => rollup.platform === creator.primaryPlatform,
          ) ??
          creator.growthRollups[0] ??
          null);
      // Null delta7d means "no comparison snapshot" — treat as no rollup so
      // the UI renders missing data instead of a fake flat 0 trend.
      const growthRollup =
        rollupRow && isKnownGrowthRollup(rollupRow) ? rollupRow : null;

      const platformAccount = platform
        ? creator.platformAccounts.find(
            (account) => account.platform === platform,
          )
        : undefined;
      // Same figure as the header cell: the channel plus the creator's other
      // channels on the platform, as BI adds them. The card used to show the
      // channel alone, so 16,273 creators read lower on their platform tab
      // than on their page (2026-12-05: kaicenat, westcol, theburntpeanut).
      // The tab's order still follows the channel alone: that is what
      // PlatformAccount_platform_audience_idx sorts by (see getOrderClause).
      const displayFollowers = platformAccount
        ? (platformFollowerCount(platformAccount) ??
          platformAccount.subscriberCount ??
          0n)
        : creator.totalFollowers;

      return {
        id: creator.id,
        displayName: creator.displayName,
        slug: creator.slug,
        avatarUrl: creator.avatarUrl,
        primaryPlatform: creator.primaryPlatform,
        totalFollowers: creator.totalFollowers.toString(),
        displayFollowers: displayFollowers.toString(),
        state: creator.state,
        snapshotTier: creator.snapshotTier,
        lastStreamAt: creator.lastStreamAt?.toISOString() ?? null,
        platformAccounts: creator.platformAccounts.map((account) => ({
          platform: account.platform,
          platformUsername: account.platformUsername,
          followerCount: account.followerCount?.toString() ?? "0",
        })),
        growthRollup: growthRollup
          ? {
              delta7d: growthRollup.delta7d.toString(),
              pct7d: growthRollup.pct7d,
              trendDirection: growthRollup.trendDirection,
            }
          : null,
      };
    });

  if (view === "list") {
    const statsById = await getStreamingStatsBatch(ids, { platform });
    for (const row of data) {
      const stats = statsById.get(row.id) ?? emptyStreamingStats();
      Object.assign(row, stats);
    }
  }

  return serializeBigInt({ data, meta: cappedMeta(total, page, limit) });
}
