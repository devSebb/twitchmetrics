import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@twitchmetrics/database";
import { describeError } from "./db-retry";

/**
 * One writing run of a worker at a time, wherever it was started (the
 * GitHub job, a laptop): a lease, kept as the run's IngestionRun row.
 *
 * Not a session advisory lock: DATABASE_URL is the transaction pooler, where
 * each statement may land on another server session, and a connection of
 * its own would not last the run either: the profile_game importer blocks
 * Node for minutes while DuckDB reads a day, so nothing keeps it busy, and
 * Prisma closes a connection idle for 5 minutes (and reconnects without the
 * lock).
 *
 * A lease needs no open connection. A run takes it in one transaction under
 * a transaction-level advisory lock (a transaction stays on one server
 * session, pooler or not), so two runs starting together cannot both get
 * it. The run renews it every few minutes and before every day. Another
 * run takes it over only once it has expired, and then marks the old run
 * failed. A run that dies without releasing it holds it until it expires
 * (LEASE_TTL_MS).
 *
 * Fencing: every transaction that writes what the lease guards runs through
 * Lease.transaction, which first locks the run's own row (FOR UPDATE) and
 * checks, against the database clock, that the row is still running and
 * its lease unexpired (assertLeaseHeld). A run that stalled past its lease
 * (a laptop asleep) fails that check in its next transaction and writes
 * nothing; a takeover's "mark failed" waits on the row lock until a write
 * that passed the check has ended.
 */

/** Longer than anything a run does without renewing (a day's DuckDB read). */
export const LEASE_TTL_MS = 2 * 60 * 60_000;
export const LEASE_RENEW_EVERY_MS = 5 * 60_000;

/** How far the reader's clock may trail the one that wrote a lease. */
export const LEASE_CLOCK_SKEW_MS = 60_000;

export type LeaseRow = { id: string; startedAt: Date; metadata: unknown };

/**
 * When a running row's lease ends, as seen at `now`. A lease is written as
 * (database) now + LEASE_TTL_MS, so one ending later than now + TTL (plus
 * LEASE_CLOCK_SKEW_MS) was not written by a run: it is unreadable, like a
 * missing one, and ends TTL after the row's start, so a bad row lapses.
 * Never later than now + LEASE_TTL_MS.
 */
export function leaseExpiresAt(
  row: Pick<LeaseRow, "startedAt" | "metadata">,
  now: Date,
): Date {
  const meta = row.metadata;
  const at =
    meta && typeof meta === "object" && "leaseExpiresAt" in meta
      ? Date.parse(String(meta.leaseExpiresAt))
      : NaN;
  const latest = now.getTime() + LEASE_TTL_MS;
  const readable = !Number.isNaN(at) && at <= latest + LEASE_CLOCK_SKEW_MS;
  return new Date(
    Math.min(readable ? at : row.startedAt.getTime() + LEASE_TTL_MS, latest),
  );
}

/** True while the row is running and its lease has not ended at `now`. */
export function leaseHeld(
  row: { status: string; startedAt: Date; metadata: unknown } | undefined,
  now: Date,
): boolean {
  return (
    row?.status === "running" &&
    leaseExpiresAt(row, now).getTime() > now.getTime()
  );
}

/** The running row whose lease is still live at `now`, if any. */
export function liveHolder(running: LeaseRow[], now: Date): LeaseRow | null {
  return (
    running.find((row) => leaseExpiresAt(row, now).getTime() > now.getTime()) ??
    null
  );
}

/** This run no longer holds the lease: it must stop without writing. */
export class LeaseLost extends Error {
  constructor(jobType: string, cause?: unknown) {
    super(
      `Lost the "${jobType}" run lease (it expired and another run took it over): stopping without writing`,
      { cause },
    );
  }
}

export type Lease = {
  id: string;
  /** Extends the lease; throws LeaseLost if another run took it over. */
  renew(): Promise<void>;
  /**
   * A transaction fenced by the lease: `fn` runs only after assertLeaseHeld
   * in the same transaction, which holds the run's row locked until it
   * ends. Every write the lease guards goes through here.
   */
  transaction<T>(
    fn: (tx: LeaseTx) => Promise<T>,
    options?: { timeout?: number; maxWait?: number },
  ): Promise<T>;
  /** Ends the run's row; the lease is free. */
  release(status: "completed" | "failed", errorSummary?: string): Promise<void>;
};

export type LeaseHeld = {
  heldBy: { id: string; startedAt: Date; expiresAt: Date; holder: unknown };
};

export type LeaseTx = Parameters<
  Parameters<PrismaClient["$transaction"]>[0]
>[0];
type Tx = LeaseTx;

async function lockAndNow(tx: Tx, jobType: string): Promise<Date> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`run-lease:${jobType}`}, 0))`;
  const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
  return row!.now;
}

/**
 * The fence: locks run `runId`'s row for the rest of the transaction and
 * throws LeaseLost unless it is still running with its lease unexpired by
 * the database clock. Call it first in every transaction the lease guards.
 */
export async function assertLeaseHeld(
  tx: Tx,
  jobType: string,
  runId: string,
): Promise<void> {
  const [row] = await tx.$queryRaw<
    { status: string; startedAt: Date; metadata: unknown; now: Date }[]
  >`SELECT status, "startedAt", metadata, now() AS now
    FROM "IngestionRun" WHERE id = ${runId}::uuid FOR UPDATE`;
  if (!row || !leaseHeld(row, row.now)) throw new LeaseLost(jobType);
}

/**
 * Takes the lease for `jobType`, or reports the run that holds it. Renews it
 * every LEASE_RENEW_EVERY_MS while Node is free; `log` hears of a renewal
 * that failed (the renewal before a write is the one that counts).
 */
export async function acquireLease(
  db: PrismaClient,
  run: { jobType: string; domain: string; scope: string; platform?: string },
  log: (message: string, data?: Record<string, unknown>) => void,
): Promise<Lease | LeaseHeld> {
  // Who holds it, without naming the machine (Actions logs are public): a
  // token for this run, and its GitHub Actions run if it is one.
  const holder = {
    token: randomUUID(),
    githubRun: process.env.GITHUB_RUN_ID ?? "local",
  };
  const leaseMetadata = (now: Date) => ({
    leaseExpiresAt: new Date(now.getTime() + LEASE_TTL_MS).toISOString(),
    holder,
  });

  const taken = await db.$transaction(async (tx) => {
    const now = await lockAndNow(tx, run.jobType);
    const running: LeaseRow[] = await tx.ingestionRun.findMany({
      where: { jobType: run.jobType, status: "running" },
      select: { id: true, startedAt: true, metadata: true },
      orderBy: { startedAt: "asc" },
    });
    const live = liveHolder(running, now);
    if (live) {
      const meta = live.metadata as { holder?: unknown } | null;
      return {
        heldBy: {
          id: live.id,
          startedAt: live.startedAt,
          expiresAt: leaseExpiresAt(live, now),
          holder: meta?.holder ?? null,
        },
      };
    }
    if (running.length > 0) {
      await tx.ingestionRun.updateMany({
        where: { id: { in: running.map((r) => r.id) }, status: "running" },
        data: {
          status: "failed",
          finishedAt: now,
          errorSummary: "Run lease expired: the run stopped without finishing",
        },
      });
    }
    return tx.ingestionRun.create({
      data: {
        jobType: run.jobType,
        domain: run.domain,
        scope: run.scope,
        platform: run.platform ?? null,
        status: "running",
        metadata: leaseMetadata(now),
      },
      select: { id: true },
    });
  });
  if ("heldBy" in taken) return taken;

  const { id } = taken;
  // Fenced transactions open: the timer leaves the row alone meanwhile (it
  // would wait on their row lock, holding a connection; they last well
  // under LEASE_TTL_MS, and a renewal runs before every day).
  let fenced = 0;
  const renew = async () => {
    await db.$transaction(async (tx) => {
      const now = await lockAndNow(tx, run.jobType);
      const { count } = await tx.ingestionRun.updateMany({
        where: { id, status: "running" },
        data: { metadata: leaseMetadata(now) },
      });
      if (count === 0) throw new LeaseLost(run.jobType);
    });
  };
  const timer = setInterval(() => {
    if (fenced > 0) return;
    renew().catch((err: unknown) =>
      log("Run lease renewal failed", {
        error: describeError(err).message,
      }),
    );
  }, LEASE_RENEW_EVERY_MS);
  timer.unref();

  return {
    id,
    renew,
    async transaction(fn, options) {
      fenced++;
      try {
        return await db.$transaction(async (tx) => {
          await assertLeaseHeld(tx, run.jobType, id);
          return fn(tx);
        }, options);
      } finally {
        fenced--;
      }
    },
    async release(status, errorSummary) {
      clearInterval(timer);
      await db.ingestionRun.updateMany({
        where: { id, status: "running" },
        data: {
          status,
          finishedAt: new Date(),
          errorSummary: errorSummary?.slice(0, 1000) ?? null,
        },
      });
    },
  };
}
