import { describe, expect, it } from "vitest";
import {
  DAY_RETRY_WITHIN_MS,
  DAY_TX,
  NotRetried,
  describeError,
  recordDayFailure,
  redactCredentials,
  runDayTransaction,
  withRetry,
} from "./db-retry";
import type { Lease, LeaseTx } from "./run-lease";

/** A clock the test moves, a sleep that only records, a log that records. */
function harness() {
  const clock = { t: 0 };
  const waits: number[] = [];
  const logs: {
    message: string;
    data?: Record<string, unknown> | undefined;
  }[] = [];
  return {
    clock,
    waits,
    logs,
    now: () => clock.t,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
    log: (message: string, data?: Record<string, unknown>) => {
      logs.push({ message, data });
    },
  };
}

/** An error as Prisma throws for a dropped connection. */
function connectionClosed(message = "Server has closed the connection.") {
  return Object.assign(new Error(message), {
    name: "PrismaClientKnownRequestError",
    code: "P1017",
  });
}

describe("withRetry", () => {
  it("logs every retry: label, attempt, time taken, error name, code and message without credentials", async () => {
    const h = harness();
    let calls = 0;
    const result = await withRetry(
      async (attempt) => {
        calls++;
        h.clock.t += 1500;
        if (attempt < 3) {
          throw connectionClosed(
            "Can't reach postgresql://app:s3cret@ep-x.neon.tech/neondb?password=hunter2 (connection)",
          );
        }
        return "ok";
      },
      {
        label: "Source marker running",
        log: h.log,
        sleep: h.sleep,
        now: h.now,
      },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(h.waits).toEqual([1000, 2000]);
    expect(h.logs).toEqual(
      [1, 2].map((attempt) => ({
        message: "DB retry",
        data: {
          label: "Source marker running",
          attempt,
          elapsedMs: 1500,
          nextAttempt: attempt + 1,
          waitMs: 1000 * 2 ** (attempt - 1),
          error: {
            name: "PrismaClientKnownRequestError",
            code: "P1017",
            message:
              "Can't reach postgresql://***@ep-x.neon.tech/neondb?password=*** (connection)",
          },
        },
      })),
    );
    expect(JSON.stringify(h.logs)).not.toMatch(/s3cret|hunter2/);
  });

  it("does not retry an error about the data, and logs nothing", async () => {
    const h = harness();
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new Error("Unique constraint failed");
        },
        { label: "x", log: h.log, sleep: h.sleep, now: h.now },
      ),
    ).rejects.toThrow("Unique constraint failed");
    expect(calls).toBe(1);
    expect(h.logs).toEqual([]);
  });

  it("never retries a NotRetried error, whatever its message", async () => {
    const h = harness();
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new NotRetried("gave up: connection timeout");
        },
        { label: "x", log: h.log, sleep: h.sleep, now: h.now },
      ),
    ).rejects.toBeInstanceOf(NotRetried);
    expect(calls).toBe(1);
  });

  it("does not run again an attempt that failed after running longer than retryWithinMs", async () => {
    const h = harness();
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          h.clock.t += DAY_RETRY_WITHIN_MS + 1;
          throw connectionClosed();
        },
        {
          label: "Day write",
          log: h.log,
          retryWithinMs: DAY_RETRY_WITHIN_MS,
          sleep: h.sleep,
          now: h.now,
        },
      ),
    ).rejects.toThrow("closed the connection");
    expect(calls).toBe(1);
    expect(h.waits).toEqual([]);
    expect(h.logs).toEqual([
      {
        message: "DB attempt failed after running too long, not retried",
        data: expect.objectContaining({
          label: "Day write",
          attempt: 1,
          elapsedMs: DAY_RETRY_WITHIN_MS + 1,
          retryWithinMs: DAY_RETRY_WITHIN_MS,
        }),
      },
    ]);
  });

  it("retries an attempt that failed quickly", async () => {
    const h = harness();
    let calls = 0;
    const result = await withRetry(
      async (attempt) => {
        calls++;
        h.clock.t += DAY_RETRY_WITHIN_MS;
        if (attempt === 1) throw connectionClosed();
        return attempt;
      },
      {
        label: "Day write",
        log: h.log,
        retryWithinMs: DAY_RETRY_WITHIN_MS,
        sleep: h.sleep,
        now: h.now,
      },
    );
    expect(result).toBe(2);
    expect(calls).toBe(2);
    expect(h.logs.map((l) => l.message)).toEqual(["DB retry"]);
  });

  it("stops after maxAttempts, saying so", async () => {
    const h = harness();
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw connectionClosed();
        },
        { label: "x", log: h.log, maxAttempts: 3, sleep: h.sleep, now: h.now },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(3);
    expect(h.logs.map((l) => l.message)).toEqual([
      "DB retry",
      "DB retry",
      "DB attempts used up, not retried",
    ]);
  });
});

describe("redactCredentials", () => {
  it("masks the user and password of any URL, and password= parameters", () => {
    expect(
      redactCredentials(
        "a postgres://u:p@h:5432/d b postgresql://only-user@h/d c?password=x&y=1",
      ),
    ).toBe(
      "a postgres://***@h:5432/d b postgresql://***@h/d c?password=***&y=1",
    );
    expect(redactCredentials("no secrets here")).toBe("no secrets here");
  });

  it("masks through the last @ of the word: a password with an @ or a / in it", () => {
    expect(redactCredentials("at postgres://u:p@ss@host:5432/db.")).toBe(
      "at postgres://***@host:5432/db.",
    );
    expect(redactCredentials("at postgresql://u:pa/ss@host/db x")).toBe(
      "at postgresql://***@host/db x",
    );
    expect(redactCredentials("postgres://u:a/b@c@host/db")).not.toMatch(
      /a\/b|b@c/,
    );
  });

  it("masks a password= value with an @ in it whole, in a URL without userinfo", () => {
    const out = redactCredentials(
      "at postgresql://db.example/app?password=first@second x",
    );
    expect(out).toBe("at postgresql://db.example/app?password=*** x");
    expect(out).not.toMatch(/first|second/);
    expect(
      redactCredentials("postgres://u:p@h/d?password=first@second&y=1"),
    ).toBe("postgres://***@h/d?password=***&y=1");
  });
});

describe("a failed day, as the importer logs and stores it", () => {
  const SECRET_URL = "postgresql://app:p@ss/w0rd@ep-x.neon.tech:5432/neondb";
  const failure = () =>
    Object.assign(
      new Error(`Can't reach database server at ${SECRET_URL} (connection)`),
      { name: "PrismaClientInitializationError", errorCode: "P1001" },
    );

  /**
   * The importer's handling of a day (workers/streamhatchet-profile-game.ts):
   * the day's transaction, on failure the source object marked failed, then
   * "Day failed" logged.
   */
  async function failDay(body: (clock: { t: number }) => Promise<void>) {
    const h = harness();
    const stored: unknown[] = [];
    let transactions = 0;
    const lease: Lease = {
      id: "run-1",
      renew: async () => undefined,
      release: async () => undefined,
      async transaction<T>(fn: (tx: LeaseTx) => Promise<T>): Promise<T> {
        transactions++;
        return fn({
          streamHatchetSourceObject: {
            update: async (args: unknown) => {
              stored.push(args);
              return {};
            },
          },
        } as unknown as LeaseTx);
      },
    };
    try {
      await runDayTransaction(lease, "Day write", () => body(h.clock), {
        log: h.log,
        sleep: h.sleep,
        now: h.now,
      });
      throw new Error("expected the day to fail");
    } catch (err) {
      await recordDayFailure(lease, "source-1", err);
      h.log("Day failed", { error: describeError(err, 2000).message });
    }
    return { h, stored, transactions };
  }

  const masked =
    "Can't reach database server at postgresql://***@ep-x.neon.tech:5432/neondb (connection)";

  it("attempts used up: no credentials in the retry logs, the Day failed log or the stored errorSummary", async () => {
    const { h, stored, transactions } = await failDay(async () => {
      throw failure();
    });
    // Five attempts, then the marker.
    expect(transactions).toBe(6);
    expect(stored).toEqual([
      {
        where: { id: "source-1" },
        data: { status: "failed", errorSummary: masked },
      },
    ]);
    expect(h.logs.map((l) => l.message)).toEqual([
      "DB retry",
      "DB retry",
      "DB retry",
      "DB retry",
      "DB attempts used up, not retried",
      "Day failed",
    ]);
    expect(h.logs.at(-1)?.data).toEqual({ error: masked });
    expect(JSON.stringify([stored, h.logs])).not.toMatch(/p@ss|w0rd|app:/);
  });

  it("a long attempt failed: no credentials in the logs or the stored errorSummary", async () => {
    const { h, stored, transactions } = await failDay(async (clock) => {
      clock.t += 40 * 60_000;
      throw failure();
    });
    // One attempt, then the marker.
    expect(transactions).toBe(2);
    expect(stored).toEqual([
      {
        where: { id: "source-1" },
        data: { status: "failed", errorSummary: masked },
      },
    ]);
    expect(h.logs.map((l) => l.message)).toEqual([
      "DB attempt failed after running too long, not retried",
      "Day failed",
    ]);
    expect(h.logs[0]?.data?.error).toEqual({
      name: "PrismaClientInitializationError",
      code: "P1001",
      message: masked,
    });
    expect(JSON.stringify([stored, h.logs])).not.toMatch(/p@ss|w0rd|app:/);
  });
});

describe("runDayTransaction", () => {
  /** A lease whose transactions run `attempt` for each try. */
  function fakeLease(
    attempt: (n: number, options: unknown) => Promise<void>,
  ): Lease & { options: unknown[] } {
    const options: unknown[] = [];
    let n = 0;
    return {
      id: "run-1",
      options,
      renew: async () => undefined,
      release: async () => undefined,
      async transaction<T>(
        fn: (tx: LeaseTx) => Promise<T>,
        opts?: { timeout?: number; maxWait?: number },
      ): Promise<T> {
        options.push(opts);
        await attempt(++n, opts);
        return fn({} as LeaseTx);
      },
    };
  }

  it("runs the day in one lease transaction within DAY_TX, and reports attempts and times", async () => {
    const h = harness();
    const lease = fakeLease(async () => {
      h.clock.t += 10;
    });
    const out = await runDayTransaction(
      lease,
      "Day write",
      async () => {
        h.clock.t += 500;
        return "rows";
      },
      { log: h.log, sleep: h.sleep, now: h.now },
    );
    expect(lease.options).toEqual([DAY_TX]);
    expect(out).toEqual({
      result: "rows",
      attempts: 1,
      commitMs: 0,
      totalMs: 510,
    });
  });

  it("retries a transaction that failed quickly, once more, logged", async () => {
    const h = harness();
    const lease = fakeLease(async (n) => {
      h.clock.t += 30_000;
      if (n === 1) throw connectionClosed();
    });
    const out = await runDayTransaction(
      lease,
      "Day write",
      async () => "rows",
      {
        log: h.log,
        sleep: h.sleep,
        now: h.now,
      },
    );
    expect(out.attempts).toBe(2);
    expect(h.logs.map((l) => l.message)).toEqual(["DB retry"]);
  });

  it("fails the day when a long transaction fails, without running it again", async () => {
    const h = harness();
    const lease = fakeLease(async () => {
      h.clock.t += 40 * 60_000;
      throw connectionClosed();
    });
    await expect(
      runDayTransaction(lease, "Day write", async () => "rows", {
        log: h.log,
        sleep: h.sleep,
        now: h.now,
      }),
    ).rejects.toThrow("closed the connection");
    expect(lease.options).toHaveLength(1);
  });

  it("never retries P2028, even a quick one", async () => {
    const h = harness();
    const lease = fakeLease(async () => {
      throw Object.assign(
        new Error(
          "Transaction API error: Unable to start a transaction in the given time (timeout).",
        ),
        { code: "P2028" },
      );
    });
    await expect(
      runDayTransaction(lease, "Day write", async () => "rows", {
        log: h.log,
        sleep: h.sleep,
        now: h.now,
      }),
    ).rejects.toThrow("Day write gave up (P2028, 60 min limit), not retried");
    expect(lease.options).toHaveLength(1);
    expect(h.logs).toEqual([]);
  });

  it("keeps P2028 final whatever the label says", async () => {
    const h = harness();
    const lease = fakeLease(async () => {
      throw Object.assign(new Error("Transaction already closed"), {
        code: "P2028",
      });
    });
    await expect(
      runDayTransaction(lease, "Connection timeout probe", async () => "rows", {
        log: h.log,
        sleep: h.sleep,
        now: h.now,
      }),
    ).rejects.toBeInstanceOf(NotRetried);
    expect(lease.options).toHaveLength(1);
  });
});
