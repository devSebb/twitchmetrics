/**
 * The rules of the creator clip sync (workers/clip-sync.ts): which clips are
 * kept, when a creator is next due, and when a creator has enough clips for a
 * clips page. Pure, so they are testable without Twitch or a database.
 */

/** Clips kept per list: the most viewed of all time, and of the recent window. */
export const CLIPS_PER_LIST = 48;
/** The "newest" list: clips made in this many days. */
export const RECENT_CLIPS_WINDOW_DAYS = 30;
/** A creator who streamed in this many days gets the recent list. */
export const ACTIVE_STREAM_WINDOW_DAYS = 30;

/** A clips page needs this many clips… */
export const CLIPS_PAGE_MIN_CLIPS = 12;
/** …and a most-viewed clip with at least this many views. */
export const CLIPS_PAGE_MIN_TOP_VIEWS = 500;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Under a day, so a daily run never finds yesterday's creators "not yet due". */
export const DAILY_INTERVAL_MS = 20 * HOUR_MS;
export const WEEKLY_INTERVAL_MS = 7 * DAY_MS - 4 * HOUR_MS;
export const INACTIVE_INTERVAL_MS = 30 * DAY_MS;
/** After a failed fetch: not tomorrow, so a dead channel is not asked daily. */
export const ERROR_RETRY_MS = 7 * DAY_MS;

export function streamedRecently(
  lastStreamAt: Date | null,
  now: Date,
): boolean {
  return (
    lastStreamAt !== null &&
    now.getTime() - lastStreamAt.getTime() <= ACTIVE_STREAM_WINDOW_DAYS * DAY_MS
  );
}

/**
 * When a creator's clips are next fetched. `daily` marks the creators worth a
 * daily look (claimed, or polled most often); it only counts while they are
 * streaming, because an idle channel's clips barely move.
 */
export function nextClipSyncAt(input: {
  now: Date;
  lastStreamAt: Date | null;
  daily: boolean;
}): Date {
  const interval = !streamedRecently(input.lastStreamAt, input.now)
    ? INACTIVE_INTERVAL_MS
    : input.daily
      ? DAILY_INTERVAL_MS
      : WEEKLY_INTERVAL_MS;
  return new Date(input.now.getTime() + interval);
}

/**
 * The clips to store: the most viewed of each list, a clip in both counted
 * once. Twitch already orders by views; sorting again keeps the cut correct
 * if it ever does not.
 */
export function selectClipsToKeep<T extends { id: string; viewCount: number }>(
  allTime: readonly T[],
  recent: readonly T[],
  perList: number = CLIPS_PER_LIST,
): T[] {
  const top = (clips: readonly T[]) =>
    [...clips].sort((a, b) => b.viewCount - a.viewCount).slice(0, perList);
  const kept = new Map<string, T>();
  for (const clip of [...top(allTime), ...top(recent)]) {
    if (!kept.has(clip.id)) kept.set(clip.id, clip);
  }
  return [...kept.values()];
}

export type ClipSyncSummary = {
  clipCount: number;
  topViewCount: number;
  newestClipAt: Date | null;
  hasClipsPage: boolean;
};

/** What a sync found, as stored on the creator's sync row. */
export function summarizeClips(
  clips: readonly { viewCount: number; createdAt: string | Date }[],
): ClipSyncSummary {
  let topViewCount = 0;
  let newest = 0;
  for (const clip of clips) {
    topViewCount = Math.max(topViewCount, clip.viewCount);
    const made = new Date(clip.createdAt).getTime();
    if (Number.isFinite(made)) newest = Math.max(newest, made);
  }
  return {
    clipCount: clips.length,
    topViewCount,
    newestClipAt: newest > 0 ? new Date(newest) : null,
    hasClipsPage:
      clips.length >= CLIPS_PAGE_MIN_CLIPS &&
      topViewCount >= CLIPS_PAGE_MIN_TOP_VIEWS,
  };
}
