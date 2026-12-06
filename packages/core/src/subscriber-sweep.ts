/**
 * Sorting one batch of a subscriber sweep: what the platform API said about
 * each account against what we have stored. Pure, so the rule is testable
 * without the API or a database (workers/youtube-subscriber-sweep.ts).
 */

export type SweepAccount = {
  id: string;
  creatorProfileId: string;
  platformUserId: string;
  /** The stored handle; only needed for planHandleUpdates. */
  platformUsername?: string;
  followerCount: bigint | null;
};

/** One channel as the API returned it. Absent from the map = not returned. */
export type SweepObservation = {
  subscriberCount: bigint | null;
  /** The channel hides its count: nothing to compare, nothing to write. */
  hidden: boolean;
  /** The channel's @handle (YouTube snippet.customUrl), when it has one. */
  handle?: string | null;
};

export type SweepPlan = {
  /** Count differs from the stored one: update it and record a reading. */
  changed: { account: SweepAccount; count: bigint }[];
  /** Same count: only the "checked on" date moves. */
  unchanged: SweepAccount[];
  hidden: SweepAccount[];
  /** The API did not return the channel (deleted or terminated). */
  notFound: SweepAccount[];
};

export function planSweepBatch(
  accounts: readonly SweepAccount[],
  observed: ReadonlyMap<string, SweepObservation>,
): SweepPlan {
  const plan: SweepPlan = {
    changed: [],
    unchanged: [],
    hidden: [],
    notFound: [],
  };
  for (const account of accounts) {
    const seen = observed.get(account.platformUserId);
    if (!seen) {
      plan.notFound.push(account);
    } else if (seen.hidden || seen.subscriberCount === null) {
      plan.hidden.push(account);
    } else if (seen.subscriberCount === account.followerCount) {
      plan.unchanged.push(account);
    } else {
      plan.changed.push({ account, count: seen.subscriberCount });
    }
  }
  return plan;
}

/** A YouTube channel id ("UC" + 22 characters), which is not a handle. */
export const YOUTUBE_CHANNEL_ID = /^UC[\w-]{22}$/;
/**
 * What YouTube returns as customUrl for a channel with a handle. Handles may
 * be in any script, so anything but spaces and URL separators. A legacy
 * custom URL without "@" is not a handle and is left alone.
 */
const YOUTUBE_HANDLE = /^@[^\s/?#]{3,100}$/;

/**
 * Accounts whose stored handle is the channel id, while YouTube returned the
 * channel's @handle: store the handle. Stream Hatchet's export has no handle
 * for some linked channels, so 9,408 listed creators' linked YouTube showed
 * none (the page hides a channel id) where BI shows the @handle (2026-12-06:
 * one-n-only-tv, tempodotco). A stored handle is never replaced: only a
 * channel id is.
 */
export function planHandleUpdates(
  accounts: readonly SweepAccount[],
  observed: ReadonlyMap<string, SweepObservation>,
): { account: SweepAccount; handle: string }[] {
  const updates: { account: SweepAccount; handle: string }[] = [];
  for (const account of accounts) {
    const stored = account.platformUsername?.trim() ?? "";
    if (!YOUTUBE_CHANNEL_ID.test(stored)) continue;
    const handle = observed.get(account.platformUserId)?.handle?.trim();
    if (handle && YOUTUBE_HANDLE.test(handle)) {
      updates.push({ account, handle });
    }
  }
  return updates;
}
