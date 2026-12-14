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
import { loadChannelLinks } from "@/server/services/game-most-watched";

const log = createLogger("game-recent-streams");

export const RECENT_STREAM_DAYS = GAME_CHANNEL_DAYS;
const STREAMS_PER_DAY = 5;

export type GameStream = {
  /** The UTC day, as an ISO date. */
  day: string;
  platform: Platform;
  platformUserId: string;
  name: string;
  slug: string | null;
  avatarUrl: string | null;
  /** Minutes the channel streamed this game that day. */
  airtimeMinutes: number;
  averageViewers: number;
  peakViewers: number | null;
  hoursWatched: number;
};

export type GameRecentStreams = {
  streams: GameStream[];
  firstDay: string;
  lastDay: string;
};

/**
 * The biggest streams of each day, newest day first. A channel's day is
 * already one row here (mergeChannelDays in game-channel-day.ts adds up
 * YouTube's two codes and a game's spellings), so the cut comes after.
 */
export function topStreamsPerDay(
  channelDays: ChannelDay[],
  perDay: number,
): ChannelDay[] {
  const byDay = new Map<number, ChannelDay[]>();
  for (const stream of channelDays) {
    const day = stream.date.getTime();
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)!.push(stream);
  }
  return [...byDay.entries()]
    .sort(([left], [right]) => right - left)
    .flatMap(([, streams]) =>
      streams
        .sort((a, b) => Number(b.minutesWatched - a.minutesWatched))
        .slice(0, perDay),
    );
}

/**
 * The most watched streams of a game on each of the last 7 complete days,
 * across Twitch, Kick and YouTube. A row is a channel's time on this game
 * that day: a stream that played several games counts only its share (see
 * game-most-watched.ts, which ranks the same rows over the whole week).
 */
export async function getGameRecentStreams(
  prisma: PrismaClient,
  game: { id: string },
  lastCompleteDay: Date,
): Promise<GameRecentStreams> {
  const { channelDays, unseen, firstDay, lastDay } = await loadGameChannelDays(
    prisma,
    game.id,
    lastCompleteDay,
  );

  const top = topStreamsPerDay(channelDays, STREAMS_PER_DAY);
  const unprovenDays = [
    ...new Set(unseen.map((ceiling) => ceiling.date.getTime())),
  ].filter((day) =>
    unseenCouldRank(
      unseen.filter((ceiling) => ceiling.date.getTime() === day),
      top.filter((stream) => stream.date.getTime() === day),
      STREAMS_PER_DAY,
    ),
  );
  if (unprovenDays.length > 0) {
    log.warn(
      {
        gameId: game.id,
        days: unprovenDays.map((day) =>
          new Date(day).toISOString().slice(0, 10),
        ),
      },
      "Recent streams: a channel outside the rows read could rank",
    );
  }
  const links = await loadChannelLinks(
    prisma,
    top.flatMap((stream) => stream.creatorProfileId ?? []),
  );

  return {
    firstDay,
    lastDay,
    streams: top.map((stream) => {
      const link = stream.creatorProfileId
        ? links.get(stream.creatorProfileId)
        : undefined;
      const minutesWatched = Number(stream.minutesWatched);
      const averageViewers =
        stream.airtimeMinutes > 0
          ? Math.round(minutesWatched / stream.airtimeMinutes)
          : 0;
      return {
        day: stream.date.toISOString().slice(0, 10),
        platform: stream.platform,
        platformUserId: stream.platformUserId,
        name: stream.name,
        slug: link?.slug ?? null,
        avatarUrl: link?.avatarUrl ?? null,
        airtimeMinutes: stream.airtimeMinutes,
        averageViewers,
        // A stream that runs over several days can carry one day's peak
        // only (under 1% of rows): below the average it isn't this day's.
        peakViewers:
          stream.peakViewers !== null && stream.peakViewers >= averageViewers
            ? stream.peakViewers
            : null,
        hoursWatched: hoursWatched(stream.minutesWatched),
      };
    }),
  };
}
