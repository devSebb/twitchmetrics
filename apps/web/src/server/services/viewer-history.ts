import type { Platform, PrismaClient } from "@twitchmetrics/database";
import { isRecentObservation } from "@/lib/metric-freshness";
import { rollupWindowStart } from "@/server/services/streaming-stats";
import { getEligibleStreamHatchetAccounts } from "@/server/services/creator-channel-eligibility";
import {
  internalPlatformForStreamHatchet,
  streamHatchetRollupIdentityWhere,
} from "@/server/services/streamhatchet-identity";

export type ViewerHistoryPeriod = "7d" | "30d" | "90d";

export type ViewerHistoryPoint = {
  date: string;
  viewers: number;
  peak?: number;
  game?: string;
};

export type ViewerHistory = {
  /** The requested platform's series. */
  points: ViewerHistoryPoint[];
  /**
   * The creator's other streaming platforms with Stream Hatchet data in the
   * period, so the chart shows every platform they stream on (until 2026-11
   * it drew the main platform only).
   */
  otherPlatforms: { platform: Platform; points: ViewerHistoryPoint[] }[];
  liveInfo: { viewers: number | null } | null;
  latestAt: string | null;
  source: "snapshots" | "streamhatchet_rollups";
};

type SnapshotRow = { snapshotAt: Date; extendedMetrics: unknown };

// Viewer history for the Viewer Count widget: one point per streamed day.
// A day comes from Stream Hatchet's daily channel file (ShChannelDaily, what
// BI shows and what the tiles above the chart add up) and, where the file
// has no row for it, from the rollups built from Stream Hatchet's sessions.
// Both are measured over every minute of every stream, so the line and its
// peak match Stream Hatchet. Our own MetricSnapshots are one live reading
// every 6–24 h, which lands on a random moment of a stream and almost never
// on its peak (QA 2026-11, ibai 30d: snapshot max 108,786 vs SH peak
// 127,045). Snapshots remain the series for creators Stream Hatchet doesn't
// cover, and the source of the live badge.
export async function getViewerHistory(
  prisma: PrismaClient,
  input: {
    creatorProfileId: string;
    platform: Platform;
    period: ViewerHistoryPeriod;
  },
): Promise<ViewerHistory> {
  const days = { "7d": 7, "30d": 30, "90d": 90 }[input.period];
  // UTC midnight, so @db.Date rollup rows on the boundary day are included.
  const since = rollupWindowStart(days);
  const snapshotWhere = {
    creatorProfileId: input.creatorProfileId,
    platform: input.platform,
    snapshotAt: { gte: since },
  };

  const [rollupsByPlatform, latest] = await Promise.all([
    getStreamHatchetDailyPoints(prisma, input.creatorProfileId, since),
    prisma.metricSnapshot.findFirst({
      where: snapshotWhere,
      select: { snapshotAt: true, extendedMetrics: true },
      orderBy: { snapshotAt: "desc" },
    }),
  ]);

  let points = rollupsByPlatform.get(input.platform) ?? [];
  const otherPlatforms = [...rollupsByPlatform]
    .filter(([platform]) => platform !== input.platform)
    .map(([platform, platformPoints]) => ({
      platform,
      points: platformPoints,
    }));
  let source: ViewerHistory["source"] = "streamhatchet_rollups";
  if (points.length === 0) {
    const snapshots = await prisma.metricSnapshot.findMany({
      where: snapshotWhere,
      select: { snapshotAt: true, extendedMetrics: true },
      orderBy: { snapshotAt: "asc" },
    });
    points = snapshotPoints(snapshots);
    source = "snapshots";
  }

  const latestAt =
    latest?.snapshotAt.toISOString() ?? points[points.length - 1]?.date ?? null;

  return {
    points,
    otherPlatforms,
    liveInfo: liveInfoFrom(latest),
    latestAt,
    source,
  };
}

/** Daily points per platform, for every channel the creator streams on. */
async function getStreamHatchetDailyPoints(
  prisma: PrismaClient,
  creatorProfileId: string,
  since: Date,
): Promise<Map<Platform, ViewerHistoryPoint[]>> {
  // Without a merged copy's channel that is another Stream Hatchet
  // contact's, or live and not under the creator's
  // (creator-channel-eligibility.ts): IShowSpeed's chart had Kassan247's
  // "Always On" at 1 viewer on 2026-12-12. Every channel, as before,
  // without a single fresh contact.
  const { accounts } = await getEligibleStreamHatchetAccounts(
    prisma,
    creatorProfileId,
  );
  const identity = streamHatchetRollupIdentityWhere(accounts);
  if (identity.length === 0) return new Map();

  const fileIdentity = accounts.flatMap((account) => {
    const platform = PROFILE_FILE_PLATFORM[account.platform];
    return platform
      ? [{ platform, platformUserId: account.platformUserId }]
      : [];
  });
  const select = {
    platform: true,
    date: true,
    averageViewers: true,
    peakViewers: true,
    primaryGameName: true,
  } as const;
  const [rollups, fileRows] = await Promise.all([
    prisma.channelDailyRollup.findMany({
      where: { OR: identity, date: { gte: since } },
      select,
      orderBy: { date: "asc" },
    }),
    // Every day named: the index is (platform, date, channel), so a date
    // range reads each day's whole platform (see popular-games.ts).
    fileIdentity.length > 0
      ? prisma.shChannelDaily.findMany({
          where: { OR: fileIdentity, date: { in: daysFrom(since) } },
          select,
        })
      : [],
  ]);

  const fromRollups = dailyPoints(rollups);
  const fromFile = dailyPoints(fileRows);
  const platforms = new Set([...fromRollups.keys(), ...fromFile.keys()]);
  return new Map(
    [...platforms].map((platform) => {
      // The file's day replaces the rollups' one.
      const byDay = new Map([
        ...(fromRollups.get(platform) ?? []),
        ...(fromFile.get(platform) ?? []),
      ]);
      return [platform, toPoints(byDay)];
    }),
  );
}

/** Platform codes in Stream Hatchet's daily channel file (ShChannelDaily). */
const PROFILE_FILE_PLATFORM: Partial<Record<Platform, string>> = {
  kick: "kick",
  twitch: "twitch",
  youtube: "yt",
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC days from `since` to today. */
function daysFrom(since: Date): Date[] {
  const days: Date[] = [];
  for (
    let day = Math.floor(since.getTime() / DAY_MS) * DAY_MS;
    day <= Date.now();
    day += DAY_MS
  ) {
    days.push(new Date(day));
  }
  return days;
}

type DailyRow = {
  platform: string;
  date: Date;
  averageViewers: number | null;
  peakViewers: number | null;
  primaryGameName: string | null;
};
type Day = { viewers: number; peak: number | null; game: string | null };

/**
 * One entry per platform and day. Two rows for a day (yt and ytg, or two
 * channels on a platform) keep the higher average and the higher peak.
 */
function dailyPoints(rows: DailyRow[]): Map<Platform, Map<string, Day>> {
  const byPlatform = new Map<Platform, Map<string, Day>>();
  for (const row of rows) {
    const platform = internalPlatformForStreamHatchet(row.platform);
    if (!platform || row.averageViewers == null) continue;
    const byDay = byPlatform.get(platform) ?? new Map<string, Day>();
    byPlatform.set(platform, byDay);
    const dayKey = row.date.toISOString();
    const viewers = Math.round(row.averageViewers);
    const existing = byDay.get(dayKey);
    const peak =
      row.peakViewers === null
        ? (existing?.peak ?? null)
        : Math.max(existing?.peak ?? 0, row.peakViewers);
    if (!existing || viewers > existing.viewers) {
      byDay.set(dayKey, { viewers, peak, game: row.primaryGameName ?? null });
    } else if (peak !== existing.peak) {
      existing.peak = peak;
    }
  }
  return byPlatform;
}

function toPoints(byDay: Map<string, Day>): ViewerHistoryPoint[] {
  return [...byDay]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, entry]) => ({
      date,
      viewers: entry.viewers,
      ...(entry.peak !== null ? { peak: entry.peak } : {}),
      ...(entry.game !== null ? { game: entry.game } : {}),
    }));
}

function snapshotPoints(snapshots: SnapshotRow[]): ViewerHistoryPoint[] {
  const points: ViewerHistoryPoint[] = [];
  for (const snapshot of snapshots) {
    const ext = snapshot.extendedMetrics as Record<string, unknown> | null;
    const viewers =
      typeof ext?.AVG_VIEWERS === "number"
        ? ext.AVG_VIEWERS
        : typeof ext?.LIVE_VIEWER_COUNT === "number"
          ? ext.LIVE_VIEWER_COUNT
          : null;
    if (viewers === null) continue;

    // True recorded peak (no live-count fallback — the chart series is
    // averages, and the marker must not claim a peak we didn't measure).
    const peak =
      typeof ext?.PEAK_VIEWERS === "number" ? ext.PEAK_VIEWERS : undefined;
    const game =
      typeof ext?.CURRENT_GAME === "string" ? ext.CURRENT_GAME : undefined;
    points.push({
      date: snapshot.snapshotAt.toISOString(),
      viewers,
      ...(peak !== undefined ? { peak } : {}),
      ...(game !== undefined ? { game } : {}),
    });
  }
  return points;
}

// Live badge from the latest snapshot, when fresh.
function liveInfoFrom(latest: SnapshotRow | null): ViewerHistory["liveInfo"] {
  if (!latest || !isRecentObservation(latest.snapshotAt)) return null;
  const ext = latest.extendedMetrics as Record<string, unknown> | null;
  if (!ext || (ext.IS_LIVE !== 1 && ext.IS_LIVE !== true)) return null;
  return {
    viewers:
      typeof ext.LIVE_VIEWER_COUNT === "number" ? ext.LIVE_VIEWER_COUNT : null,
  };
}
