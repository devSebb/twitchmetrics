/**
 * Starts the GitHub Actions data jobs on time.
 *
 * GitHub's own `schedule` trigger starts this repo's workflows 6-8 hours late
 * (the 01:15 UTC daily import started 07:47-09:09 every day of 2026-11), which
 * a 30-minute job can't live with. A `workflow_dispatch` starts within
 * seconds, so Vercel Cron (apps/web/vercel.json) calls
 * /api/cron/dispatch/<slot> on time and this sends the dispatch.
 *
 * The slot table is the one place that says what runs when: vercel.json has
 * one cron per slot (github-dispatch.test.ts keeps the two in step) and the
 * workflows have no `schedule` of their own.
 */

export const GITHUB_REPO = "devSebb/twitchmetrics";

export type DispatchSlot = {
  /** Vercel cron expression (UTC), repeated in vercel.json. */
  cron: string;
  workflow:
    | "scheduled-jobs.yml"
    | "creator-snapshots.yml"
    | "sh-daily-sessions.yml"
    | "sh-live-metrics.yml"
    | "sh-follower-freshness.yml"
    | "youtube-subscriber-sweep.yml"
    | "clip-sync.yml";
  inputs: Record<string, string>;
};

/** Job ids are workers/run-job.ts CRON_FUNCTION_IDS; a slot's jobs run one
 * after the other, in this order. */
export const DISPATCH_SLOTS = {
  // Live game stats, every platform in one hourly run: Stream Hatchet's one
  // call first (seconds), then the Twitch snapshot (minutes), then Kick's
  // categories. Until 2026-12-04 this ran every 30 minutes, and an "hourly"
  // slot at :20 ran Kick's categories and Stream Hatchet's live channels; the
  // three wake-ups an hour kept the database awake ~16 h a day. Live channels
  // was dropped: each game showed its rows for about an hour every ~20 hours.
  game: {
    cron: "0 * * * *",
    workflow: "scheduled-jobs.yml",
    inputs: {
      jobs: "streamhatchet-live-games-snapshot game-snapshot kick-category-snapshot",
    },
  },
  "kick-channels": {
    cron: "15 */3 * * *",
    workflow: "scheduled-jobs.yml",
    inputs: { jobs: "kick-channel-snapshot" },
  },
  discovery: {
    cron: "35 */6 * * *",
    workflow: "scheduled-jobs.yml",
    inputs: {
      jobs: "kick-category-discovery streamhatchet-game-discovery-snapshot",
    },
  },
  daily: {
    cron: "0 4 * * *",
    workflow: "scheduled-jobs.yml",
    inputs: {
      jobs: "enrich-creators demote-inactive-creators discover-games enrich-games discover-creators enrich-claimed-profiles finalize-stale-ingestion-runs",
    },
  },
  tier1: {
    cron: "0 */6 * * *",
    workflow: "creator-snapshots.yml",
    inputs: { tier: "tier1" },
  },
  tier2: {
    cron: "0 2 * * *",
    workflow: "creator-snapshots.yml",
    inputs: { tier: "tier2" },
  },
  tier3: {
    cron: "0 3 * * *",
    workflow: "creator-snapshots.yml",
    inputs: { tier: "tier3" },
  },
  // Stream Hatchet's daily sessions import and every rollup. SH writes a
  // day's files at ~04:07 UTC the next day; the window re-reads the last
  // four days, so a file that is late one morning is picked up the next.
  "sh-daily": {
    cron: "30 5 * * *",
    workflow: "sh-daily-sessions.yml",
    inputs: { days: "4" },
  },
  // Stream Hatchet's 7, 30 and 90-day creator totals. The day is complete at
  // about 07:35 UTC; a day that is late is picked up by the next run.
  "sh-live-metrics": {
    cron: "30 8 * * *",
    workflow: "sh-live-metrics.yml",
    inputs: {},
  },
  // Fresh YouTube subscriber counts from the YouTube API for every listed
  // channel (~5,800 of the 10,000 daily quota units). After the tier jobs,
  // which share the quota and matter more.
  "yt-subscribers": {
    cron: "30 11 * * *",
    workflow: "youtube-subscriber-sweep.yml",
    inputs: {},
  },
  // Twitch clips for the creators the clip sync covers, each on its own
  // cadence (workers/clip-sync.ts). After the tier jobs and the YouTube
  // sweep; it asks Twitch at the lowest priority and yields to everything.
  clips: {
    cron: "0 13 * * *",
    workflow: "clip-sync.yml",
    inputs: {},
  },
  // Stream Hatchet's social-profiles export, one mode a day (the workflow
  // runs one at a time and keeps a single run waiting). These ran on
  // GitHub's own timer until 2026-12: 6-13 hours late, and the link counts
  // and demographics only monthly while Stream Hatchet BI refreshes daily.
  // Follower counts of the Twitch, YouTube and Kick channels the tier jobs
  // do not poll.
  "sh-followers": {
    cron: "30 8 * * 1",
    workflow: "sh-follower-freshness.yml",
    inputs: { mode: "refresh-followers" },
  },
  // Instagram, TikTok, X and linked YouTube accounts: handles, follower
  // counts and each platform's other-channels count.
  "sh-social-links": {
    cron: "0 12 * * 2",
    workflow: "sh-follower-freshness.yml",
    inputs: { mode: "social-links" },
  },
  // Audience demographics reports.
  "sh-demographics": {
    cron: "0 12 * * 3",
    workflow: "sh-follower-freshness.yml",
    inputs: { mode: "demographics" },
  },
  // New Stream Hatchet channels into the catalog, listing, avatars. 10:00,
  // after the daily import (05:30 to ~08:50): both run the activity pass,
  // which shares fixed-name scratch tables (enrich-sh-profiles.ts).
  "sh-catalog": {
    cron: "0 10 * * 0",
    workflow: "sh-follower-freshness.yml",
    inputs: { mode: "catalog-catchup" },
  },
} as const satisfies Record<string, DispatchSlot>;

export type DispatchSlotName = keyof typeof DISPATCH_SLOTS;

export function isDispatchSlot(value: string): value is DispatchSlotName {
  return Object.hasOwn(DISPATCH_SLOTS, value);
}

export type DispatchResult =
  | { ok: true; slot: DispatchSlotName; workflow: string }
  | { ok: false; slot: DispatchSlotName; status: number; error: string };

/**
 * Send one workflow_dispatch. `token` is a fine-grained GitHub token with
 * "Actions: read and write" on the repo (env GITHUB_DISPATCH_TOKEN). GitHub
 * answers 204 with no body when the run was queued.
 */
export async function dispatchSlot(
  slot: DispatchSlotName,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DispatchResult> {
  const { workflow, inputs } = DISPATCH_SLOTS[slot];
  let response: Response;
  try {
    response = await fetchImpl(
      `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${workflow}/dispatches`,
      {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "twitchmetrics-cron",
          "x-github-api-version": "2022-11-28",
        },
        body: JSON.stringify({ ref: "main", inputs }),
        signal: AbortSignal.timeout(15_000),
      },
    );
  } catch (error) {
    return { ok: false, slot, status: 0, error: (error as Error).message };
  }
  if (response.status === 204) return { ok: true, slot, workflow };
  const body = await response.text().catch(() => "");
  return {
    ok: false,
    slot,
    status: response.status,
    error: body.slice(0, 300),
  };
}
