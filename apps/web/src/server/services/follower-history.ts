import type { Platform, PrismaClient } from "@twitchmetrics/database";
import {
  channelKey,
  loadChannelEligibility,
} from "./creator-channel-eligibility";
import { isWeakFollowerSource } from "./follower-sources";
import {
  swapEvidence,
  type FirstFileReading,
  type StoredPoint,
} from "./follower-swap-evidence";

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
 *
 * Since 2026-12-14, where Stream Hatchet's contact says which channels are
 * the creator's (creator-channel-eligibility.ts; nothing changes without it):
 * - A merged duplicate's channel that is not the contact's is left out:
 *   another contact's, one live outside the contact, or one the contact's
 *   follower total leaves no room for. IShowSpeed's chart added Kassan247's
 *   copy to the main channel (12,035,167 on 08-30, 6,113,518 the day after,
 *   when that copy's own file day said 53), and Asmongold's the retired
 *   @asmongold (3.5M) to the 2.8M of zackrawrr and asmongold247.
 * - Stored points are per profile, not per channel. Before the first
 *   channel-level reading, leave out only points with reciprocal evidence
 *   of a swap on multiple days (follower-swap-evidence.ts). This keeps
 *   IShowSpeed's valid August 17–20 snapshots, before the file begins.
 * - Where a reading was left out by either rule, the line starts on the day
 *   of the first reading kept: no count is held back over days whose
 *   readings were set aside.
 */

/** Platform codes in Stream Hatchet's daily channel file that carry followers. */
const FILE_PLATFORM: Partial<Record<Platform, string>> = {
  twitch: "twitch",
  youtube: "yt",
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
   * (a source known to lag on this platform, see follower-sources.ts).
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

type ChannelAccount = {
  creatorProfileId: string;
  platform: Platform;
  platformUserId: string;
  followerCount: bigint | null;
  otherChannelsFollowerCount: bigint | null;
  lastSyncedAt: Date | null;
};

/**
 * The creator's channels on these platforms: this profile's and those left
 * on profiles merged into it (one account per platform per profile).
 */
function loadChannels(
  prisma: PrismaClient,
  creatorProfileId: string,
  platforms: Platform[],
): Promise<ChannelAccount[]> {
  return prisma.platformAccount.findMany({
    where: {
      creatorProfile: {
        OR: [{ id: creatorProfileId }, { mergedIntoId: creatorProfileId }],
      },
      platform: { in: platforms },
    },
    select: {
      creatorProfileId: true,
      platform: true,
      platformUserId: true,
      followerCount: true,
      otherChannelsFollowerCount: true,
      lastSyncedAt: true,
    },
  });
}

/**
 * Every follower reading of these channels (all on `platform`) from `fromMs`
 * (a UTC midnight; null = all history) to `toDay`: the daily file's and the
 * stored points.
 *
 * `excluded` are the channels left out of the chart and `headerChannel` the
 * profile's own. We use the first file reading of each channel as a
 * reference for detecting swaps, never as a chart point before `fromMs`.
 */
async function loadReadings(
  prisma: PrismaClient,
  platform: Platform,
  accounts: ChannelAccount[],
  fromMs: number | null,
  toDay: number,
  excluded: ReadonlySet<string> = new Set(),
  headerChannel: string | null = null,
): Promise<{ readings: FollowerReading[]; discarded: boolean }> {
  const channelOfProfile = new Map(
    accounts.map((a) => [a.creatorProfileId, a.platformUserId]),
  );
  const filePlatform = FILE_PLATFORM[platform];
  const fileFrom = Math.max(FILE_FIRST_DAY, fromMs ?? 0);
  const [snapshots, fileRows] = await Promise.all([
    prisma.metricSnapshot.findMany({
      where: {
        creatorProfileId: { in: [...channelOfProfile.keys()] },
        platform,
        followerCount: { not: null },
        ...(fromMs != null ? { snapshotAt: { gte: new Date(fromMs) } } : {}),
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
                excluded.size > 0 && headerChannel !== null
                  ? FILE_FIRST_DAY
                  : fileFrom,
                toDay,
              ),
            },
          },
          select: { platformUserId: true, date: true, followers: true },
        })
      : Promise.resolve([]),
  ]);

  let discarded = false;
  const firstFile = new Map<string, FirstFileReading>();
  const excludedPoints = new Map<string, StoredPoint[]>();
  function addExcluded(channel: string, point: StoredPoint) {
    const points = excludedPoints.get(channel) ?? [];
    points.push(point);
    excludedPoints.set(channel, points);
  }
  const readings: FollowerReading[] = [];
  for (const s of snapshots) {
    const channel = channelOfProfile.get(s.creatorProfileId);
    if (!channel || s.followerCount == null) continue;
    if (excluded.has(channel)) {
      addExcluded(channel, {
        at: s.snapshotAt.getTime(),
        count: Number(s.followerCount),
      });
      discarded = true;
      continue;
    }
    const metrics = s.extendedMetrics as Record<string, unknown> | null;
    const source = metrics?.SOURCE ?? metrics?.source;
    readings.push({
      channel,
      at: s.snapshotAt.getTime(),
      count: Number(s.followerCount),
      kind: isWeakFollowerSource(platform, source) ? "weak" : "snapshot",
    });
  }
  for (const row of fileRows) {
    if (row.followers == null) continue;
    const day = row.date.getTime();
    if (
      excluded.size &&
      day < (firstFile.get(row.platformUserId)?.day ?? Infinity)
    ) {
      firstFile.set(row.platformUserId, { day, count: Number(row.followers) });
    }
    if (excluded.has(row.platformUserId)) {
      if (day >= fileFrom) discarded = true;
      continue;
    }
    if (day < fileFrom) continue;
    readings.push({
      channel: row.platformUserId,
      // The day's reading, placed at its end: a stored point later that day
      // is no newer.
      at: day + DAY_MS - 1,
      count: Number(row.followers),
      kind: "file",
    });
  }

  const headerFirstFile = headerChannel && firstFile.get(headerChannel);
  if (!headerFirstFile) return { readings, discarded };
  const header = readings.filter(
    (r) => r.channel === headerChannel && r.at < headerFirstFile.day,
  );
  if (!header.length) return { readings, discarded };

  // A shorter chart must not change the verdict on the same stored point.
  // Only fetch older evidence when a pre-file point could actually be shown
  // or used as a seed. Older points must not become seeds themselves.
  if (fromMs !== null) {
    const candidates = new Set(
      [...excluded].filter((channel) => firstFile.has(channel)),
    );
    if (!candidates.size) return { readings, discarded };
    candidates.add(headerChannel);
    const older = await prisma.metricSnapshot.findMany({
      where: {
        creatorProfileId: {
          in: accounts
            .filter((a) => candidates.has(a.platformUserId))
            .map((a) => a.creatorProfileId),
        },
        platform,
        followerCount: { not: null },
        snapshotAt: { lt: new Date(fromMs) },
      },
      select: { creatorProfileId: true, snapshotAt: true, followerCount: true },
    });
    for (const s of older) {
      const channel = channelOfProfile.get(s.creatorProfileId);
      if (!channel || s.followerCount == null) continue;
      const point = {
        at: s.snapshotAt.getTime(),
        count: Number(s.followerCount),
      };
      if (channel === headerChannel) {
        header.push({ ...point, channel, kind: "snapshot" });
      } else {
        addExcluded(channel, point);
      }
    }
  }
  // Keep the evidence separate: two unrelated stubs with one reading each
  // must never corroborate a swap. Nothing in storage is reassigned.
  const swapped = new Set<FollowerReading>();
  for (const [channel, points] of excludedPoints) {
    const evidence = swapEvidence({
      header,
      excluded: points,
      headerFirstFile,
      excludedFirstFile: firstFile.get(channel) ?? null,
    });
    for (const point of evidence.discard) swapped.add(point);
  }
  const kept = readings.filter((r) => !swapped.has(r));
  return {
    readings: kept,
    discarded: discarded || kept.length < readings.length,
  };
}

/** Follower Growth points, in the shape the chart has always read. */
export async function getFollowerGrowth(
  prisma: PrismaClient,
  input: { creatorProfileId: string; platform: Platform; period: GrowthPeriod },
  nowMs: number = Date.now(),
): Promise<{ snapshotAt: Date; followerCount: bigint }[]> {
  const endDay = dayOf(nowMs);
  const days = PERIOD_DAYS[input.period];

  const channels = await loadChannels(prisma, input.creatorProfileId, [
    input.platform,
  ]);
  if (channels.length === 0) return [];
  // Not authoritative (no single fresh contact, or no merged duplicate's
  // channel here): every channel and every reading, as before.
  const eligibility = await loadChannelEligibility(
    prisma,
    input.creatorProfileId,
    channels,
    new Date(nowMs),
  );
  const accounts = channels.filter(
    (a) =>
      !eligibility.excludedFromFollowers.has(
        channelKey(a.platform, a.platformUserId),
      ),
  );
  const kept = new Set(accounts.map((a) => a.platformUserId));
  const header = channels.find(
    (a) => a.creatorProfileId === input.creatorProfileId,
  );
  const { readings, discarded } = await loadReadings(
    prisma,
    input.platform,
    channels,
    days ? endDay - (days + SEED_LOOKBACK_DAYS) * DAY_MS : null,
    endDay,
    new Set(
      channels.map((a) => a.platformUserId).filter((id) => !kept.has(id)),
    ),
    header?.platformUserId ?? null,
  );
  const now = accounts.map((a) => ({
    channel: a.platformUserId,
    count:
      a.followerCount == null ||
      (input.platform === "kick" && a.followerCount === 0n)
        ? null
        : Number(a.followerCount),
    syncedAt: a.lastSyncedAt?.getTime() ?? null,
  }));

  const firstReading = readings.reduce(
    (min, r) => Math.min(min, r.at),
    Number.POSITIVE_INFINITY,
  );
  let startDay = days
    ? endDay - (days - 1) * DAY_MS
    : Number.isFinite(firstReading)
      ? dayOf(firstReading)
      : endDay;
  if (discarded) {
    // Readings were set aside: the line starts with the first one kept
    // (today's count where there is none), not held back over their days.
    const firstKept = Number.isFinite(firstReading)
      ? firstReading
      : now.reduce(
          (min, channel) =>
            channel.count == null || channel.syncedAt == null
              ? min
              : Math.min(min, channel.syncedAt, nowMs),
          Number.POSITIVE_INFINITY,
        );
    if (Number.isFinite(firstKept)) {
      startDay = Math.max(startDay, dayOf(firstKept));
    }
  }

  const series = buildDailyFollowerSeries({
    readings,
    now,
    startDay,
    endDay,
  });
  return series.map((p) => ({
    snapshotAt: new Date(p.day),
    followerCount: BigInt(Math.round(p.count)),
  }));
}

/**
 * New Followers tile, as Stream Hatchet BI's "New Followers - Twitch -
 * <channel>" (creator page, Viewership tab): per Twitch channel and UTC day,
 * followers - startFollowers of the daily channel file (end_followers -
 * start_followers), 0 when either is null, summed over the period's days.
 * A channel has a row only on days it streamed, so other days add nothing.
 * That rule matched BI on 14 of 14 day values and 6 of 6 30-day totals
 * (QA 2026-12-05, 11-03..12-02: emiru 17,344, rubius 222,474, hasanabi
 * 57,166, summit1g 5,519, pokimane -984, caedrel247 3,676).
 *
 * Until 2026-12-06 the tile was the change in the follower count over the
 * period (last reading minus the one before the period), which BI does not
 * show: rubius 3M +38 % over BI, pokimane 3M -23.7K against BI's -3.3K.
 *
 * Twitch only, as in BI: a creator without a Twitch channel gets no figure
 * ("—"; until 2026-12-06 it fell back to YouTube subscribers). The creator's
 * own Twitch channel (the header's) counts, not second channels kept on
 * merged copies: BI charts one series per channel, and its hasanabi figure
 * is the main channel's (57,166; adding hasanabi_waiting_room_ gave 58,276).
 */
export type NewFollowersDay = {
  followers: bigint | null;
  startFollowers: bigint | null;
};

/** Σ (followers - startFollowers) over channel-days with both present. */
export function sumNewFollowers(days: NewFollowersDay[]): number {
  let total = 0;
  for (const day of days) {
    if (day.followers == null || day.startFollowers == null) continue;
    total += Number(day.followers - day.startFollowers);
  }
  return total;
}

/**
 * The period's days the file covers, [startMs, endMs) as UTC midnights,
 * from its first day on; `since` is set when the period starts before it
 * (6M / 1Y), so the tile can say so.
 */
export function newFollowersDays(
  startMs: number,
  endMs: number,
): { days: Date[]; since: Date | null } {
  const from = Math.max(dayOf(startMs), FILE_FIRST_DAY);
  return {
    days: daysBetween(from, dayOf(endMs - 1)),
    since: startMs < FILE_FIRST_DAY ? new Date(FILE_FIRST_DAY) : null,
  };
}

export type NewFollowers = {
  /** Null without a Twitch channel (BI has no figure either). */
  gain: number | null;
  /** First day counted, when after the period's start (6M / 1Y). */
  since: Date | null;
  platform: "twitch" | null;
};

export async function getNewFollowers(
  prisma: PrismaClient,
  input: {
    creatorProfileId: string;
    /** UTC midnight of the first day. */
    start: Date;
    /** UTC midnight after the last day. */
    end: Date;
  },
): Promise<NewFollowers> {
  const channels = (
    await loadChannels(prisma, input.creatorProfileId, ["twitch"])
  ).filter((c) => c.creatorProfileId === input.creatorProfileId);
  if (channels.length === 0) return { gain: null, since: null, platform: null };
  const { days, since } = newFollowersDays(
    input.start.getTime(),
    input.end.getTime(),
  );
  const rows =
    days.length === 0
      ? []
      : await prisma.shChannelDaily.findMany({
          where: {
            platform: FILE_PLATFORM.twitch!,
            platformUserId: { in: channels.map((c) => c.platformUserId) },
            // Every day named: the file's index is (platform, date, channel).
            date: { in: days },
            followers: { not: null },
            startFollowers: { not: null },
          },
          select: { followers: true, startFollowers: true },
        });
  return { gain: sumNewFollowers(rows), since, platform: "twitch" };
}
