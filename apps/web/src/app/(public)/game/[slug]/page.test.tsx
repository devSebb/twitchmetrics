import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { findUnique, loadGameSeries, components } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  loadGameSeries: vi.fn(),
  // Stand-ins: the page's element tree is read, never rendered.
  components: {
    GameHeader: () => null,
    GamePlatformChart: () => null,
    BroadcastLanguages: () => null,
    GameTopChannels: () => null,
    GameRecentStreams: () => null,
    GameClips: () => null,
    GameMetricStrip: () => null,
    EditorialSections: () => null,
    AppearanceProvider: () => null,
  },
}));
vi.mock("@/components/game", () => components);
vi.mock("@/components/game/GameHeader", () => components);
vi.mock("@/components/ui/Appearance", () => components);
vi.mock("@/components/creator/EditorialSections", () => components);
vi.mock("@/server/db", () => ({ db: { game: { findUnique } } }));
vi.mock("@/server/services/game-series-load", () => ({ loadGameSeries }));
// For the 7d API the page's figures are compared with.
vi.mock("@/server/services/cache", () => ({
  cacheGet: async () => null,
  cacheSet: async () => {},
  CACHE_TTL: { GAME_SNAPSHOTS: 60 },
}));
vi.mock("@/server/services/game-platform-metrics", () => ({
  getGamePlatformMetrics: async () => null,
  captionSince: () => "",
}));
vi.mock("@/server/services/game-top-channels", () => ({
  liveTopChannelWhere: () => ({}),
  selectDisplayTopChannels: () => [],
}));
vi.mock("@/server/services/game-most-watched", () => ({
  getGameMostWatched: async () => null,
}));
vi.mock("@/server/services/game-recent-streams", () => ({
  getGameRecentStreams: async () => null,
}));
vi.mock("@/server/services/rankings", () => ({
  hasGameRanking: async () => false,
}));
vi.mock("@/server/services/creator-streaming-stats", () => ({
  getLastCompleteStatsDay: async () => new Date("2026-12-13T00:00:00Z"),
}));

import { buildGameSeries, SLOT_MS } from "@/server/services/game-viewer-series";
import { GET } from "@/app/api/games/[slug]/snapshots/route";
import GamePage from "./page";

type Props = Record<string, any>;

/** The props of every element of one component, anywhere in the tree. */
function propsOf(node: unknown, type: unknown): Props[] {
  if (Array.isArray(node)) return node.flatMap((n) => propsOf(n, type));
  if (node === null || typeof node !== "object") return [];
  if (!isValidElement<Props>(node)) {
    return propsOf(Object.values(node), type);
  }
  return [
    ...(node.type === type ? [node.props] : []),
    ...propsOf(Object.values(node.props) as ReactNode[], type),
  ];
}

const game = {
  id: "bgmi-id",
  name: "BGMI",
  slug: "bgmi",
  vertical: "gaming",
  genres: [],
  coverImageUrl: null,
  developer: null,
  publisher: null,
  releaseDate: null,
  currentViewers: 0,
  currentChannels: 0,
  peakViewers24h: 0,
  avgViewers7d: 0,
  avgLiveChannels: 0,
  viewerSnapshots: [] as unknown[],
  broadcastLanguages: [],
  topChannels: [],
  clips: [],
};
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const render = () => GamePage({ params: Promise.resolve({ slug: "bgmi" }) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T15:17:42Z"));
  findUnique.mockReset().mockResolvedValue(game);
  // Simulate a nonempty loader result without a header snapshot.
  loadGameSeries
    .mockReset()
    .mockImplementation(
      async (_db: unknown, input: { since: Date; until: Date }) =>
        buildGameSeries({
          readings: [
            {
              platform: "youtube",
              live: false,
              at: new Date(input.until.getTime() - SLOT_MS),
              viewers: 500,
              channels: 3,
            },
          ],
          since: input.since,
          until: input.until,
        }),
    );
});
afterEach(() => {
  vi.useRealTimers();
});

describe("game page without a live snapshot", () => {
  it("still loads the week's series, ending at the current half hour", async () => {
    const page = await render();

    const until = new Date("2026-12-14T15:00:00Z");
    expect(loadGameSeries).toHaveBeenCalledWith(expect.anything(), {
      gameId: "bgmi-id",
      since: new Date(until.getTime() - WEEK_MS + SLOT_MS),
      until,
    });
    const [header] = propsOf(page, components.GameHeader);
    expect(header?.game.windowMetrics.peakViewers.total).toBe(500);
    expect(header?.game.lastUpdatedAt).toBeNull();
  });

  it("pins both charts to the header's half hour and data", async () => {
    const page = await render();

    const charts = propsOf(page, components.GamePlatformChart);
    expect(charts.map((chart) => chart.metric)).toEqual([
      "viewers",
      "channels",
    ]);
    for (const chart of charts) {
      expect(chart.until).toBe("2026-12-14T15:00:00.000Z");
      expect(chart.initialData.series.until).toBe(chart.until);
      expect(chart.initialData.summary.peakViewers24h.total).toBe(500);
    }
  });

  it("shows the figures the 7d API answers, without the expired half hour", async () => {
    // A reading in every half hour: a high exactly seven days before the
    // end, which has expired, and one in the first slot inside.
    const until = Date.parse("2026-12-14T15:00:00Z");
    const readings = Array.from({ length: 7 * 48 + 1 }, (_, i) => ({
      platform: "twitch" as const,
      live: false,
      at: new Date(until - i * SLOT_MS),
      viewers: i === 7 * 48 ? 9_000_000 : i === 7 * 48 - 1 ? 700 : 100,
      channels: 1,
    }));
    loadGameSeries.mockImplementation(
      async (_db: unknown, input: { since: Date; until: Date }) =>
        buildGameSeries({
          readings,
          since: input.since,
          until: input.until,
        }),
    );

    const page = await render();
    const [header] = propsOf(page, components.GameHeader);
    const [chart] = propsOf(page, components.GamePlatformChart);
    const response = await GET(
      new Request(
        `http://localhost/api/games/bgmi/snapshots?period=7d&until=${chart!.until}`,
      ),
      { params: Promise.resolve({ slug: "bgmi" }) },
    );
    const api = await response.json();

    expect(api.data.slots).toHaveLength(336);
    expect(chart!.initialData.series).toEqual(api.data);
    expect(chart!.initialData.summary).toEqual(api.meta.summary);
    expect(header?.game.windowMetrics.peakViewers.total).toBe(
      api.meta.summary.peakViewers24h.total,
    );
    // (700 + 335 * 100) / 336
    expect(api.meta.summary.avgViewers.total).toBe(102);
    expect(header?.game.windowMetrics.avgViewers.total).toBe(102);
    expect(api.meta.summary.peakViewers).toBe(700);
  });

  it("has no header figures or chart data when the files are empty too", async () => {
    loadGameSeries.mockResolvedValue({ slots: [], viewers: {}, channels: {} });

    const page = await render();

    const [header] = propsOf(page, components.GameHeader);
    expect(header?.game.windowMetrics).toBeNull();
    const charts = propsOf(page, components.GamePlatformChart);
    expect(charts.map((chart) => chart.initialData)).toEqual([null, null]);
  });
});
