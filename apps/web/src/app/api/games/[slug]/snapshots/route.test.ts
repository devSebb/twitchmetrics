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

// A Twitch reading every half hour for eight days: 100 viewers, except the
// expired high exactly 24 hours before the end and a high inside the day.
const readings: SeriesReading[] = Array.from({ length: 8 * 48 + 1 }, (_, i) => {
  const time = end - i * SLOT_MS;
  return {
    platform: "twitch",
    live: false,
    at: new Date(time),
    viewers: time === end - DAY_MS ? 9_000 : i === 10 ? 700 : 100,
    channels: 1,
  };
});

const get = async (period: string) => {
  const response = await GET(
    new Request(
      `http://localhost/api/games/cs2/snapshots?period=${period}&until=${UNTIL}`,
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
  it("leaves the slot exactly 24 hours old out of the 24h chart", async () => {
    const body = await get("24h");

    expect(body.data.slots).toHaveLength(48);
    expect(body.data.slots[0]).toBe("2026-12-13T15:30:00.000Z");
    expect(body.data.slots.at(-1)).toBe(UNTIL);
    expect(body.meta.summary.peakViewers).toBe(700);
    expect(body.meta.summary.peakViewers24h.total).toBe(700);
  });

  it("keeps the whole 7d window, both ends included", async () => {
    const body = await get("7d");

    expect(body.data.slots).toHaveLength(7 * 48 + 1);
    expect(body.data.slots[0]).toBe("2026-12-07T15:00:00.000Z");
    expect(body.meta.summary.peakViewers).toBe(9_000);
    expect(body.meta.summary.peakViewers24h.total).toBe(700);
  });

  it("does not serve a 24h answer cached before the window changed", async () => {
    const stale = { data: "stale", meta: {} };
    cacheGet.mockImplementation(async (key: string) =>
      key === `game:cs2:series2:24h:${UNTIL}` ? stale : null,
    );

    const body = await get("24h");

    expect(body.meta.summary.peakViewers).toBe(700);
  });
});
