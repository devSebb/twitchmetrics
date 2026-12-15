import { z } from "zod";
import { Platform, Prisma } from "@twitchmetrics/database";
import { TRPCError } from "@trpc/server";
import { publicProcedure, router } from "../root";
import { adminProcedure } from "../middleware";
import { getTierForCreator } from "@twitchmetrics/core/tiers";
import { getPopularGames } from "@/server/services/popular-games";
import {
  aggregateCreatorRollups,
  aggregateShRollups,
  averageSessionAirtime,
  biSessions,
  clipVodsToWindow,
  combineViewerStats,
  completeDayWindow,
  daysBeforeRecent,
  RECENT_LIVE_DAYS,
  withRecentLiveTotals,
  extractSnapshotViewerStats,
  sessionDurationMs,
  type ShRollupTotals,
  type VodAirtime,
} from "@/server/services/streaming-stats";
import {
  getStatsWindow,
  loadSessionSpans,
} from "@/server/services/creator-streaming-stats";
import {
  getCreatorLiveTotals,
  isLiveMetricDays,
} from "@/server/services/streamhatchet/live-metrics";
import { CREATOR_STAT_PERIOD_DAYS } from "@/lib/stats-period";
import {
  getStreamHatchetAccounts,
  internalPlatformForStreamHatchet,
  streamHatchetIdentityWhere,
  streamHatchetRollupIdentityWhere,
} from "@/server/services/streamhatchet-identity";
import { getEligibleStreamHatchetAccounts } from "@/server/services/creator-channel-eligibility";
import { getViewerHistory } from "@/server/services/viewer-history";
import {
  getFollowerGrowth,
  getNewFollowers,
} from "@/server/services/follower-history";
import { getStoredTopClips } from "@/server/services/creator-clips";

type StreamSession = {
  startedAt: string;
  endedAt: string;
  platform: Platform;
  source: "twitch_api" | "streamhatchet";
  game: string | null;
  durationMinutes: number;
  /** Null when we have no measured figure (see viewerData). */
  avgViewers: number | null;
  peakViewers: number | null;
  /**
   * measured   — Stream Hatchet's numbers for this stream.
   * processing — a Twitch VOD newer than the last SH day we have imported;
   *              SH's row replaces it once that day's file lands.
   * unavailable — a Twitch VOD SH never recorded.
   * Twitch-VOD rows never carry viewer numbers: the only reading we had was a
   * sparse snapshot sample, shown as avg = peak (QA 2026-10: Domingo 8.5K/8.5K
   * where SH later measured 7,318 avg / 11,076 peak).
   */
  viewerData: "measured" | "processing" | "unavailable";
  title: string | null;
  viewCount: number;
  thumbnailUrl: string | null;
  url: string | null;
  language: string | null;
};

function sessionsOverlap(left: StreamSession, right: StreamSession): boolean {
  if (left.platform !== right.platform) return false;
  const leftStart = new Date(left.startedAt).getTime();
  const leftEnd = new Date(left.endedAt).getTime();
  const rightStart = new Date(right.startedAt).getTime();
  const rightEnd = new Date(right.endedAt).getTime();
  const overlap = Math.min(leftEnd, rightEnd) - Math.max(leftStart, rightStart);
  if (overlap <= 0) return Math.abs(leftStart - rightStart) <= 30 * 60 * 1000;
  const shorter = Math.min(leftEnd - leftStart, rightEnd - rightStart);
  return shorter > 0 && overlap / shorter >= 0.5;
}

function compareViewers(
  left: number | null,
  right: number | null,
  order: "asc" | "desc",
): number {
  if (left === null || right === null) {
    return left === right ? 0 : left === null ? 1 : -1;
  }
  return order === "desc" ? right - left : left - right;
}

/** A row and the channel (platform user id) it belongs to. */
type ChannelStreamSession = StreamSession & { channelId: string };

/**
 * The Twitch VODs Stream Hatchet has no row for. A VOD is dropped only for
 * an SH row of the same channel; SH rows are never dropped. Each SH row is
 * one session of BI's Sessions tab, and two of them overlapping is normal:
 * a creator's second channel on the same platform (caedrel and caedrel247),
 * or a long YouTube stream next to a short one. The old rule deduped every
 * overlapping pair on a platform, newest start first, so alarabiya's 24/7
 * stream (one stored row since 2026-04-08) was dropped for a 2-minute stream
 * inside it and the list showed that single April row (BI: 30 sessions in
 * 30 days, 2026-12-03).
 */
function vodsWithoutShRow(
  vods: ChannelStreamSession[],
  shRows: ChannelStreamSession[],
): ChannelStreamSession[] {
  const kept: ChannelStreamSession[] = [];
  for (const vod of [...vods].sort((a, b) =>
    b.startedAt.localeCompare(a.startedAt),
  )) {
    const recorded = shRows.some(
      (row) => row.channelId === vod.channelId && sessionsOverlap(row, vod),
    );
    if (recorded || kept.some((row) => sessionsOverlap(row, vod))) continue;
    kept.push(vod);
  }
  return kept;
}

/** One export's [averageViewers, peakViewers] of a long stream, if stored. */
function sightingOn(
  sightingsByDay: Prisma.JsonValue | null,
  day: string,
): [number, number] | null {
  if (
    !sightingsByDay ||
    typeof sightingsByDay !== "object" ||
    Array.isArray(sightingsByDay)
  ) {
    return null;
  }
  const entry = (sightingsByDay as Record<string, unknown>)[day];
  if (!Array.isArray(entry)) return null;
  const [avg, peak] = entry;
  return typeof avg === "number" && typeof peak === "number"
    ? [avg, peak]
    : null;
}

export const snapshotRouter = router({
  getGrowthData: publicProcedure
    .input(
      z.object({
        creatorProfileId: z.string().uuid(),
        platform: z.nativeEnum(Platform),
        period: z.enum(["7d", "30d", "90d", "1y", "all"]).default("30d"),
      }),
    )
    // One point per day from Stream Hatchet's daily file and the stored
    // readings, every channel of the creator included (follower-history.ts).
    .query(({ ctx, input }) => getFollowerGrowth(ctx.prisma, input)),

  // Viewer history for the Viewer Count widget (see services/viewer-history).
  getViewerHistory: publicProcedure
    .input(
      z.object({
        creatorProfileId: z.string().uuid(),
        platform: z.nativeEnum(Platform),
        period: z.enum(["7d", "30d", "90d"]).default("30d"),
      }),
    )
    .query(({ ctx, input }) => getViewerHistory(ctx.prisma, input)),

  getLatestMetrics: publicProcedure
    .input(
      z.object({
        creatorProfileId: z.string().uuid(),
        platform: z.nativeEnum(Platform).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const where = {
        creatorProfileId: input.creatorProfileId,
        ...(input.platform ? { platform: input.platform } : {}),
      };

      const latest = await ctx.prisma.metricSnapshot.findFirst({
        where,
        orderBy: { snapshotAt: "desc" },
      });

      if (!latest) return null;

      const rollup = await ctx.prisma.creatorGrowthRollup.findFirst({
        where: {
          creatorProfileId: input.creatorProfileId,
          ...(input.platform ? { platform: input.platform } : {}),
        },
      });

      return { snapshot: latest, growth: rollup };
    }),

  getPopularGames: publicProcedure
    .input(
      z.object({
        creatorProfileId: z.string().uuid(),
        limit: z.number().int().min(1).max(12).default(6),
      }),
    )
    .query(({ ctx, input }) => getPopularGames(ctx.prisma, input)),

  getRecentStreams: publicProcedure
    .input(
      z.object({
        creatorProfileId: z.string().uuid(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(5).max(50).default(10),
        sortBy: z
          .enum(["date", "game", "duration", "avgViewers", "peakViewers"])
          .default("date"),
        sortOrder: z.enum(["asc", "desc"]).default("desc"),
      }),
    )
    .query(async ({ ctx, input }) => {
      // Real Twitch stream history comes from Twitch's Videos API (VOD archive),
      // not from snapshot stitching — snapshot cadence is too sparse for
      // reliable session reconstruction.
      const twitchAccount = await ctx.prisma.platformAccount.findFirst({
        where: {
          creatorProfileId: input.creatorProfileId,
          platform: "twitch",
        },
        select: { platformUserId: true },
      });

      let videos: Awaited<
        ReturnType<typeof import("@/server/adapters/twitch").fetchVideos>
      > = [];
      if (twitchAccount) {
        try {
          const { fetchVideos } = await import("@/server/adapters/twitch");
          videos = await fetchVideos(twitchAccount.platformUserId, {
            limit: 200,
          });
        } catch {
          videos = [];
        }
      }

      // Best-effort game enrichment: look up creator's snapshots that fall
      // inside each VOD's [createdAt, createdAt + duration] window and pull
      // CURRENT_GAME. Viewer counts are deliberately NOT taken from them.
      const earliestStart =
        videos.length > 0
          ? videos.reduce(
              (min, v) =>
                new Date(v.createdAt) < min ? new Date(v.createdAt) : min,
              new Date(videos[0]!.createdAt),
            )
          : null;
      const snapshots =
        earliestStart !== null
          ? await ctx.prisma.metricSnapshot.findMany({
              where: {
                creatorProfileId: input.creatorProfileId,
                platform: "twitch",
                snapshotAt: { gte: earliestStart },
                extendedMetrics: { not: Prisma.DbNull },
              },
              select: {
                snapshotAt: true,
                extendedMetrics: true,
              },
              orderBy: { snapshotAt: "asc" },
            })
          : [];

      // End of the newest Twitch day whose SH file is fully imported. A VOD
      // that ended after it is still waiting for its SH row.
      const latestTwitchFile =
        videos.length > 0
          ? await ctx.prisma.streamHatchetSourceObject.findFirst({
              where: {
                dataset: "daily_sessions_summary",
                platform: "twitch",
                status: "completed",
                lastImportedAt: { not: null },
              },
              orderBy: { partitionDate: "desc" },
              select: { partitionDate: true },
            })
          : null;
      const shCoveredUntil = latestTwitchFile?.partitionDate
        ? latestTwitchFile.partitionDate.getTime() + 24 * 60 * 60 * 1000
        : null;

      const vodRows: ChannelStreamSession[] = videos.map((video) => {
        const start = new Date(video.createdAt);
        const end = new Date(start.getTime() + video.durationSeconds * 1000);

        let game: string | null = null;
        for (const snap of snapshots) {
          if (snap.snapshotAt < start || snap.snapshotAt > end) continue;
          const ext = snap.extendedMetrics as Record<string, unknown> | null;
          if (ext && typeof ext.CURRENT_GAME === "string") {
            game = ext.CURRENT_GAME;
            break;
          }
        }

        return {
          channelId: twitchAccount?.platformUserId ?? "",
          startedAt: start.toISOString(),
          endedAt: end.toISOString(),
          platform: "twitch",
          source: "twitch_api",
          game,
          durationMinutes: Math.round(video.durationSeconds / 60),
          avgViewers: null,
          peakViewers: null,
          viewerData:
            shCoveredUntil === null || end.getTime() > shCoveredUntil
              ? "processing"
              : "unavailable",
          title: video.title || null,
          viewCount: video.viewCount,
          thumbnailUrl: video.thumbnailUrl || null,
          url: video.url || null,
          language: video.language,
        };
      });

      // The creator's channels, without a merged copy's channel that is
      // another Stream Hatchet contact's, or live and not under the
      // creator's (creator-channel-eligibility.ts). Nothing is excluded
      // without a single fresh contact.
      const { accounts: streamHatchetAccounts, excluded: excludedAccounts } =
        await getEligibleStreamHatchetAccounts(
          ctx.prisma,
          input.creatorProfileId,
        );
      const streamHatchetWhere = streamHatchetIdentityWhere(
        streamHatchetAccounts,
      );
      const excludedWhere = streamHatchetIdentityWhere(excludedAccounts);

      const streamHatchetSessions = await ctx.prisma.streamSessionFact.findMany(
        {
          where: {
            // An excluded channel's streams are filed under the creator since
            // the merge and would come back by the profile id below. Left out
            // here, not after the read: they would fill the 200 rows.
            ...(excludedWhere.length > 0 ? { NOT: { OR: excludedWhere } } : {}),
            OR: [
              ...streamHatchetWhere,
              // Streams the import matched by name: for some Kick channels
              // Stream Hatchet's session file has another id than our
              // account (SwaggFace 1404642sh vs 1360429; since 2026-09-01
              // 3,744 facts on 300 creators). The facts sit on the creator
              // and counted in Avg Airtime, but this list, which looked
              // them up by id only, missed them (SwaggFace: 4 rows here,
              // 21 sessions in the 30-day tile, 2026-12-06).
              { creatorProfileId: input.creatorProfileId },
            ],
          },
          select: {
            streamBeginsAt: true,
            streamEndsAt: true,
            peakViewersAt: true,
            platform: true,
            platformUserId: true,
            primaryGameName: true,
            airtimeMinutes: true,
            averageViewers: true,
            peakViewers: true,
            sessionTitle: true,
            sessionViews: true,
            sightingsByDay: true,
          },
          // By end, not start: a 24/7 YouTube stream is one stored row that
          // began months ago (alarabiya: 2026-04-08) and is still the newest.
          orderBy: { streamEndsAt: "desc" },
          take: 200,
        },
      );

      // Each stored stream as the sessions BI's Sessions tab lists for it
      // (biSessions, the same cut the Avg Airtime tile uses): a YouTube
      // stream over 73 h is one session per export day, reaching back up to
      // 72 h (that export's sighting), and a Twitch or Kick stream is cut at
      // 00:01 on the third UTC midnight after the day it began. A stream
      // that is one session shows the feed's airtime, a cut session its
      // measured duration (sessionDurationMs). A YouTube sighting shows that
      // export's own average and peak (sightingsByDay); without one, the
      // stream's average, and its peak only on the session that holds the
      // peak moment.
      //
      // One YouTube channel can run many 24/7 streams at once (lofigirl: 23
      // in 30 days), and BI lists the channel's day as one session with the
      // streams added (lofigirl 30 days: 43 sessions in BI, 2026-12-03; BI's
      // YouTube hours and peak are the sum of the streams, QA 2026-11-30).
      // So a channel's cut sessions that end on the same day are one row.
      // Per row, the latest measured end of its sessions.
      const youtubeDays = new Map<
        string,
        { row: ChannelStreamSession; measuredEndMs: number }
      >();
      const shRows = streamHatchetSessions.flatMap(
        (fact): ChannelStreamSession[] => {
          const platform = internalPlatformForStreamHatchet(fact.platform);
          if (!platform) return [];
          const parts = biSessions(fact);
          const whole = parts.length === 1;
          const peakAt = fact.peakViewersAt?.getTime() ?? null;
          return parts.flatMap(([begin, end]): ChannelStreamSession[] => {
            const day = new Date(end - 1).toISOString().slice(0, 10);
            const sighting =
              !whole && platform === "youtube"
                ? sightingOn(fact.sightingsByDay, day)
                : null;
            const holdsPeak =
              whole || (peakAt !== null && peakAt >= begin && peakAt < end);
            const avgViewers = Math.round(sighting?.[0] ?? fact.averageViewers);
            const peakViewers =
              sighting?.[1] ?? (holdsPeak ? fact.peakViewers : null);
            // The tile's decision (sessionDurationMs) with the feed's
            // airtime; no valid measurement shows as 0, never negative.
            const measuredMs =
              sessionDurationMs(fact, [begin, end], whole) ?? 0;
            const dayKey = `${fact.platformUserId}|${day}`;
            const youtubeDay =
              !whole && platform === "youtube"
                ? youtubeDays.get(dayKey)
                : undefined;
            if (youtubeDay) {
              const sameDay = youtubeDay.row;
              const startMs = Math.min(Date.parse(sameDay.startedAt), begin);
              const endMs = Math.max(Date.parse(sameDay.endedAt), end);
              sameDay.startedAt = new Date(startMs).toISOString();
              sameDay.endedAt = new Date(endMs).toISOString();
              // From the earliest start to the latest measured end, so a
              // merged row that ends at a midnight cut runs to 23:59.
              youtubeDay.measuredEndMs = Math.max(
                youtubeDay.measuredEndMs,
                begin + measuredMs,
              );
              sameDay.durationMinutes = Math.round(
                (youtubeDay.measuredEndMs - startMs) / 60_000,
              );
              if (avgViewers > (sameDay.avgViewers ?? 0)) {
                sameDay.game = fact.primaryGameName;
                sameDay.title = fact.sessionTitle;
              }
              sameDay.avgViewers = (sameDay.avgViewers ?? 0) + avgViewers;
              if (peakViewers !== null) {
                sameDay.peakViewers = (sameDay.peakViewers ?? 0) + peakViewers;
              }
              return [];
            }
            const row: ChannelStreamSession = {
              channelId: fact.platformUserId,
              startedAt: new Date(begin).toISOString(),
              endedAt: new Date(end).toISOString(),
              platform,
              source: "streamhatchet",
              game: fact.primaryGameName,
              durationMinutes: Math.round(measuredMs / 60_000),
              avgViewers,
              peakViewers,
              viewerData: "measured",
              title: fact.sessionTitle,
              viewCount: whole ? Number(fact.sessionViews ?? 0n) : 0,
              thumbnailUrl: null,
              url: null,
              language: null,
            };
            if (!whole && platform === "youtube") {
              youtubeDays.set(dayKey, {
                row,
                measuredEndMs: begin + measuredMs,
              });
            }
            return [row];
          });
        },
      );

      const sessions: StreamSession[] = [
        ...shRows,
        ...vodsWithoutShRow(vodRows, shRows),
      ].map(({ channelId: _channelId, ...session }) => session);

      // Sort
      const sorted = sessions.sort((a, b) => {
        switch (input.sortBy) {
          case "date":
            return input.sortOrder === "desc"
              ? b.startedAt.localeCompare(a.startedAt)
              : a.startedAt.localeCompare(b.startedAt);
          case "game":
            return input.sortOrder === "desc"
              ? (b.game ?? "").localeCompare(a.game ?? "")
              : (a.game ?? "").localeCompare(b.game ?? "");
          case "duration":
            return input.sortOrder === "desc"
              ? b.durationMinutes - a.durationMinutes
              : a.durationMinutes - b.durationMinutes;
          // Rows without measured viewers sort last either way.
          case "avgViewers":
            return compareViewers(a.avgViewers, b.avgViewers, input.sortOrder);
          case "peakViewers":
            return compareViewers(
              a.peakViewers,
              b.peakViewers,
              input.sortOrder,
            );
          default:
            return 0;
        }
      });

      const total = sorted.length;
      const start = (input.page - 1) * input.pageSize;
      const paginated = sorted.slice(start, start + input.pageSize);

      return { sessions: paginated, total, page: input.page };
    }),

  getFeaturedClips: publicProcedure
    .input(
      z.object({
        creatorProfileId: z.string().uuid(),
        limit: z.number().int().min(1).max(12).default(6),
      }),
    )
    .query(async ({ ctx, input }) => {
      // Find the Twitch PlatformAccount for this creator
      const twitchAccount = await ctx.prisma.platformAccount.findFirst({
        where: {
          creatorProfileId: input.creatorProfileId,
          platform: "twitch",
        },
        select: { platformUserId: true },
      });

      if (!twitchAccount) {
        return { clips: [], hasTwitch: false };
      }

      // Prefer persisted clips (synced via snapshot jobs). Fall back to live
      // Twitch API call only when the creator has no clips in the DB yet.
      const stored = await getStoredTopClips(
        ctx.prisma,
        input.creatorProfileId,
        input.limit,
      );

      if (stored.length > 0) {
        return { clips: stored, hasTwitch: true };
      }

      // Fallback: live fetch for creators with no cached clips yet
      try {
        const { fetchClips } = await import("@/server/adapters/twitch");
        const clips = await fetchClips(
          twitchAccount.platformUserId,
          input.limit,
        );
        return {
          clips: clips.map((c) => ({
            id: c.id,
            title: c.title,
            thumbnailUrl: c.thumbnailUrl,
            url: c.url,
            viewCount: c.viewCount,
            duration: c.duration,
            gameName: null as string | null,
            language: c.language,
            createdAt: c.createdAt,
          })),
          hasTwitch: true,
        };
      } catch {
        return { clips: [], hasTwitch: true };
      }
    }),

  getStreamingStats: publicProcedure
    .input(
      z.object({
        creatorProfileId: z.string().uuid(),
        period: z.enum(["7d", "30d", "3m", "6m", "1y"]).default("30d"),
      }),
    )
    .query(async ({ ctx, input }) => {
      const days = CREATOR_STAT_PERIOD_DAYS[input.period];
      // N whole UTC days ending on the newest day SH data is complete for.
      // Every source below is held to it, so the dates the tiles print are
      // the dates every number covers.
      let window = await getStatsWindow(days);
      // Stream Hatchet's own totals for the creator, where it has them for
      // this profile and window (7, 30 and 90 days). They end on the day of
      // its file, so every other figure is held to that day too.
      const liveTotals = isLiveMetricDays(days)
        ? await getCreatorLiveTotals(
            ctx.prisma,
            input.creatorProfileId,
            days,
            window.lastDay,
          ).catch(() => null)
        : null;
      if (
        liveTotals &&
        liveTotals.date.getTime() !== window.lastDay.getTime()
      ) {
        window = completeDayWindow(days, liveTotals.date);
      }
      // 6M and 1Y: Stream Hatchet's 90-day totals for the newest 90 days and
      // our daily rollups only for the days before them, so a longer period
      // can never show less than 3M does (audit 2026-12-01: 6M airtime was
      // below 3M on 108 of 547 creators, the rollups hold fewer channels).
      const recentTotals =
        days > RECENT_LIVE_DAYS
          ? await getCreatorLiveTotals(
              ctx.prisma,
              input.creatorProfileId,
              RECENT_LIVE_DAYS,
              window.lastDay,
            ).catch(() => null)
          : null;
      if (
        recentTotals &&
        recentTotals.date.getTime() !== window.lastDay.getTime()
      ) {
        window = completeDayWindow(days, recentTotals.date);
      }
      const since = window.start;
      // The days our own rollups and VODs are read for.
      const rollupWindow = recentTotals
        ? daysBeforeRecent(window, RECENT_LIVE_DAYS)
        : window;

      // Fetch snapshots with extendedMetrics for viewer stats
      const snapshots = await ctx.prisma.metricSnapshot.findMany({
        where: {
          creatorProfileId: input.creatorProfileId,
          snapshotAt: { gte: since, lt: window.end },
        },
        select: {
          platform: true,
          snapshotAt: true,
          followerCount: true,
          extendedMetrics: true,
        },
        orderBy: { snapshotAt: "asc" },
      });

      // Extract viewer stats from extendedMetrics
      const snapshotViewer = extractSnapshotViewerStats(snapshots);
      const platformsWithViewerData = new Set<Platform>(
        snapshotViewer.platforms,
      );

      // New Followers as BI: Σ per Twitch channel and day of the window of
      // end - start followers from the daily file (follower-history.ts);
      // none without Twitch. 6M / 1Y count from the file's first day
      // ("since <date>").
      const newFollowers = await getNewFollowers(ctx.prisma, {
        creatorProfileId: input.creatorProfileId,
        start: window.start,
        end: window.end,
      });
      const followersGain = newFollowers.gain;
      const platformsWithFollowerData: Platform[] =
        newFollowers.gain != null && newFollowers.platform
          ? [newFollowers.platform]
          : [];
      const followersSince = newFollowers.since;

      // Airtime from Twitch Videos API
      let airTimeSeconds: number | null = null;
      let avgAirTimeSeconds: number | null = null;
      let streamCount = 0;
      let twitchApiAirTimeSeconds: number | null = null;
      let twitchApiStreamCount = 0;
      // Kept as intervals too: the creator-rollup path unions VOD time with
      // the day's live blocks instead of adding a bare duration.
      let twitchVods: VodAirtime[] = [];
      let addedTwitchApiAirtime = false;
      let suppressTwitchApiAirtime = false;

      try {
        const twitchAccount = await ctx.prisma.platformAccount.findFirst({
          where: {
            creatorProfileId: input.creatorProfileId,
            platform: "twitch",
          },
          select: { platformUserId: true },
        });

        if (twitchAccount) {
          const { fetchVideos } = await import("@/server/adapters/twitch");
          const videos = await fetchVideos(twitchAccount.platformUserId, {
            startedAfter: since,
            limit: 200,
          });

          // Clipped to the window: a stream still running past its last
          // midnight only counts its in-window part.
          twitchVods = clipVodsToWindow(
            videos.map((v) => ({
              startedAt: new Date(v.createdAt),
              durationSeconds: v.durationSeconds,
            })),
            rollupWindow,
          );
          if (twitchVods.length > 0) {
            twitchApiStreamCount = twitchVods.length;
            twitchApiAirTimeSeconds = twitchVods.reduce(
              (sum, v) => sum + v.durationSeconds,
              0,
            );
          }
        }
      } catch {
        // Twitch API unavailable — airtime fields stay null
      }

      // Determine which platforms are represented
      const allPlatforms = new Set<Platform>([
        ...platformsWithViewerData,
        ...platformsWithFollowerData,
      ]);

      const streamHatchetAccounts = await getStreamHatchetAccounts(
        ctx.prisma,
        input.creatorProfileId,
      );
      const streamHatchetWhere = streamHatchetRollupIdentityWhere(
        streamHatchetAccounts,
      );

      let shTotals: ShRollupTotals | null = null;

      // C27. CreatorDailyRollup stores each day's MERGED live intervals, so a
      // simulcast counts once: airtime is wall-clock time and
      // Σ minutesWatched / airtime is the combined concurrent average rather
      // than a halved one. The per-platform ChannelDailyRollup path below
      // stays as the fallback for creators the rollup pass has not covered
      // yet (it runs per date, so recent days can lag).
      const creatorRollups = await ctx.prisma.creatorDailyRollup.findMany({
        where: {
          creatorProfileId: input.creatorProfileId,
          date: { gte: since, lte: rollupWindow.lastDay },
        },
        select: {
          date: true,
          uniqueAirtimeMinutes: true,
          minutesWatched: true,
          streamBlocks: true,
          platforms: true,
          intervals: true,
          peakViewers: true,
          peakPlatform: true,
        },
      });

      if (creatorRollups.length > 0) {
        const totals = aggregateCreatorRollups(creatorRollups, twitchVods);
        shTotals = totals;
        airTimeSeconds = totals.airtimeSeconds;
        streamCount = totals.streamCount;
        avgAirTimeSeconds =
          streamCount > 0 ? Math.round(airTimeSeconds / streamCount) : null;
        for (const platform of totals.airtimePlatforms) {
          allPlatforms.add(platform);
        }
        for (const platform of totals.watchPlatforms) {
          allPlatforms.add(platform);
        }
        // VOD time is already unioned into the figures above; adding the raw
        // Videos API duration on top would double-count it.
        suppressTwitchApiAirtime = true;
      } else if (streamHatchetWhere.length > 0) {
        const rollups = await ctx.prisma.channelDailyRollup.findMany({
          where: {
            date: { gte: since, lte: rollupWindow.lastDay },
            OR: streamHatchetWhere,
          },
          select: {
            platform: true,
            sessionCount: true,
            airtimeMinutes: true,
            minutesWatched: true,
            peakViewers: true,
          },
        });

        if (rollups.length > 0) {
          const streamHatchetRollupPlatforms = new Set<Platform>();
          shTotals = aggregateShRollups(
            rollups.map((row) => ({
              ...row,
              internalPlatform: internalPlatformForStreamHatchet(row.platform),
            })),
          );

          airTimeSeconds = (airTimeSeconds ?? 0) + shTotals.airtimeSeconds;
          streamCount += shTotals.streamCount;
          avgAirTimeSeconds =
            streamCount > 0 ? Math.round(airTimeSeconds / streamCount) : null;

          for (const row of rollups) {
            const platform = internalPlatformForStreamHatchet(row.platform);
            if (platform) {
              allPlatforms.add(platform);
              streamHatchetRollupPlatforms.add(platform);
            }
          }
          suppressTwitchApiAirtime = streamHatchetRollupPlatforms.has("twitch");

          if (
            twitchApiAirTimeSeconds !== null &&
            twitchApiStreamCount > 0 &&
            !suppressTwitchApiAirtime
          ) {
            airTimeSeconds = (airTimeSeconds ?? 0) + twitchApiAirTimeSeconds;
            streamCount += twitchApiStreamCount;
            addedTwitchApiAirtime = true;
            avgAirTimeSeconds =
              streamCount > 0
                ? Math.round((airTimeSeconds ?? 0) / streamCount)
                : null;
          }
        }
      }

      if (
        !addedTwitchApiAirtime &&
        !suppressTwitchApiAirtime &&
        twitchApiAirTimeSeconds !== null &&
        twitchApiStreamCount > 0
      ) {
        airTimeSeconds = (airTimeSeconds ?? 0) + twitchApiAirTimeSeconds;
        streamCount += twitchApiStreamCount;
        avgAirTimeSeconds =
          streamCount > 0 ? Math.round(airTimeSeconds / streamCount) : null;
      }

      // Avg Airtime and the session count as Stream Hatchet BI's "Average
      // Session Airtime" and "Total Sessions" (averageSessionAirtime). With
      // no Stream Hatchet session in the window BI shows no average, so
      // neither do we: the figure above from Twitch VODs or rollup blocks
      // was a number BI never shows (QA 2026-12-06).
      const sessionAverage = averageSessionAirtime(
        (
          await loadSessionSpans(ctx.prisma, [input.creatorProfileId], window)
        ).get(input.creatorProfileId) ?? [],
        window,
      );
      avgAirTimeSeconds = sessionAverage?.meanSeconds ?? null;
      streamCount = sessionAverage?.sessions ?? 0;

      // SH watch-time-weighted average wins over the mean of per-poll
      // samples; the two sources are never mixed into one mean.
      const { peakViewers, avgViewers, peakPlatform, viewerPlatforms } =
        combineViewerStats(snapshotViewer, shTotals);

      // Platforms that actually fed the airtime figure (tile dots): SH rollup
      // platforms with airtime, plus Twitch when Videos API time was added.
      const twitchApiAirtimeUsed =
        !suppressTwitchApiAirtime &&
        twitchApiAirTimeSeconds !== null &&
        twitchApiStreamCount > 0;
      const airtimePlatforms = new Set<Platform>(
        shTotals?.airtimePlatforms ?? [],
      );
      if (twitchApiAirtimeUsed) airtimePlatforms.add("twitch");

      // Stream Hatchet's totals win over ours: airtime with a simulcast
      // counted once, the average over that airtime, and the peak of all
      // platforms at the same moment, as Stream Hatchet BI shows them.
      // Avg Airtime and followers are not in its file and stay as computed.
      const totals = recentTotals
        ? withRecentLiveTotals(
            {
              airTimeSeconds,
              peakViewers,
              avgViewers,
              platforms: [...allPlatforms] as Platform[],
              airtimePlatforms: [...airtimePlatforms],
              viewerPlatforms,
              peakPlatforms: peakPlatform ? [peakPlatform] : [],
            },
            shTotals,
            recentTotals,
          )
        : liveTotals
          ? {
              airTimeSeconds: liveTotals.airtimeMinutes * 60,
              peakViewers: liveTotals.peakViewers,
              avgViewers: Math.round(liveTotals.avgViewers),
              platforms: [
                ...new Set<Platform>([
                  ...allPlatforms,
                  ...liveTotals.platforms,
                ]),
              ],
              airtimePlatforms: liveTotals.platforms,
              viewerPlatforms: liveTotals.platforms,
              peakPlatforms: liveTotals.platforms,
              peakCombined: true,
            }
          : {
              airTimeSeconds,
              peakViewers,
              avgViewers,
              platforms: [...allPlatforms] as Platform[],
              airtimePlatforms: [...airtimePlatforms],
              viewerPlatforms,
              peakPlatforms: peakPlatform ? [peakPlatform] : [],
              // The best single platform, not all of them at the same moment.
              peakCombined: false,
            };

      return {
        ...totals,
        avgAirTimeSeconds,
        streamCount,
        // Null when the creator has no Twitch channel.
        followersGain,
        followerPlatforms: platformsWithFollowerData,
        // Set when the period starts before the daily file does (6M / 1Y).
        followersSince: followersSince?.toISOString() ?? null,
        // UTC midnights of the first and last day, both inclusive.
        periodStart: since.toISOString(),
        periodEnd: window.lastDay.toISOString(),
      };
    }),

  triggerManualSnapshot: adminProcedure
    .input(
      z.object({
        creatorProfileId: z.string().uuid(),
        platform: z.nativeEnum(Platform),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const profile = await ctx.prisma.creatorProfile.findUnique({
        where: { id: input.creatorProfileId },
        select: {
          id: true,
          totalFollowers: true,
          snapshotTier: true,
          platformAccounts: {
            where: { platform: input.platform },
            select: {
              id: true,
              platformUserId: true,
              isOAuthConnected: true,
              accessToken: true,
            },
          },
        },
      });

      if (!profile) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Creator profile not found.",
        });
      }

      const account = profile.platformAccounts[0];
      if (!account) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `No ${input.platform} account linked to this profile.`,
        });
      }

      // Only Twitch adapter is currently available for live snapshots
      if (input.platform !== "twitch") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Manual snapshots currently only supported for Twitch. ${input.platform} adapter not yet available.`,
        });
      }

      // Dynamically import to avoid bundling adapter in all routes
      const { twitchAdapter } = await import("@/server/adapters/twitch");

      const fetchOptions: { isOAuthConnected: boolean; accessToken?: string } =
        {
          isOAuthConnected: account.isOAuthConnected,
        };
      if (account.accessToken) {
        fetchOptions.accessToken = account.accessToken;
      }

      const snapshotData = await twitchAdapter.fetchSnapshot(
        account.platformUserId,
        fetchOptions,
      );

      const snapshot = await ctx.prisma.metricSnapshot.create({
        data: {
          creatorProfileId: input.creatorProfileId,
          platform: input.platform,
          snapshotAt: snapshotData.snapshotAt,
          followerCount: snapshotData.followerCount,
          followingCount: snapshotData.followingCount,
          totalViews: snapshotData.totalViews,
          subscriberCount: snapshotData.subscriberCount,
          postCount: snapshotData.postCount,
          extendedMetrics:
            snapshotData.extendedMetrics as Prisma.InputJsonValue,
        },
      });

      // Update cached fields on PlatformAccount
      await ctx.prisma.platformAccount.update({
        where: { id: account.id },
        data: {
          followerCount: snapshotData.followerCount,
          totalViews: snapshotData.totalViews,
          lastSyncedAt: new Date(),
        },
      });

      // Update profile aggregate, by the same rule as
      // buildRecomputeAggregatesSql: totalFollowers counts every account the
      // header shows; the tier and views count tracked accounts only
      // (link-only social accounts, discoverySource != null, are never polled).
      const allAccounts = await ctx.prisma.platformAccount.findMany({
        where: { creatorProfileId: input.creatorProfileId },
        select: {
          followerCount: true,
          otherChannelsFollowerCount: true,
          totalViews: true,
          discoverySource: true,
        },
      });
      const tracked = allAccounts.filter((a) => a.discoverySource === null);

      const totalFollowers = allAccounts.reduce(
        (sum, a) =>
          sum + (a.followerCount ?? 0n) + (a.otherChannelsFollowerCount ?? 0n),
        0n,
      );
      const trackedFollowers = tracked.reduce(
        (sum, a) => sum + (a.followerCount ?? 0n),
        0n,
      );
      const totalViews = tracked.reduce(
        (sum, a) => sum + (a.totalViews ?? 0n),
        0n,
      );

      const newTier = getTierForCreator(trackedFollowers);

      await ctx.prisma.creatorProfile.update({
        where: { id: input.creatorProfileId },
        data: {
          totalFollowers,
          totalViews,
          lastSnapshotAt: snapshot.snapshotAt,
          snapshotTier: newTier,
        },
      });

      return { snapshotId: snapshot.id, snapshotAt: snapshot.snapshotAt };
    }),
});
