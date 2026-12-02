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
  clipVodsToWindow,
  combineViewerStats,
  completeDayWindow,
  daysBeforeRecent,
  RECENT_LIVE_DAYS,
  withRecentLiveTotals,
  computeFollowerGain,
  extractSnapshotViewerStats,
  FOLLOWER_VERIFY_TOLERANCE_DAYS,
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
import { getViewerHistory } from "@/server/services/viewer-history";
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

function dedupeStreamSessions(sessions: StreamSession[]): StreamSession[] {
  const preferred = [...sessions].sort((left, right) => {
    if (left.source !== right.source) {
      return left.source === "streamhatchet" ? -1 : 1;
    }
    return right.startedAt.localeCompare(left.startedAt);
  });

  const kept: StreamSession[] = [];
  for (const session of preferred) {
    if (kept.some((existing) => sessionsOverlap(existing, session))) continue;
    kept.push(session);
  }
  return kept;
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
    .query(async ({ ctx, input }) => {
      const periodMap: Record<string, number | null> = {
        "7d": 7,
        "30d": 30,
        "90d": 90,
        "1y": 365,
        all: null,
      };
      const days = periodMap[input.period];

      const since = days
        ? new Date(Date.now() - days * 24 * 60 * 60 * 1000)
        : undefined;

      // Readings without a follower count (Kick polls store viewers only)
      // say nothing about followers; drawn as 0 they made the line dive.
      const snapshots = await ctx.prisma.metricSnapshot.findMany({
        where: {
          creatorProfileId: input.creatorProfileId,
          platform: input.platform,
          followerCount: { not: null },
          ...(since ? { snapshotAt: { gte: since } } : {}),
        },
        select: {
          snapshotAt: true,
          followerCount: true,
          followingCount: true,
          totalViews: true,
          subscriberCount: true,
          postCount: true,
          extendedMetrics: true,
        },
        orderBy: { snapshotAt: "asc" },
      });

      return snapshots;
    }),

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

      const sessions: StreamSession[] = videos.map((video) => {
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

      const streamHatchetAccounts = await getStreamHatchetAccounts(
        ctx.prisma,
        input.creatorProfileId,
      );
      const streamHatchetWhere = streamHatchetIdentityWhere(
        streamHatchetAccounts,
      );

      if (streamHatchetWhere.length > 0) {
        const streamHatchetSessions =
          await ctx.prisma.streamSessionFact.findMany({
            where: { OR: streamHatchetWhere },
            select: {
              streamBeginsAt: true,
              streamEndsAt: true,
              platform: true,
              primaryGameName: true,
              airtimeMinutes: true,
              averageViewers: true,
              peakViewers: true,
              sessionTitle: true,
              sessionViews: true,
            },
            orderBy: { streamBeginsAt: "desc" },
            take: 200,
          });

        sessions.push(
          ...streamHatchetSessions.flatMap((session): StreamSession[] => {
            const platform = internalPlatformForStreamHatchet(session.platform);
            if (!platform) return [];
            return [
              {
                startedAt: session.streamBeginsAt.toISOString(),
                endedAt: session.streamEndsAt.toISOString(),
                platform,
                source: "streamhatchet",
                game: session.primaryGameName,
                durationMinutes: session.airtimeMinutes,
                avgViewers: Math.round(session.averageViewers),
                peakViewers: session.peakViewers,
                viewerData: "measured",
                title: session.sessionTitle,
                viewCount: Number(session.sessionViews ?? 0n),
                thumbnailUrl: null,
                url: null,
                language: null,
              },
            ];
          }),
        );
      }

      // Sort
      const sorted = dedupeStreamSessions(sessions).sort((a, b) => {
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

      // Followers gain, only where a reading sits near both window edges
      // (computeFollowerGain). The start reading comes from just before the
      // window, so fetch the tolerance span ahead of it too.
      const baselineSnapshots = await ctx.prisma.metricSnapshot.findMany({
        where: {
          creatorProfileId: input.creatorProfileId,
          snapshotAt: {
            gte: new Date(
              since.getTime() - FOLLOWER_VERIFY_TOLERANCE_DAYS * 86_400_000,
            ),
            lt: since,
          },
          followerCount: { not: null },
        },
        select: { platform: true, snapshotAt: true, followerCount: true },
      });
      // 6M / 1Y may fall back to a labelled "since <date>" gain: most
      // tracking is younger than those windows.
      const {
        gain: followersGain,
        platforms: platformsWithFollowerData,
        since: followersSince,
      } = computeFollowerGain([...baselineSnapshots, ...snapshots], window, {
        partial: days >= 180,
      });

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

      // Avg Airtime like Stream Hatchet BI: the mean full length of every
      // session that touches the window (QA 2026-11: a midnight-crossing
      // stream counted as two blocks, Rubius 4:06 vs BI 6:42). The
      // block-based figure above stays for creators SH has no sessions for.
      const sessionAverage = averageSessionAirtime(
        (
          await loadSessionSpans(ctx.prisma, [input.creatorProfileId], window)
        ).get(input.creatorProfileId) ?? [],
        window,
      );
      if (sessionAverage) {
        avgAirTimeSeconds = sessionAverage.meanSeconds;
        streamCount = sessionAverage.sessions;
      }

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
        // Null when no platform has a reading near both window edges.
        followersGain,
        followerPlatforms: platformsWithFollowerData,
        // Set when the gain starts after the period does (tracking began later).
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
