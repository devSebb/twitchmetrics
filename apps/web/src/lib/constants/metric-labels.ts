import type { MetricKey } from "@/lib/constants/report-templates";

/**
 * Canonical display names for report metrics. Every surface that names a
 * metric — report-type cards, the configurator, CSV output, and sales
 * emails — must render from this map so the same metric never appears
 * under two different names (QA REP-01).
 */
export const REPORT_METRIC_LABELS: Record<MetricKey, string> = {
  hoursWatched: "Hours Watched",
  avgViewers: "Avg Viewers",
  peakViewers: "Peak Viewers",
  topCreators: "Top Channels",
  airtime: "Airtime",
  subscribers: "Subscribers",
  gender: "Gender",
  country: "Primary Country",
  topCategories: "Top Categories",
} as const;

/**
 * The `topCreators` metric is contextual: a games report ranks the top
 * channels within a game, a channels report ranks the top creators in the
 * selection. Both spellings live here so no surface invents its own.
 */
export function topEntitiesLabel(include: "games" | "channels"): string {
  return include === "games"
    ? REPORT_METRIC_LABELS.topCreators
    : "Top Creators";
}

/**
 * Game page KPI tiles. The time window is part of every label (QA: "What are
 * the periods of the metrics?"). Every tile breaks down per platform; where
 * each row's number comes from is in GAME_INFO (metric-info.ts).
 */
export const GAME_KPI_LABELS = {
  avgViewers7d: "Avg Viewers · 7d",
  peakViewers24h: "Peak Viewers · 24h",
  liveViewers: "Live Viewers",
  liveChannels: "Live Channels",
  avgLiveChannels: "Avg Live Channels · 7d",
} as const;

/** Creator stats row periods, in selector order. */
export const CREATOR_STAT_PERIODS = [
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "3m", label: "3M" },
  { value: "6m", label: "6M" },
  { value: "1y", label: "1Y" },
] as const;

export type CreatorStatPeriod = (typeof CREATOR_STAT_PERIODS)[number]["value"];

export type CreatorStatMetric =
  | "airtime"
  | "avgAirtime"
  | "peakViewers"
  | "combinedPeakViewers"
  | "avgViewers"
  | "newFollowers";

const CREATOR_STAT_NAMES: Record<CreatorStatMetric, string> = {
  airtime: "Airtime",
  avgAirtime: "Avg Airtime",
  // The best single platform: shown where Stream Hatchet's combined peak is
  // not available (6 months, 1 year, creators its totals do not cover).
  peakViewers: "Best-Platform Peak",
  // All platforms at the same moment, as in Stream Hatchet BI.
  combinedPeakViewers: "Peak Viewers",
  avgViewers: "Avg Viewers",
  newFollowers: "New Followers",
};

/** Creator stat tile label with its window, e.g. "Airtime · 30d". */
export function creatorStatLabel(
  metric: CreatorStatMetric,
  period: CreatorStatPeriod,
): string {
  return `${CREATOR_STAT_NAMES[metric]} · ${period}`;
}
