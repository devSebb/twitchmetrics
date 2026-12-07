import type { Platform, PrismaClient } from "@twitchmetrics/database";
import { getGrowthPlatforms } from "@/lib/follower-growth";
import type { ProfileDataAvailability } from "@/lib/profile-layout";
import { getFollowerGrowth } from "@/server/services/follower-history";
import { getPopularGames } from "@/server/services/popular-games";
import {
  getStreamHatchetAccounts,
  streamHatchetIdentityWhere,
} from "@/server/services/streamhatchet-identity";
import { getViewerHistory } from "@/server/services/viewer-history";

/** The Follower Growth widget opens on 30 days. */
const GROWTH_DEFAULT_PERIOD = "30d" as const;

/**
 * Server-side "does this widget have data" checks for the widgets that load
 * their data client-side and self-hide when empty. The profile layout packs
 * only the widgets that will render, so a missing card never leaves a hole.
 *
 * Each check follows the widget's own data path (same service / same query
 * window). A failed check reports `true`: the card then renders and its
 * client-side self-hide stays the safety net, rather than hiding real data.
 */
export async function getProfileDataAvailability(
  prisma: PrismaClient,
  profile: {
    id: string;
    primaryPlatform: Platform;
    platformAccounts: { platform: Platform; discoverySource?: string | null }[];
  },
): Promise<ProfileDataAvailability> {
  const orTrue = (check: Promise<boolean>) => check.catch(() => true);

  const [
    stats_row,
    popular_games,
    recent_streams,
    viewer_count,
    follower_growth,
  ] = await Promise.all([
    orTrue(hasStreaming(prisma, profile)),
    orTrue(hasPopularGames(prisma, profile.id)),
    orTrue(hasRecentStreams(prisma, profile)),
    orTrue(hasViewerHistory(prisma, profile)),
    orTrue(hasFollowerGrowth(prisma, profile)),
  ]);

  // Clips are Twitch-only (stored, else a live Twitch fetch). Without a
  // Twitch account the widget is always empty; with one it stays
  // client-decided — it is always its own full-width row, so hiding late
  // collapses the row without leaving a hole.
  const featured_clips = profile.platformAccounts.some(
    (account) => account.platform === "twitch",
  );

  return {
    stats_row,
    popular_games,
    recent_streams,
    viewer_count,
    follower_growth,
    featured_clips,
  };
}

const STREAMING_PLATFORMS: Platform[] = ["twitch", "youtube", "kick"];

// The Stats Row is streaming performance. A creator who came in from Stream
// Hatchet's social profiles (Ariana Grande: Instagram, X, TikTok and a linked
// YouTube channel that never goes live) has none, and the row only said "No
// streams in this period". A tracked streaming channel keeps the row, as does
// any stream on record for a linked one.
async function hasStreaming(
  prisma: PrismaClient,
  profile: {
    id: string;
    platformAccounts: { platform: Platform; discoverySource?: string | null }[];
  },
): Promise<boolean> {
  const tracked = profile.platformAccounts.some(
    (account) =>
      STREAMING_PLATFORMS.includes(account.platform) &&
      !account.discoverySource,
  );
  if (tracked) return true;
  const where = streamHatchetIdentityWhere(
    await getStreamHatchetAccounts(prisma, profile.id),
  );
  if (where.length === 0) return false;
  const session = await prisma.streamSessionFact.findFirst({
    where: { OR: where },
    select: { id: true },
  });
  return session !== null;
}

async function hasPopularGames(
  prisma: PrismaClient,
  creatorProfileId: string,
): Promise<boolean> {
  const games = await getPopularGames(prisma, { creatorProfileId, limit: 1 });
  return games.length > 0;
}

// Recent Streams merges Twitch VODs (live Twitch API) with StreamHatchet
// sessions. The VOD list can't be checked without calling Twitch, so a Twitch
// account counts as present; the widget still self-hides if Twitch has none.
async function hasRecentStreams(
  prisma: PrismaClient,
  profile: { id: string; platformAccounts: { platform: Platform }[] },
): Promise<boolean> {
  if (profile.platformAccounts.some((a) => a.platform === "twitch")) {
    return true;
  }
  const where = streamHatchetIdentityWhere(
    await getStreamHatchetAccounts(prisma, profile.id),
  );
  const session = await prisma.streamSessionFact.findFirst({
    // By profile too, as getRecentStreams reads them: some Kick channels have
    // another id in Stream Hatchet's session file than our account
    // (SwaggFace 1404642sh vs 1360429), matched to the creator by name.
    where: { OR: [...where, { creatorProfileId: profile.id }] },
    select: { id: true },
  });
  return session !== null;
}

async function hasViewerHistory(
  prisma: PrismaClient,
  profile: { id: string; primaryPlatform: Platform },
): Promise<boolean> {
  const history = await getViewerHistory(prisma, {
    creatorProfileId: profile.id,
    platform: profile.primaryPlatform,
    period: "30d",
  });
  return history.points.length > 0 || history.otherPlatforms.length > 0;
}

async function hasFollowerGrowth(
  prisma: PrismaClient,
  profile: {
    id: string;
    primaryPlatform: Platform;
    platformAccounts: { platform: Platform; discoverySource?: string | null }[];
  },
): Promise<boolean> {
  const [platform] = getGrowthPlatforms(
    profile.platformAccounts,
    profile.primaryPlatform,
  );
  if (!platform) return false;
  // The widget's own loader and opening view (first platform, 30 days). It
  // reads Stream Hatchet's daily file as well as the stored points; checking
  // the stored points alone hid the card on 290,331 of 360,167 active Twitch
  // creators whose chart had data (2026-12-05).
  const points = await getFollowerGrowth(prisma, {
    creatorProfileId: profile.id,
    platform,
    period: GROWTH_DEFAULT_PERIOD,
  });
  return points.length > 0;
}
