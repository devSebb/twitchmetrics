import { prisma } from "@twitchmetrics/database";
import { inngest } from "../../client";
import { createLogger } from "@/lib/logger";
import {
  leaseExpiresAt,
  type LeaseRow,
} from "@/server/services/streamhatchet/run-lease";

const log = createLogger("finalize-stale-ingestion-runs");

// A run stuck in "running" past this age is dead: Vercel functions cap out at
// minutes, and Inngest retries exhaust well within a day. Local worker runs
// (catalog builds/backfills) can legitimately exceed this — being marked
// failed is cosmetic for those; the errorSummary says so.
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * The runs to mark failed: running for over STALE_AFTER_MS, except a run
 * whose lease (run-lease.ts, metadata.leaseExpiresAt) is still live: it
 * renews it, so it is alive however long ago it started. A row without a
 * lease counts as one that ended soon after its start.
 */
export function runsToFinalize(rows: LeaseRow[], now: Date): string[] {
  const cutoff = now.getTime() - STALE_AFTER_MS;
  return rows
    .filter(
      (row) =>
        row.startedAt.getTime() < cutoff &&
        leaseExpiresAt(row, now).getTime() <= now.getTime(),
    )
    .map((row) => row.id);
}

/**
 * Self-healing for IngestionRun bookkeeping: any run that crashed or was
 * interrupted before finalizing leaves a permanent status="running" row,
 * which pollutes admin health views (105k such rows accumulated before the
 * 2026-07-27 cleanup). This marks them failed daily so crashes are visible
 * as crashes and nothing accumulates.
 *
 * Deliberately NOT wrapped in executeIngestionRun — the janitor must never
 * be able to orphan its own run row.
 */
export const finalizeStaleIngestionRuns = inngest.createFunction(
  { id: "finalize-stale-ingestion-runs", concurrency: { limit: 1 } },
  // Scheduled on GitHub (.github/workflows/scheduled-jobs.yml); the event is
  // for manual runs.
  { event: "maintenance/finalize-stale-runs" },
  async ({ step }) => {
    const finalized = await step.run("finalize-stale-runs", async () => {
      const now = new Date();
      const candidates = await prisma.ingestionRun.findMany({
        where: {
          status: "running",
          startedAt: { lt: new Date(now.getTime() - STALE_AFTER_MS) },
        },
        select: { id: true, startedAt: true, metadata: true },
      });
      // A lease that lapsed after this read was free to take over anyway.
      const result = await prisma.ingestionRun.updateMany({
        where: {
          id: { in: runsToFinalize(candidates, now) },
          status: "running",
        },
        data: {
          status: "failed",
          finishedAt: new Date(),
          errorSummary:
            "Auto-finalized: still 'running' after 24h — the run crashed or " +
            "was interrupted before completing (finishedAt is the sweep " +
            "time, not the actual end)",
        },
      });
      return result.count;
    });

    if (finalized > 0) {
      log.info({ finalized }, "Marked stale ingestion runs as failed");
    }

    return { finalized };
  },
);
