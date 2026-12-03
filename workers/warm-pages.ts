/**
 * Warm the page cache after a deploy.
 *
 * Every deploy empties Vercel's page cache, so the first visitor to each
 * creator, game and ranking page waits for it to be built (a game page:
 * 1.2-2.4 s on 2026-12-02). This asks for the most visited pages once, so
 * that build is paid here instead. A page stays cached after that: when it
 * goes stale, Next serves the stored copy and rebuilds it behind the
 * response.
 *
 *   pnpm warm                         # production, 200 games, 300 creators
 *   pnpm warm --games 500 --creators 1000
 *   pnpm warm --base https://twitchmetrics-staging.vercel.app
 *
 * While the site password is on, pass it in the environment (it is never
 * written anywhere):  SITE_PASSWORD=... pnpm warm
 */
import { prisma } from "@twitchmetrics/database";
import {
  CATEGORY_METRICS,
  allCreatorRankings,
  categoryRankingPath,
  rankingPath,
} from "../apps/web/src/lib/rankings";

const args = process.argv.slice(2);
function option(name: string, fallback: string): string {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1]! : fallback;
}

const BASE = option("base", "https://twitchmetrics.vercel.app").replace(
  /\/$/,
  "",
);
const GAMES = Number(option("games", "200"));
const CREATORS = Number(option("creators", "300"));
// A cold page takes a few database connections; 4 at a time stays well
// inside the pool the site's own visitors share.
const CONCURRENCY = Number(option("concurrency", "4"));
const SLOW_MS = 1500;

const headers: Record<string, string> = { "user-agent": "page-warmer" };
if (process.env.SITE_PASSWORD) {
  headers.authorization = `Basic ${Buffer.from(`warm:${process.env.SITE_PASSWORD}`).toString("base64")}`;
}

type Result = { path: string; status: number; ms: number; cache: string };

async function warm(path: string): Promise<Result> {
  const started = performance.now();
  try {
    const response = await fetch(`${BASE}${path}`, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
    await response.arrayBuffer();
    return {
      path,
      status: response.status,
      ms: Math.round(performance.now() - started),
      cache: response.headers.get("x-vercel-cache") ?? "-",
    };
  } catch {
    return {
      path,
      status: 0,
      ms: Math.round(performance.now() - started),
      cache: "-",
    };
  }
}

async function main() {
  const [games, creators] = await Promise.all([
    prisma.game.findMany({
      orderBy: { currentViewers: "desc" },
      take: GAMES,
      select: { slug: true },
    }),
    prisma.creatorProfile.findMany({
      where: { listed: true, mergedIntoId: null },
      orderBy: { totalFollowers: "desc" },
      take: CREATORS,
      select: { slug: true },
    }),
  ]);

  const paths = [
    "/",
    "/creators",
    "/browse",
    "/rankings",
    ...allCreatorRankings().map(({ scope, metric }) =>
      rankingPath(scope, metric),
    ),
    ...CATEGORY_METRICS.map((metric) => categoryRankingPath(metric)),
    ...games.map((game) => `/game/${game.slug}`),
    ...creators.map((creator) => `/creator/${creator.slug}`),
  ];

  const first = await warm("/");
  if (first.status === 401) {
    console.error(
      "The site asked for its password. Run again as: SITE_PASSWORD=... pnpm warm",
    );
    process.exitCode = 1;
    return;
  }

  console.log(`Warming ${paths.length} pages on ${BASE}`);
  const results: Result[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < paths.length) {
        const path = paths[next++]!;
        const result = await warm(path);
        results.push(result);
        if (result.status !== 200 || result.ms >= SLOW_MS) {
          console.log(
            `  ${String(result.status).padStart(3)} ${String(result.ms).padStart(6)} ms  ${path}`,
          );
        }
      }
    }),
  );

  const failed = results.filter((result) => result.status !== 200);
  const built = results.filter(
    (result) => result.status === 200 && result.cache !== "HIT",
  );
  const times = results.map((result) => result.ms).sort((a, b) => a - b);
  console.log(
    `Done: ${results.length - failed.length} of ${results.length} pages answered, ` +
      `${built.length} were built now, the rest were already cached. ` +
      `Median ${times[Math.floor(times.length / 2)]} ms, slowest ${times.at(-1)} ms.`,
  );
  if (failed.length > 0) {
    console.log(`${failed.length} pages did not answer 200 (listed above).`);
    process.exitCode = 1;
  }
}

main().finally(() => prisma.$disconnect());
