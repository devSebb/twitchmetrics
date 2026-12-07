/**
 * Which stored follower readings to trust, shared by the Follower Growth
 * chart (follower-history.ts) and the 7-day follower change on creator cards
 * (creator-growth.ts, workers/growth-rollup.ts), so the two never disagree.
 *
 * Relative imports only: plain-tsx workers import this file.
 */

/**
 * Stored points known to lag, per platform, used only for a channel with no
 * other reading: next to good ones they draw a drop and a spike.
 * - Twitch, YouTube: Stream Hatchet's social-profiles export, weeks or months
 *   old (lulu_panzona: export 913, daily file and Twitch 6,311, 2026-12-02).
 * - YouTube: the social-links export too (written on YouTube only). Its
 *   2026-11-23..12-01 points against the YouTube API sweep of 2026-12-06,
 *   27,091 channels: 4,768 more than 5 % off, 823 more than 50 %, mostly too
 *   low (tempodotco 408,000 against 2,040,000), which drew the API's
 *   correction as a gain on the chart and the card.
 * - Kick: the live-channel harvest, which repeated one stale figure until
 *   2026-11-08 (xQc 1,062,037 while the export, Kick's only follower source,
 *   read 1.51M to 1.85M); the export is the good reading there.
 */
export const WEAK_FOLLOWER_SOURCES: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  twitch: new Set(["streamhatchet_social_profiles"]),
  youtube: new Set([
    "streamhatchet_social_profiles",
    "streamhatchet_social_links",
  ]),
  kick: new Set(["streamhatchet_live_channels"]),
};

/** Whether a stored point from `source` lags on `platform`. */
export function isWeakFollowerSource(
  platform: string,
  source: unknown,
): boolean {
  return (
    typeof source === "string" &&
    (WEAK_FOLLOWER_SOURCES[platform]?.has(source) ?? false)
  );
}
