import type { Lease, LeaseTx } from "./run-lease";

/**
 * Database retries for workers/streamhatchet-profile-game.ts: a passing
 * hiccup (a dropped connection, a pool timeout) is tried again, and every
 * retry is logged, so a write that took two attempts says so.
 */

export type Log = (message: string, data?: Record<string, unknown>) => void;

/** Messages of errors worth another attempt: the connection, not the data. */
const RETRYABLE =
  /timed out|timeout|connection|ECONNRESET|Closed|terminat|P1001|P1017|P2024/i;

/** A failure that is final whatever its message says. */
export class NotRetried extends Error {}

export function isRetryable(err: unknown): boolean {
  if (err instanceof NotRetried) return false;
  return RETRYABLE.test(err instanceof Error ? err.message : String(err));
}

/**
 * A message with the credentials of any URL in it (and password=…) masked:
 * everything from the scheme to the last @ of the word, so a password with
 * an @ or a / in it is masked whole. password=… goes first: an @ in its
 * value would otherwise end the URL mask there and leave the rest showing.
 */
export function redactCredentials(message: string): string {
  return message
    .replace(/(password=)[^&\s]+/gi, "$1***")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)\S*@/gi, "$1***@");
}

/**
 * What a log line or a stored error summary says about an error: its name,
 * code and message, the message masked (then cut to max characters). Every
 * error that is logged or stored goes through this; the error itself is
 * kept for deciding what to do.
 */
export function describeError(
  err: unknown,
  max = 500,
): {
  name: string;
  code: string | null;
  message: string;
} {
  if (!(err instanceof Error)) {
    return {
      name: typeof err,
      code: null,
      message: redactCredentials(String(err)).slice(0, max),
    };
  }
  const coded = err as Error & { code?: unknown; errorCode?: unknown };
  const code = coded.code ?? coded.errorCode;
  return {
    name: err.name,
    code: typeof code === "string" ? code : null,
    message: redactCredentials(err.message).slice(0, max),
  };
}

/**
 * Marks the day's source object failed, with the error's masked message as
 * its errorSummary (fenced by the run lease). Best effort: the day's own
 * error is what the caller throws.
 */
export async function recordDayFailure(
  lease: Lease,
  sourceObjectId: string,
  err: unknown,
): Promise<void> {
  await lease
    .transaction((tx) =>
      tx.streamHatchetSourceObject.update({
        where: { id: sourceObjectId },
        data: {
          status: "failed",
          errorSummary: describeError(err, 1000).message,
        },
      }),
    )
    .catch(() => undefined);
}

export type RetryOptions = {
  /** What is being tried, for the log. */
  label: string;
  log: Log;
  /** Attempts in all (default 5). */
  maxAttempts?: number;
  /**
   * Try again only after an attempt that failed within this many ms: one
   * that ran longer is not run again (another long attempt could double the
   * time it takes, unseen).
   */
  retryWithinMs?: number | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
};

/**
 * Runs fn (given the attempt number, from 1) until it succeeds, a failure
 * is not retryable, or the attempts run out; waits 1, 2, 4… s in between.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  {
    label,
    log,
    maxAttempts = 5,
    retryWithinMs,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  }: RetryOptions,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const started = now();
    try {
      return await fn(attempt);
    } catch (err) {
      if (!isRetryable(err)) throw err;
      const elapsedMs = now() - started;
      const about = { label, attempt, elapsedMs, error: describeError(err) };
      if (retryWithinMs !== undefined && elapsedMs > retryWithinMs) {
        log("DB attempt failed after running too long, not retried", {
          ...about,
          retryWithinMs,
        });
        throw err;
      }
      if (attempt >= maxAttempts) {
        log("DB attempts used up, not retried", { ...about, maxAttempts });
        throw err;
      }
      const waitMs = 1000 * 2 ** (attempt - 1);
      log("DB retry", { ...about, nextAttempt: attempt + 1, waitMs });
      await sleep(waitMs);
    }
  }
}

/**
 * One day's write: one transaction, long enough for the biggest one
 * (Twitch, a few hundred thousand rows). Until it commits, readers see the
 * day as it was, and a failure leaves it so.
 */
export const DAY_TX = { timeout: 60 * 60_000, maxWait: 60_000 };
/** A day's transaction that failed after running longer is not run again. */
export const DAY_RETRY_WITHIN_MS = 2 * 60_000;

export type DayTransactionResult<T> = {
  result: T;
  /** Attempts it took (1 unless a quick failure was retried). */
  attempts: number;
  /** From the transaction's work being done to its commit returning. */
  commitMs: number;
  /** Every attempt, waits included. */
  totalMs: number;
};

/**
 * Runs body as one transaction fenced by the run lease (Lease.transaction),
 * within DAY_TX. A failure withRetry takes for a hiccup is tried again only
 * if the attempt failed within DAY_RETRY_WITHIN_MS. P2028 (out of time, or
 * could not start) is never tried again: doing the whole day again would
 * only run out again.
 */
export async function runDayTransaction<T>(
  lease: Lease,
  label: string,
  body: (tx: LeaseTx) => Promise<T>,
  {
    log,
    sleep,
    now = Date.now,
  }: {
    log: Log;
    sleep?: ((ms: number) => Promise<void>) | undefined;
    now?: (() => number) | undefined;
  },
): Promise<DayTransactionResult<T>> {
  const started = now();
  let attempts = 0;
  let bodyDone = started;
  const result = await withRetry<T>(
    (attempt) => {
      attempts = attempt;
      return lease
        .transaction(async (tx) => {
          const out = await body(tx);
          bodyDone = now();
          return out;
        }, DAY_TX)
        .catch((err: unknown) => {
          if (err instanceof Error && "code" in err && err.code === "P2028") {
            throw new NotRetried(
              `${label} gave up (P2028, ${DAY_TX.timeout / 60_000} min limit), not retried`,
              { cause: err },
            );
          }
          throw err;
        });
    },
    { label, log, retryWithinMs: DAY_RETRY_WITHIN_MS, sleep, now },
  );
  const done = now();
  return {
    result,
    attempts,
    commitMs: done - bodyDone,
    totalMs: done - started,
  };
}
