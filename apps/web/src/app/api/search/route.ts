import { NextResponse } from "next/server";
import { Prisma } from "@twitchmetrics/database";
import { db } from "@/server/db";
import { serializeBigInt } from "@/app/api/_lib/serialize";
import { rateLimitOrResponse } from "@/app/api/_lib/rateLimit";
import { CACHE_TTL } from "@/server/services/cache";
import { cacheGetOrRefresh } from "@/server/services/cache-swr";
import {
  getSearchScopes,
  normalizeSearchType,
  type SearchType,
} from "@/lib/search";
import { LOOKUP_CREATOR_SQL } from "@/server/services/creator-visibility";
import { creatorSearchSql, escapeLike } from "@/server/services/creator-search";

type CreatorSearchRow = {
  id: string;
  displayName: string;
  slug: string;
  avatarUrl: string | null;
  totalFollowers: bigint;
  relevance: number;
};

type GameSearchRow = {
  id: string;
  name: string;
  slug: string;
  coverImageUrl: string | null;
  currentViewers: number;
  relevance: number;
};

export async function GET(request: Request) {
  const rateLimited = await rateLimitOrResponse(request, "search", {
    limit: 60,
    window: "60 s",
  });
  if (rateLimited) return rateLimited;

  const { searchParams } = new URL(request.url);
  const query = searchParams.get("q")?.trim().slice(0, 100);
  const requestedType = searchParams.get("type");
  const type = normalizeSearchType(requestedType);

  if (!query) {
    return NextResponse.json(
      {
        data: { creators: [], games: [] },
        meta: {},
        error: "Search query 'q' is required",
      },
      { status: 400 },
    );
  }

  if (requestedType !== null && requestedType !== type) {
    return NextResponse.json(
      {
        data: { creators: [], games: [] },
        meta: {},
        error: "Invalid type. Use all, creators, or games",
      },
      { status: 400 },
    );
  }

  const scopes = getSearchScopes(type);

  // The database matches are served from their stored copy and recomputed
  // after the response once 2 minutes old (see cacheGetOrRefresh): the
  // search box asks for every prefix typed, and an uncached lookup takes
  // 0.5-6 s. Stored already serialized: Upstash cannot hold a bigint.
  const { creators, games } = await cacheGetOrRefresh(
    `search:v6:${type}:${query.toLowerCase()}`,
    {
      freshSeconds: CACHE_TTL.SEARCH_RESULTS,
      keepSeconds:
        query.length <= 40
          ? CACHE_TTL.SEARCH_RESULTS_STALE
          : CACHE_TTL.SEARCH_RESULTS,
    },
    async () => serializeBigInt(await queryMatches(query, type)),
  );

  // Fallback: if no DB creator matches and the user was looking for creators,
  // surface live Twitch results so the UI can show "not tracked yet" suggestions.
  type UntrackedCreator = {
    platformUserId: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    isLive: boolean | null;
  };
  // Twitch's answer keeps its plain 2-minute cache: it carries live status.
  const untrackedCreators: UntrackedCreator[] =
    scopes.creators && creators.length === 0 && query.length >= 2
      ? await cacheGetOrRefresh(
          `search:untracked:v1:${query.toLowerCase()}`,
          {
            freshSeconds: CACHE_TTL.SEARCH_RESULTS,
            keepSeconds: CACHE_TTL.SEARCH_RESULTS,
          },
          async () => {
            try {
              const { twitchAdapter } =
                await import("@/server/adapters/twitch");
              const results = await twitchAdapter.search(query, 5);
              return results.map((r) => ({
                platformUserId: r.platformUserId,
                username: r.platformUsername,
                displayName: r.platformDisplayName,
                avatarUrl: r.platformAvatarUrl,
                isLive: r.isLive,
              }));
            } catch {
              // Non-blocking — untracked fallback is a nice-to-have
              return [];
            }
          },
        )
      : [];

  const response = serializeBigInt({
    data: {
      creators,
      games,
      untrackedCreators,
    },
    meta: {
      query,
      totalResults: creators.length + games.length,
    },
  });

  return NextResponse.json(response);
}

async function queryMatches(query: string, type: SearchType) {
  const scopes = getSearchScopes(type);
  const creatorSearch = creatorSearchSql(query);

  const creatorsPromise = !scopes.creators
    ? Promise.resolve<CreatorSearchRow[]>([])
    : db.$queryRaw<CreatorSearchRow[]>(Prisma.sql`
          SELECT
            cp.id,
            cp."displayName",
            cp.slug,
            cp."avatarUrl",
            cp."totalFollowers",
            ${creatorSearch.relevance} AS relevance
          FROM "CreatorProfile" cp
          WHERE ${LOOKUP_CREATOR_SQL}
            AND ${creatorSearch.matches}
          ORDER BY ${creatorSearch.orderBy}
          LIMIT 10
        `);

  const gamesPromise = !scopes.games
    ? Promise.resolve<GameSearchRow[]>([])
    : db.$queryRaw<GameSearchRow[]>(Prisma.sql`
          SELECT
            g.id,
            g.name,
            g.slug,
            g."coverImageUrl",
            g."currentViewers",
            similarity(g."searchText", ${query}) AS relevance
          FROM "Game" g
          WHERE g."searchText" % ${query}
             OR g."searchText" ILIKE '%' || ${escapeLike(query)} || '%'
          ORDER BY relevance DESC, g."currentViewers" DESC
          LIMIT 10
        `);

  const [creators, games] = await Promise.all([creatorsPromise, gamesPromise]);
  return { creators, games };
}
