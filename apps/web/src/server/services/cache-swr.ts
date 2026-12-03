import { after } from "next/server";
import { cacheGet, cacheSet } from "@/server/services/cache";
import { createLogger } from "@/lib/logger";

const log = createLogger("cache-swr");

type Stored<T> = { value: T; storedAt: number };

/** Keys this server instance is already refreshing. */
const refreshing = new Set<string>();

/**
 * A cached value that never makes a visitor wait for its refresh.
 *
 * Younger than `freshSeconds`: served as is. Older, but still kept
 * (`keepSeconds`): served as is, and reloaded after the response has been
 * sent, so the next visitor gets the new value. Only a key nobody has asked
 * for within `keepSeconds` is loaded while the visitor waits.
 *
 * For results that are slow to compute and change with the daily imports,
 * where a list that is a few hours old is the same list.
 */
export async function cacheGetOrRefresh<T>(
  key: string,
  opts: { freshSeconds: number; keepSeconds: number },
  load: () => Promise<T>,
): Promise<T> {
  const stored = await cacheGet<Stored<T>>(key);
  const usable =
    stored !== null &&
    typeof stored === "object" &&
    typeof stored.storedAt === "number" &&
    "value" in stored;

  const loadAndStore = async (): Promise<T> => {
    const value = await load();
    await cacheSet<Stored<T>>(
      key,
      { value, storedAt: Date.now() },
      Math.max(opts.freshSeconds, opts.keepSeconds),
    );
    return value;
  };

  if (!usable) return loadAndStore();

  const ageSeconds = (Date.now() - stored.storedAt) / 1000;
  if (ageSeconds >= opts.freshSeconds && !refreshing.has(key)) {
    refreshing.add(key);
    runAfterResponse(async () => {
      try {
        await loadAndStore();
      } catch (err) {
        log.warn({ err, key }, "Background cache refresh failed");
      } finally {
        refreshing.delete(key);
      }
    });
  }
  return stored.value;
}

/**
 * Next keeps the function alive for `after` work once the response is sent.
 * Outside a request (scripts, tests) there is nothing to keep alive: run it.
 */
function runAfterResponse(task: () => Promise<void>): void {
  try {
    after(task);
  } catch {
    void task();
  }
}
