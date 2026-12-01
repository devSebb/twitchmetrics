/**
 * Stream Hatchet's own 7, 30 and 90-day totals per creator (ShLiveMetric,
 * workers/streamhatchet-live-metrics.ts): what Stream Hatchet BI shows for a
 * creator. Airtime counts a simulcast once and the peak is the platforms'
 * viewers at the same moment, which daily rows cannot give.
 *
 * A profile has the creator row of the Stream Hatchet contact whose watch time
 * sits mostly on it, whatever other channels the contact groups: BI shows
 * that creator with those figures. A second profile of the same contact has
 * no creator row and readers keep their own figures for it. The usable flags
 * are always true since 2026-11-30.
 */
import type { Platform, PrismaClient } from "@twitchmetrics/database";
import { internalPlatformForStreamHatchet } from "@/server/services/streamhatchet-identity";
import { loadMergedPlatformAirtime } from "@/server/services/streamhatchet/platform-airtime";

const DATASET = "live_metrics";
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_TTL_MS = 5 * 60 * 1000;
/**
 * The file's day may trail the day the other stats end on: it lands about
 * three hours after the daily import starts. Older than this and the import
 * has been failing; the reader's own figures are fresher.
 */
const MAX_LAG_DAYS = 2;

const WINDOW_OF_DAYS = { 7: "7d", 30: "30d", 90: "90d" } as const;
export type LiveMetricDays = keyof typeof WINDOW_OF_DAYS;

export function isLiveMetricDays(days: number): days is LiveMetricDays {
  return Object.hasOwn(WINDOW_OF_DAYS, days);
}

export type CreatorLiveTotals = {
  /** Last day of the window (UTC midnight). */
  date: Date;
  airtimeMinutes: number;
  hoursWatched: number;
  avgViewers: number;
  /** Viewers on every platform at the same moment. */
  peakViewers: number;
  /** Platforms live in the window. */
  platforms: Platform[];
};

const dateCache = new WeakMap<
  object,
  { fetchedAt: number; value: Promise<Date | null> }
>();

/** The day the table holds in full: the newest completed import. */
export function getLiveMetricsDate(db: PrismaClient): Promise<Date | null> {
  const cached = dateCache.get(db);
  if (cached && Date.now() - cached.fetchedAt < DATE_TTL_MS) {
    return cached.value;
  }
  const value = db.streamHatchetSourceObject
    .findFirst({
      where: { dataset: DATASET, status: "completed" },
      orderBy: { partitionDate: "desc" },
      select: { partitionDate: true },
    })
    .then((row) => row?.partitionDate ?? null);
  value.catch(() => dateCache.delete(db));
  dateCache.set(db, { fetchedAt: Date.now(), value });
  return value;
}

type MetricRow = {
  level: string;
  platform: string;
  usable: boolean;
  airtimeMinutes: number;
  hoursWatched: number;
  avgViewers: number;
  peakViewers: number;
};

/** Picks the window's totals out of a profile's rows. Exported for tests. */
export function creatorTotalsFromRows(
  rows: MetricRow[],
  date: Date,
): CreatorLiveTotals | null {
  const creator = rows.find((row) => row.level === "creator" && row.usable);
  // Live in the 90 days but not in this window: nothing to show from here.
  if (!creator || creator.airtimeMinutes <= 0) return null;
  const platforms = new Set<Platform>();
  for (const row of rows) {
    if (row.level !== "channel" || row.airtimeMinutes <= 0) continue;
    const platform = internalPlatformForStreamHatchet(row.platform);
    if (platform) platforms.add(platform);
  }
  return {
    date,
    airtimeMinutes: creator.airtimeMinutes,
    hoursWatched: creator.hoursWatched,
    avgViewers: creator.avgViewers,
    peakViewers: creator.peakViewers,
    platforms: [...platforms].sort(),
  };
}

/**
 * The table's day when it is recent enough to read from: no more than
 * MAX_LAG_DAYS behind `lastCompleteDay`. Null otherwise, or when nothing has
 * been imported.
 */
export async function getFreshLiveMetricsDate(
  db: PrismaClient,
  lastCompleteDay: Date,
): Promise<Date | null> {
  const date = await getLiveMetricsDate(db);
  if (!date) return null;
  return lastCompleteDay.getTime() - date.getTime() > MAX_LAG_DAYS * DAY_MS
    ? null
    : date;
}

/**
 * Stream Hatchet's totals for a creator over the `days` ending on the file's
 * day, or null: no usable creator row for the profile, not live in the
 * window, or the file is more than MAX_LAG_DAYS behind `lastCompleteDay`.
 */
export async function getCreatorLiveTotals(
  db: PrismaClient,
  creatorProfileId: string,
  days: LiveMetricDays,
  lastCompleteDay: Date,
): Promise<CreatorLiveTotals | null> {
  return (
    (
      await getCreatorLiveTotalsBatch(
        db,
        [creatorProfileId],
        days,
        lastCompleteDay,
      )
    ).get(creatorProfileId) ?? null
  );
}

/** getCreatorLiveTotals for many profiles; those without totals are absent. */
export async function getCreatorLiveTotalsBatch(
  db: PrismaClient,
  creatorProfileIds: string[],
  days: LiveMetricDays,
  lastCompleteDay: Date,
): Promise<Map<string, CreatorLiveTotals>> {
  const totals = new Map<string, CreatorLiveTotals>();
  if (creatorProfileIds.length === 0) return totals;
  const date = await getFreshLiveMetricsDate(db, lastCompleteDay);
  if (!date) return totals;
  const window = WINDOW_OF_DAYS[days];
  const rows = await db.shLiveMetric.findMany({
    where: {
      creatorProfileId: { in: creatorProfileIds },
      date,
      level: { in: ["creator", "channel"] },
    },
  });
  const byProfile = new Map<string, MetricRow[]>();
  for (const row of rows) {
    const list = byProfile.get(row.creatorProfileId) ?? [];
    list.push({
      level: row.level,
      platform: row.platform,
      usable: row[`usable${window}`],
      airtimeMinutes: row[`airtimeMinutes${window}`],
      hoursWatched: row[`hoursWatched${window}`],
      avgViewers: row[`avgViewers${window}`],
      peakViewers: row[`peakViewers${window}`],
    });
    byProfile.set(row.creatorProfileId, list);
  }
  for (const [id, list] of byProfile) {
    const profileTotals = creatorTotalsFromRows(list, date);
    if (profileTotals) totals.set(id, profileTotals);
  }
  return totals;
}

export type PlatformLiveTotals = {
  airtimeMinutes: number;
  hoursWatched: number;
  avgViewers: number;
  peakViewers: number;
};

/**
 * One platform's totals out of a profile's channel rows. Two channels on the
 * platform count together: the higher peak, the hours watched of both, and
 * `mergedAirtimeMinutes`, their airtime with the time they overlapped counted
 * once (platform-airtime.ts; the rows' sum without it). The average is the
 * hours watched over that airtime, as Stream Hatchet works out a creator's.
 * Null when no channel was live. Exported for tests.
 */
export function platformTotalsFromRows(
  rows: Pick<MetricRow, "airtimeMinutes" | "hoursWatched" | "peakViewers">[],
  mergedAirtimeMinutes?: number,
): PlatformLiveTotals | null {
  let summedAirtime = 0;
  let hoursWatched = 0;
  let peakViewers = 0;
  for (const row of rows) {
    if (row.airtimeMinutes <= 0) continue;
    summedAirtime += row.airtimeMinutes;
    hoursWatched += row.hoursWatched;
    peakViewers = Math.max(peakViewers, row.peakViewers);
  }
  if (summedAirtime <= 0) return null;
  const airtimeMinutes = mergedAirtimeMinutes ?? summedAirtime;
  return {
    airtimeMinutes,
    hoursWatched,
    avgViewers: (hoursWatched * 60) / airtimeMinutes,
    peakViewers,
  };
}

/**
 * Stream Hatchet's 30-day totals on one platform (its own code: twitch, kick,
 * yt) for many profiles, from the file of `date`. A profile that was not
 * live on the platform is absent. The /creators platform tabs take both
 * their order and their figures from here.
 */
export async function loadPlatformLiveTotals(
  db: PrismaClient,
  creatorProfileIds: string[],
  shPlatform: string,
  date: Date,
): Promise<Map<string, PlatformLiveTotals>> {
  const totals = new Map<string, PlatformLiveTotals>();
  if (creatorProfileIds.length === 0) return totals;
  const [rows, merged] = await Promise.all([
    db.shLiveMetric.findMany({
      where: {
        creatorProfileId: { in: creatorProfileIds },
        date,
        level: "channel",
        platform: shPlatform,
      },
      select: {
        creatorProfileId: true,
        airtimeMinutes30d: true,
        hoursWatched30d: true,
        peakViewers30d: true,
      },
    }),
    loadMergedPlatformAirtime(db, { date, shPlatform, creatorProfileIds }),
  ]);
  const byProfile = new Map<
    string,
    Pick<MetricRow, "airtimeMinutes" | "hoursWatched" | "peakViewers">[]
  >();
  for (const row of rows) {
    const list = byProfile.get(row.creatorProfileId) ?? [];
    list.push({
      airtimeMinutes: row.airtimeMinutes30d,
      hoursWatched: row.hoursWatched30d,
      peakViewers: row.peakViewers30d,
    });
    byProfile.set(row.creatorProfileId, list);
  }
  for (const [id, list] of byProfile) {
    const platformTotals = platformTotalsFromRows(list, merged.get(id));
    if (platformTotals) totals.set(id, platformTotals);
  }
  return totals;
}

/**
 * loadPlatformLiveTotals for the file's current day. Null when the file is
 * more than MAX_LAG_DAYS behind `lastCompleteDay`.
 */
export async function getPlatformLiveTotalsBatch(
  db: PrismaClient,
  creatorProfileIds: string[],
  shPlatform: string,
  lastCompleteDay: Date,
): Promise<Map<string, PlatformLiveTotals> | null> {
  const date = await getFreshLiveMetricsDate(db, lastCompleteDay);
  if (!date) return null;
  return loadPlatformLiveTotals(db, creatorProfileIds, shPlatform, date);
}
