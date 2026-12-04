import type { Platform, PrismaClient } from "@twitchmetrics/database";

/**
 * Follower Growth chart: one point per UTC day for a creator on one platform.
 *
 * Why not just the stored history points (MetricSnapshot)? QA 2026-12-03:
 * a point was stored only when a count changed, and YouTube rounds counts to
 * three digits, so 292,715 of 508,973 YouTube creators had ONE point in the
 * default 30 days, and 411,269 of 491,603 Twitch creators had none, while BI
 * draws a point every day. The chart also read the main profile only, so a
 * channel left on a merged duplicate (Codie Sanchez's second YouTube channel)
 * was in the header but not in the chart (header 3.1M, chart 2.3M).
 *
 * Now:
 * - Twitch and YouTube readings come from Stream Hatchet's daily channel file
 *   (ShChannelDaily.followers, the figure BI draws, one per day the channel
 *   was live), and the stored history points fill the other days.
 * - Every channel of the creator on that platform counts, the merged
 *   duplicates' ones included, and the chart shows their sum.
 * - A count holds until the next reading: each day carries the last one
 *   forward, and the first one back to the window's start, so the line covers
 *   the whole window without false jumps.
 * - The last point is today's count as the header shows it, when that count
 *   is at least as new as the newest reading.
 */

/** Platform codes in Stream Hatchet's daily channel file that carry followers. */
const FILE_PLATFORM: Partial<Record<Platform, string>> = {
  twitch: "twitch",
  youtube: "yt",
};

/**
 * Stored points known to lag, per platform, used only for a channel with no
 * other reading: next to good ones they draw a drop and a spike.
 * - Twitch, YouTube: Stream Hatchet's social-profiles export, weeks or months
 *   old (lulu_panzona: export 913, daily file and Twitch 6,311, 2026-12-02).
 * - Kick: the live-channel harvest, which repeated one stale figure until
 *   2026-11-08 (xQc 1,062,037 while the export, Kick's only follower source,
 *   read 1.51M to 1.85M); the export is the good reading there.
 */
const WEAK_SOURCES: Partial<Record<Platform, Set<string>>> = {
  twitch: new Set(["streamhatchet_social_profiles"]),
  youtube: new Set(["streamhatchet_social_profiles"]),
  kick: new Set(["streamhatchet_live_channels"]),
};

/** The daily channel file's first day in our database. */
const FILE_FIRST_DAY = Date.UTC(2026, 7, 21);
/** How far before the window a reading may be to give the starting count. */
const SEED_LOOKBACK_DAYS = 35;

const DAY_MS = 24 * 60 * 60 * 1000;

export type FollowerReading = {
  channel: string;
  /** Time of the reading, ms. */
  at: number;
  count: number;
  /**
   * "file" (daily channel file), "snapshot" (other stored reading) or "weak"
   * (a source known to lag on this platform, see WEAK_SOURCES).
   */
  kind: "file" | "snapshot" | "weak";
};

export type ChannelNow = {
  channel: string;
  count: number | null;
  /** When the count was last verified, ms; null when unknown. */
  syncedAt: number | null;
};

export type DailyFollowerPoint = { day: number; count: number };

function dayOf(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

/**
 * One value per channel per day: the daily file's reading wins, then the
 * day's last other reading. Weak points only for a channel that has no
 * other reading at all.
 */
function channelDays(
  readings: FollowerReading[],
): Map<string, Map<number, number>> {
  const hasOther = new Set(
    readings.filter((r) => r.kind !== "weak").map((r) => r.channel),
  );
  const best = new Map<
    string,
    Map<number, { at: number; count: number; file: boolean }>
  >();
  for (const r of readings) {
    if (r.kind === "weak" && hasOther.has(r.channel)) continue;
    const day = dayOf(r.at);
    const days = best.get(r.channel) ?? new Map();
    const current = days.get(day);
    const file = r.kind === "file";
    if (
      !current ||
      (file && !current.file) ||
      (file === current.file && r.at >= current.at)
    ) {
      days.set(day, { at: r.at, count: r.count, file });
    }
    best.set(r.channel, days);
  }
  return new Map(
    [...best].map(([channel, days]) => [
      channel,
      new Map([...days].map(([day, v]) => [day, v.count])),
    ]),
  );
}

/**
 * The chart's daily series from `startDay` to `endDay` (UTC midnights).
 * Readings before `startDay` only give each channel's starting count.
 */
export function buildDailyFollowerSeries(input: {
  readings: FollowerReading[];
  now: ChannelNow[];
  startDay: number;
  endDay: number;
}): DailyFollowerPoint[] {
  const { startDay, endDay } = input;
  const perChannel = channelDays(input.readings);
  const lastReadingAt = new Map<string, number>();
  for (const r of input.readings) {
    lastReadingAt.set(
      r.channel,
      Math.max(lastReadingAt.get(r.channel) ?? 0, r.at),
    );
  }

  // Today's count closes the line where it is at least as new as the
  // readings (the header shows it); a stale stored count does not.
  for (const channel of input.now) {
    if (channel.count == null || channel.syncedAt == null) continue;
    if (channel.syncedAt < (lastReadingAt.get(channel.channel) ?? 0)) continue;
    const days = perChannel.get(channel.channel) ?? new Map<number, number>();
    days.set(Math.min(endDay, dayOf(channel.syncedAt)), channel.count);
    perChannel.set(channel.channel, days);
  }

  const series: DailyFollowerPoint[] = [];
  const channels = [...perChannel].map(([channel, days]) => {
    const sorted = [...days].sort((a, b) => a[0] - b[0]);
    return { channel, sorted };
  });
  // Starting count: the last reading before the window, else the first one
  // in it (held back to the start).
  const value = new Map<string, number>();
  const cursor = new Map<string, number>();
  for (const { channel, sorted } of channels) {
    let i = 0;
    let start: number | undefined;
    while (i < sorted.length && sorted[i]![0] < startDay) {
      start = sorted[i]![1];
      i += 1;
    }
    if (start === undefined && i < sorted.length && sorted[i]![0] <= endDay) {
      start = sorted[i]![1];
    }
    if (start !== undefined) value.set(channel, start);
    cursor.set(channel, i);
  }

  for (let day = startDay; day <= endDay; day += DAY_MS) {
    for (const { channel, sorted } of channels) {
      let i = cursor.get(channel)!;
      while (i < sorted.length && sorted[i]![0] <= day) {
        value.set(channel, sorted[i]![1]);
        i += 1;
      }
      cursor.set(channel, i);
    }
    if (value.size === 0) continue;
    let total = 0;
    for (const count of value.values()) total += count;
    series.push({ day, count: total });
  }
  return series;
}

/** UTC days from `from` to `to`, both midnights, inclusive. */
function daysBetween(from: number, to: number): Date[] {
  const days: Date[] = [];
  for (let day = from; day <= to; day += DAY_MS) days.push(new Date(day));
  return days;
}

export type GrowthPeriod = "7d" | "30d" | "90d" | "1y" | "all";

const PERIOD_DAYS: Record<GrowthPeriod, number | null> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
  "1y": 365,
  all: null,
};

/** Follower Growth points, in the shape the chart has always read. */
export async function getFollowerGrowth(
  prisma: PrismaClient,
  input: { creatorProfileId: string; platform: Platform; period: GrowthPeriod },
  nowMs: number = Date.now(),
): Promise<{ snapshotAt: Date; followerCount: bigint }[]> {
  const endDay = dayOf(nowMs);
  const days = PERIOD_DAYS[input.period];

  // This profile's channel on the platform and those left on profiles merged
  // into it (one account per platform per profile).
  const accounts = await prisma.platformAccount.findMany({
    where: {
      creatorProfile: {
        OR: [
          { id: input.creatorProfileId },
          { mergedIntoId: input.creatorProfileId },
        ],
      },
      platform: input.platform,
    },
    select: {
      creatorProfileId: true,
      platformUserId: true,
      followerCount: true,
      lastSyncedAt: true,
    },
  });
  if (accounts.length === 0) return [];
  const channelOfProfile = new Map(
    accounts.map((a) => [a.creatorProfileId, a.platformUserId]),
  );

  const filePlatform = FILE_PLATFORM[input.platform];
  const [snapshots, fileRows] = await Promise.all([
    prisma.metricSnapshot.findMany({
      where: {
        creatorProfileId: { in: [...channelOfProfile.keys()] },
        platform: input.platform,
        followerCount: { not: null },
        ...(days
          ? {
              snapshotAt: {
                gte: new Date(endDay - (days + SEED_LOOKBACK_DAYS) * DAY_MS),
              },
            }
          : {}),
      },
      select: {
        creatorProfileId: true,
        snapshotAt: true,
        followerCount: true,
        extendedMetrics: true,
      },
      orderBy: { snapshotAt: "asc" },
    }),
    // Every day named: the file's index is (platform, date, channel).
    filePlatform
      ? prisma.shChannelDaily.findMany({
          where: {
            platform: filePlatform,
            platformUserId: { in: accounts.map((a) => a.platformUserId) },
            followers: { not: null },
            date: {
              in: daysBetween(
                Math.max(
                  FILE_FIRST_DAY,
                  days ? endDay - (days + SEED_LOOKBACK_DAYS) * DAY_MS : 0,
                ),
                endDay,
              ),
            },
          },
          select: { platformUserId: true, date: true, followers: true },
        })
      : Promise.resolve([]),
  ]);

  const readings: FollowerReading[] = [];
  for (const s of snapshots) {
    const channel = channelOfProfile.get(s.creatorProfileId);
    if (!channel || s.followerCount == null) continue;
    const metrics = s.extendedMetrics as Record<string, unknown> | null;
    const source = metrics?.SOURCE ?? metrics?.source;
    readings.push({
      channel,
      at: s.snapshotAt.getTime(),
      count: Number(s.followerCount),
      kind:
        typeof source === "string" && WEAK_SOURCES[input.platform]?.has(source)
          ? "weak"
          : "snapshot",
    });
  }
  for (const row of fileRows) {
    if (row.followers == null) continue;
    readings.push({
      channel: row.platformUserId,
      // The day's reading, placed at its end: a stored point later that day
      // is no newer.
      at: row.date.getTime() + DAY_MS - 1,
      count: Number(row.followers),
      kind: "file",
    });
  }

  const firstReading = readings.reduce(
    (min, r) => Math.min(min, r.at),
    Number.POSITIVE_INFINITY,
  );
  const startDay = days
    ? endDay - (days - 1) * DAY_MS
    : Number.isFinite(firstReading)
      ? dayOf(firstReading)
      : endDay;

  const series = buildDailyFollowerSeries({
    readings,
    now: accounts.map((a) => ({
      channel: a.platformUserId,
      count:
        a.followerCount == null ||
        (input.platform === "kick" && a.followerCount === 0n)
          ? null
          : Number(a.followerCount),
      syncedAt: a.lastSyncedAt?.getTime() ?? null,
    })),
    startDay,
    endDay,
  });
  return series.map((p) => ({
    snapshotAt: new Date(p.day),
    followerCount: BigInt(Math.round(p.count)),
  }));
}
