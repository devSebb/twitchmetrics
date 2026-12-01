import type { PrismaClient } from "@twitchmetrics/database";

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
