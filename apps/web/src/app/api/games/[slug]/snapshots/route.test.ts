import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { findUnique, cacheGet, cacheSet, loadGameSeries } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  loadGameSeries: vi.fn(),
}));
vi.mock("@/server/db", () => ({ db: { game: { findUnique } } }));
vi.mock("@/server/services/cache", () => ({
  cacheGet,
  cacheSet,
  CACHE_TTL: { GAME_SNAPSHOTS: 60 },
}));
vi.mock("@/server/services/game-series-load", () => ({ loadGameSeries }));

import {
  buildGameSeries,
  SLOT_MS,
  type SeriesReading,
} from "@/server/services/game-viewer-series";
import { GET } from "./route";

const UNTIL = "2026-12-14T15:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const end = Date.parse(UNTIL);

// A Twitch reading every half hour for 30 days and the half hour before:
// 100 viewers, except a high exactly 1, 7 and 30 days before the end (each
// expired for the period of that length) and one inside the last day.
const highs = new Map([
  [end - DAY_MS, 9_000],
  [end - 7 * DAY_MS, 50_000],
  [end - 30 * DAY_MS, 900_000],
  [end - 10 * SLOT_MS, 700],
]);
const readings: SeriesReading[] = Array.from(
  { length: 30 * 48 + 2 },
  (_, i) => {
    const time = end - i * SLOT_MS;
    return {
      platform: "twitch",
      live: false,
      at: new Date(time),
      viewers: highs.get(time) ?? 100,
      channels: 1,
    };
  },
);

const get = async (period: string, until = UNTIL) => {
  const response = await GET(
    new Request(
      `http://localhost/api/games/cs2/snapshots?period=${period}&until=${until}`,
    ),
    { params: Promise.resolve({ slug: "cs2" }) },
  );
  expect(response.status).toBe(200);
  return response.json();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T15:10:00Z"));
  findUnique.mockReset().mockResolvedValue({ id: "game-id" });
  cacheGet.mockReset().mockResolvedValue(null);
  cacheSet.mockReset();
  loadGameSeries
    .mockReset()
    .mockImplementation(
      async (_db: unknown, input: { since: Date; until: Date }) =>
        buildGameSeries({ readings, since: input.since, until: input.until }),
    );
});
afterEach(() => {
  vi.useRealTimers();
});

describe("GET /api/games/[slug]/snapshots", () => {
  it.each([
    // average: the slots' sum over their count
    ["24h", 48, "2026-12-13T15:30:00.000Z", 113, 700],
    ["7d", 336, "2026-12-07T15:30:00.000Z", 128, 9_000],
    ["30d", 1_440, "2026-11-14T15:30:00.000Z", 141, 50_000],
  ])(
    "answers %s with its %i slots and nothing from the expired one",
    async (period, count, first, average, peak) => {
      // On the half hour, and seven minutes after it.
      for (const until of [UNTIL, "2026-12-14T15:07:00.000Z"]) {
        const body = await get(period, until);

        expect(body.data.slots).toHaveLength(count);
        expect(body.data.slots[0]).toBe(first);
        expect(body.data.slots.at(-1)).toBe(UNTIL);
        expect(body.meta.summary.avgViewers.total).toBe(average);
        expect(body.meta.summary.peakViewers).toBe(peak);
        expect(body.meta.summary.peakViewers24h.total).toBe(700);
      }
    },
  );

  it.each(["24h", "7d", "30d"])(
    "does not serve a %s answer cached before the window changed",
    async (period) => {
      const stale = { data: "stale", meta: {} };
      cacheGet.mockImplementation(async (key: string) =>
        key === `game:cs2:series2:${period}:${UNTIL}` ||
        key === `game:cs2:series3:${period}:${UNTIL}`
          ? stale
          : null,
      );

      const body = await get(period);

      expect(body.meta.period).toBe(period);
      expect(body.data.slots.at(-1)).toBe(UNTIL);
      expect(cacheSet).toHaveBeenCalledWith(
        `game:cs2:series4:${period}:${UNTIL}`,
        expect.anything(),
        60,
      );
    },
  );
});
