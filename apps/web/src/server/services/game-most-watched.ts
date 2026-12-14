import type { PrismaClient } from "@twitchmetrics/database";
import type { Platform } from "@twitchmetrics/database";
import { createLogger } from "@/lib/logger";
import {
  GAME_CHANNEL_DAYS,
  hoursWatched,
  loadGameChannelDays,
  unseenCouldRank,
  type ChannelDay,
} from "@/server/services/game-channel-day";

const log = createLogger("game-most-watched");

export const MOST_WATCHED_DAYS = GAME_CHANNEL_DAYS;
const MOST_WATCHED_LIMIT = 6;

export type MostWatchedChannel = {
  platform: Platform;
  platformUserId: string;
  name: string;
  slug: string | null;
  avatarUrl: string | null;
  hoursWatched: number;
  airtimeMinutes: number;
};

export type GameMostWatched = {
  channels: MostWatchedChannel[];
  /** The whole UTC days covered, as ISO dates (inclusive). */
  firstDay: string;
  lastDay: string;
};

type RankedChannel = Omit<ChannelDay, "date" | "peakViewers">;

/**
 * Channels with the most hours watched on a game over the last 7 complete
 * days, across Twitch, Kick and YouTube (QA 2026-11: Stream Hatchet ranks
 * Most Watched Channels by Hours Watched, not by viewers right now).
 *
 * Read from Stream Hatchet's channel and game file (ShChannelGameDaily,
 * workers/streamhatchet-profile-game.ts): each channel's own minutes and
 * hours watched on the game per day, as BI has them. The rows are the ones
 * Recent Streams lists day by day (game-channel-day.ts).
 */
export async function getGameMostWatched(
  prisma: PrismaClient,
  game: { id: string; name: string },
  lastCompleteDay: Date,
): Promise<GameMostWatched> {
  const { channelDays, unseen, firstDay, lastDay } = await loadGameChannelDays(
    prisma,
    game.id,
    lastCompleteDay,
  );
  const all = rankMostWatched(channelDays);
  if (unseenCouldRank(unseen, all, MOST_WATCHED_LIMIT)) {
    log.warn(
      { gameId: game.id, firstDay, lastDay },
      "Most watched channels: a channel outside the rows read could rank",
    );
  }
  const ranked = all.slice(0, MOST_WATCHED_LIMIT);

  const links = await loadChannelLinks(
    prisma,
    ranked.flatMap((row) => row.creatorProfileId ?? []),
  );

  return {
    firstDay,
    lastDay,
    channels: ranked.map((row) => {
      const link = row.creatorProfileId
        ? links.get(row.creatorProfileId)
        : undefined;
      return {
        platform: row.platform,
        platformUserId: row.platformUserId,
        name: row.name,
        slug: link?.slug ?? null,
        avatarUrl: link?.avatarUrl ?? null,
        hoursWatched: hoursWatched(row.minutesWatched),
        airtimeMinutes: row.airtimeMinutes,
      };
    }),
  };
}

export type ChannelLink = { slug: string | null; avatarUrl: string | null };

/**
 * Where a channel's row links to, per profile id. A merged stub links to the
 * profile it was merged into. Only listed profiles are linked: these cards
 * are a public directory.
 */
export async function loadChannelLinks(
  prisma: PrismaClient,
  creatorProfileIds: string[],
): Promise<Map<string, ChannelLink>> {
  const ids = [...new Set(creatorProfileIds)];
  if (ids.length === 0) return new Map();
  const profiles = await prisma.creatorProfile.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      slug: true,
      avatarUrl: true,
      listed: true,
      mergedInto: { select: { slug: true, avatarUrl: true, listed: true } },
    },
  });
  return new Map(
    profiles.map((profile) => {
      const target = profile.mergedInto ?? profile;
      return [
        profile.id,
        {
          slug: target.listed ? target.slug : null,
          avatarUrl: target.avatarUrl ?? null,
        },
      ];
    }),
  );
}

/**
 * Each channel's days added up, most watched first. The days are already
 * one per channel (a channel under yt and ytg, or under two spellings, is
 * one), so a channel's total is the sum of what Recent Streams shows for
 * it. A channel goes by its newest day's name.
 */
export function rankMostWatched(channelDays: ChannelDay[]): RankedChannel[] {
  const byChannel = new Map<string, RankedChannel>();
  const newestFirst = [...channelDays].sort(
    (a, b) => b.date.getTime() - a.date.getTime(),
  );
  for (const day of newestFirst) {
    const key = `${day.platform}:${day.platformUserId}`;
    const existing = byChannel.get(key);
    if (!existing) {
      byChannel.set(key, {
        platform: day.platform,
        platformUserId: day.platformUserId,
        name: day.name,
        creatorProfileId: day.creatorProfileId,
        minutesWatched: day.minutesWatched,
        airtimeMinutes: day.airtimeMinutes,
      });
      continue;
    }
    existing.minutesWatched += day.minutesWatched;
    existing.airtimeMinutes += day.airtimeMinutes;
    existing.creatorProfileId ??= day.creatorProfileId;
  }
  return [...byChannel.values()].sort((a, b) =>
    a.minutesWatched === b.minutesWatched
      ? 0
      : a.minutesWatched > b.minutesWatched
        ? -1
        : 1,
  );
}
