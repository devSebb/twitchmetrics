import { db } from "@/server/db";
import { DISCOVERABLE_CREATOR_WHERE } from "@/server/services/creator-visibility";

/**
 * Shared chunk-plan logic for the sitemap system. Used by BOTH:
 *  - app/sitemap.ts (generateSitemaps + per-chunk content), and
 *  - app/sitemap.xml/route.ts (the <sitemapindex> that lists every chunk)
 * so the two can never drift.
 */

// URLs per child sitemap. Kept well under both the sitemaps.org limit (50,000
// URLs / 50MB) and Vercel's 19.07MB ISR fallback body cap — at ~200 bytes per
// entry, 25k URLs is roughly 5MB per file.
export const CHUNK_SIZE = 25_000;

/** Creators whose clips page (/creator/<slug>/clips) is in the sitemap. */
export const CLIPS_PAGE_SITEMAP_WHERE = {
  hasClipsPage: true,
  creatorProfile: DISCOVERABLE_CREATOR_WHERE,
} as const;

// Chunk layout: ids [0 .. creatorChunks-1] carry creators (chunk 0 also carries
// the static pages), then clipsChunks chunks carry the creators' clips pages,
// then gameChunks chunks carry games. Computed from live row counts.
export type ChunkPlan = {
  creatorChunks: number;
  clipsChunks: number;
  gameChunks: number;
  totalChunks: number;
};

/**
 * The build renders every sitemap file at once, in one process, on a pool of
 * five database connections. Each file used to run the three counts below
 * itself and then a 1.5 to 4 second chunk query, so about forty files queued
 * for a connection and the ones at the back hit Prisma's 10-second wait: the
 * production build failed twice on 2026-12-02 ("Timed out fetching a new
 * connection", /sitemap/6.xml then /sitemap/7.xml). Now the counts run once
 * per process (PLAN_TTL_MS) and the chunk queries wait their turn here
 * (sitemapRead), not in the pool.
 */
const PLAN_TTL_MS = 5 * 60 * 1000;
let cachedPlan: { at: number; value: Promise<ChunkPlan> } | null = null;

export function getChunkPlan(): Promise<ChunkPlan> {
  if (cachedPlan && Date.now() - cachedPlan.at < PLAN_TTL_MS) {
    return cachedPlan.value;
  }
  const value = loadChunkPlan();
  cachedPlan = { at: Date.now(), value };
  value.catch(() => {
    if (cachedPlan?.value === value) cachedPlan = null;
  });
  return value;
}

/** Sitemap chunk queries running at the same time; the pool holds five. */
const SITEMAP_READS_AT_ONCE = 3;
let activeReads = 0;
const waitingReads: (() => void)[] = [];

/** Runs `read` when one of the SITEMAP_READS_AT_ONCE places is free. */
export async function sitemapRead<T>(read: () => Promise<T>): Promise<T> {
  if (activeReads >= SITEMAP_READS_AT_ONCE) {
    await new Promise<void>((resolve) => waitingReads.push(resolve));
  } else {
    activeReads += 1;
  }
  try {
    return await read();
  } finally {
    const next = waitingReads.shift();
    // The place passes straight to the next in line, or is given back.
    if (next) next();
    else activeReads -= 1;
  }
}

async function loadChunkPlan(): Promise<ChunkPlan> {
  const [creatorCount, clipsCount, gameCount] = await Promise.all([
    db.creatorProfile.count({ where: DISCOVERABLE_CREATOR_WHERE }),
    db.creatorClipSync.count({ where: CLIPS_PAGE_SITEMAP_WHERE }),
    db.game.count(),
  ]);

  // At least one creator chunk so chunk 0 always exists to host static pages,
  // even before any creators are ingested.
  const creatorChunks = Math.max(1, Math.ceil(creatorCount / CHUNK_SIZE));
  const clipsChunks = Math.ceil(clipsCount / CHUNK_SIZE);
  const gameChunks = Math.ceil(gameCount / CHUNK_SIZE);

  return {
    creatorChunks,
    clipsChunks,
    gameChunks,
    totalChunks: creatorChunks + clipsChunks + gameChunks,
  };
}
