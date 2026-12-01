import type { PrismaClient } from "@twitchmetrics/database";
import {
  CLIPS_PER_LIST,
  RECENT_CLIPS_WINDOW_DAYS,
} from "@twitchmetrics/core/clip-sync";

/** A stored clip as the profile, media kit and dashboard render it. */
export type CreatorClipView = {
  id: string;
  title: string;
  thumbnailUrl: string;
  url: string;
  viewCount: number;
  duration: number;
  gameName: string | null;
  language: string | null;
  createdAt: string;
};

/**
 * A creator's most-viewed stored clips. Reads the database only: nothing here
 * calls Twitch, so it is safe in a page render.
 */
export async function getStoredTopClips(
  prisma: PrismaClient,
  creatorProfileId: string,
  limit: number,
): Promise<CreatorClipView[]> {
  const stored = await prisma.creatorClip.findMany({
    where: { creatorProfileId },
    orderBy: { viewCount: "desc" },
    take: limit,
    select: {
      clipId: true,
      title: true,
      thumbnailUrl: true,
      url: true,
      viewCount: true,
      duration: true,
      gameName: true,
      language: true,
      createdAt: true,
    },
  });

  return stored.map((clip) => ({
    id: clip.clipId,
    title: clip.title,
    thumbnailUrl: clip.thumbnailUrl,
    url: clip.url,
    viewCount: clip.viewCount,
    duration: clip.duration ?? 0,
    gameName: clip.gameName,
    language: clip.language,
    createdAt: clip.createdAt.toISOString(),
  }));
}

/** A clip on the clips page: its game resolved to our game page when we have one. */
export type CreatorPageClip = CreatorClipView & { gameSlug: string | null };

export type CreatorClipsPage = {
  /** Most viewed of all time, most viewed first. */
  popular: CreatorPageClip[];
  /** Made in the last 30 days, newest first. */
  recent: CreatorPageClip[];
  /** Games across both lists, most clips first, for the filter. */
  games: { name: string; slug: string | null; count: number }[];
  /** When the clip sync last looked at this creator. */
  syncedAt: string;
};

/**
 * Whether the creator has a clips page: decided by the clip sync
 * (workers/clip-sync.ts) and stored, so this is one primary-key read.
 */
export async function hasClipsPage(
  prisma: PrismaClient,
  creatorProfileId: string,
): Promise<boolean> {
  const sync = await prisma.creatorClipSync.findUnique({
    where: { creatorProfileId },
    select: { hasClipsPage: true },
  });
  return sync?.hasClipsPage === true;
}

/** Same check from a slug, for the legacy /c/<id>/clips redirect. */
export async function hasClipsPageBySlug(
  prisma: PrismaClient,
  slug: string,
): Promise<boolean> {
  const sync = await prisma.creatorClipSync.findFirst({
    where: { hasClipsPage: true, creatorProfile: { slug } },
    select: { creatorProfileId: true },
  });
  return sync !== null;
}

/**
 * Everything the clips page shows, or null when the creator has no clips
 * page. Reads the database only.
 */
export async function getCreatorClipsPage(
  prisma: PrismaClient,
  creatorProfileId: string,
  now: Date = new Date(),
): Promise<CreatorClipsPage | null> {
  const sync = await prisma.creatorClipSync.findUnique({
    where: { creatorProfileId },
    select: { hasClipsPage: true, syncedAt: true },
  });
  if (!sync?.hasClipsPage) return null;

  // At most two lists' worth of rows are stored per creator.
  const rows = await prisma.creatorClip.findMany({
    where: { creatorProfileId },
    orderBy: { viewCount: "desc" },
    take: CLIPS_PER_LIST * 2,
    select: {
      clipId: true,
      title: true,
      thumbnailUrl: true,
      url: true,
      viewCount: true,
      duration: true,
      gameName: true,
      twitchGameId: true,
      language: true,
      createdAt: true,
    },
  });
  if (rows.length === 0) return null;

  const gameIds = [
    ...new Set(rows.map((row) => row.twitchGameId).filter((id) => id !== null)),
  ];
  const games =
    gameIds.length > 0
      ? await prisma.game.findMany({
          where: { twitchGameId: { in: gameIds } },
          select: { twitchGameId: true, name: true, slug: true },
        })
      : [];
  const gameById = new Map(games.map((game) => [game.twitchGameId, game]));

  const clips = rows.map((row) => {
    const game = row.twitchGameId ? gameById.get(row.twitchGameId) : undefined;
    return {
      id: row.clipId,
      title: row.title,
      thumbnailUrl: row.thumbnailUrl,
      url: row.url,
      viewCount: row.viewCount,
      duration: row.duration ?? 0,
      gameName: game?.name ?? row.gameName,
      gameSlug: game?.slug ?? null,
      language: row.language,
      createdAt: row.createdAt.toISOString(),
    } satisfies CreatorPageClip;
  });

  const recentSince = new Date(
    now.getTime() - RECENT_CLIPS_WINDOW_DAYS * 24 * 3_600_000,
  ).toISOString();
  const popular = clips.slice(0, CLIPS_PER_LIST);
  const recent = clips
    .filter((clip) => clip.createdAt >= recentSince)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, CLIPS_PER_LIST);

  const shown = new Map<string, CreatorPageClip>();
  for (const clip of [...popular, ...recent]) shown.set(clip.id, clip);
  const gameCounts = new Map<
    string,
    { name: string; slug: string | null; count: number }
  >();
  for (const clip of shown.values()) {
    if (!clip.gameName) continue;
    const entry = gameCounts.get(clip.gameName) ?? {
      name: clip.gameName,
      slug: clip.gameSlug,
      count: 0,
    };
    entry.count++;
    gameCounts.set(clip.gameName, entry);
  }

  return {
    popular,
    recent,
    games: [...gameCounts.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    ),
    syncedAt: sync.syncedAt.toISOString(),
  };
}
