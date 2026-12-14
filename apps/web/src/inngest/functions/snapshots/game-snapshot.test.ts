import { beforeEach, describe, expect, it, vi } from "vitest";

// A late retry of an older slot must not publish over a newer one.
const m = vi.hoisted(() => {
  const tx = {
    $queryRaw: vi.fn(),
    gamePlatformViewerSnapshot: { findMany: vi.fn(async () => []) },
    gameViewerSnapshot: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      createMany: vi.fn(),
    },
    game: { update: vi.fn() },
    gameBroadcastLanguage: { deleteMany: vi.fn() },
    gameTopChannel: { deleteMany: vi.fn() },
  };
  const prisma = {
    $transaction: (run: (client: typeof tx) => unknown) => run(tx),
    gameClip: { deleteMany: vi.fn() },
  };
  return { tx, prisma, liveStats: vi.fn(), clips: vi.fn(async () => []) };
});

vi.mock("@twitchmetrics/database", () => ({ prisma: m.prisma }));
vi.mock("@/server/adapters/twitch", () => ({
  fetchClipsByGame: m.clips,
  twitchAdapter: { fetchGameLiveStats: m.liveStats },
}));
vi.mock("../../client", () => ({ inngest: { createFunction: vi.fn() } }));
vi.mock("@/lib/logger", () => ({ createLogger: () => ({}) }));
vi.mock("@/server/services/cache", () => ({ cacheInvalidate: vi.fn() }));
vi.mock("@/server/services/ingestion/runs", () => ({
  executeIngestionRun: vi.fn(),
}));

import { snapshotTrackedGame } from "./game-snapshot";

const TEN = new Date("2026-12-14T10:00:00Z");
const ELEVEN = new Date("2026-12-14T11:00:00Z");
const game = {
  id: "game-1",
  slug: "game-one",
  twitchGameId: "1",
  coverImageUrl: null,
  igdbId: null,
};

let rows: { snapshotAt: Date; totalViewers: number; totalChannels: number }[];

function run(slotAt: Date, viewerCount: number) {
  m.liveStats.mockResolvedValueOnce({
    viewerCount,
    channelCount: viewerCount / 100,
    truncated: false,
    snapshotAt: slotAt,
    streams: [],
  });
  return snapshotTrackedGame(game, new Map(), slotAt);
}

const publications = () =>
  [
    m.tx.game.update,
    m.tx.gameBroadcastLanguage.deleteMany,
    m.tx.gameTopChannel.deleteMany,
    m.clips,
    m.prisma.gameClip.deleteMany,
  ].map((spy) => spy.mock.calls.length);

beforeEach(() => {
  vi.clearAllMocks();
  rows = [];
  m.tx.gameViewerSnapshot.createMany.mockImplementation(({ data }) => {
    const [row] = data;
    if (!rows.some((old) => +old.snapshotAt === +row.snapshotAt))
      rows.push(row);
  });
  m.tx.gameViewerSnapshot.findMany.mockImplementation(async () => rows);
  m.tx.gameViewerSnapshot.findFirst.mockImplementation(
    async ({ where }) =>
      rows.find((row) => row.snapshotAt > where.snapshotAt.gt) ?? null,
  );
});

describe("snapshotTrackedGame slot ordering", () => {
  it("keeps the 11:00 publication when the 10:00 run is retried", async () => {
    await run(TEN, 100);
    await run(ELEVEN, 900);
    await run(TEN, 5000);

    expect(m.tx.game.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          currentViewers: 900,
          currentChannels: 9,
          peakViewers24h: 900,
        }),
      }),
    );
    expect(publications()).toEqual([2, 2, 2, 2, 2]);
    expect(rows.map((row) => row.totalViewers)).toEqual([100, 900]);
  });

  it("publishes a same-slot retry after locking the game row", async () => {
    await run(ELEVEN, 900);
    await run(ELEVEN, 900);

    expect(publications()).toEqual([2, 2, 2, 2, 2]);
    const { findFirst } = m.tx.gameViewerSnapshot;
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { gameId: game.id, snapshotAt: { gt: ELEVEN } },
      }),
    );
    expect(m.tx.$queryRaw.mock.calls[0]?.[0].join("?")).toMatch(
      /"Game"[\s\S]*FOR (NO KEY )?UPDATE/i,
    );
    expect(m.tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      findFirst.mock.invocationCallOrder[0]!,
    );
  });
});
