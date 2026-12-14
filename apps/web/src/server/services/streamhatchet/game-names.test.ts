import { describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@twitchmetrics/database";
import {
  gameIdForName,
  indexGamesByName,
  STREAMHATCHET_GAME_NAME_OVERRIDES,
  streamHatchetNamesFor,
  streamHatchetNamesForGame,
} from "./game-names";

/**
 * Stream Hatchet spells game names however its export does, and renamed many
 * in October 2026 (IGDB re-run). Every reader resolves names with these rules.
 */

describe("indexGamesByName", () => {
  it("matches regardless of case and spacing", () => {
    const index = indexGamesByName([
      { id: "game-1", name: "Counter-Strike 2" },
      { id: "game-2", name: " SEKIRO: SHADOWS DIE TWICE" },
    ]);

    expect(index.get("counter-strike 2")).toBe("game-1");
    expect(index.get("sekiro: shadows die twice")).toBe("game-2");
  });

  it("keeps the first game when two names normalise alike", () => {
    const index = indexGamesByName([
      { id: "first", name: "VALORANT" },
      { id: "second", name: "Valorant" },
    ]);

    expect(index.get("valorant")).toBe("first");
  });

  it("resolves the names SH files games under", () => {
    const index = indexGamesByName(
      [{ id: "cs2", name: "Counter-Strike 2" }],
      [{ name: "Counter-Strike", gameId: "cs2" }],
    );

    expect(index.get("counter-strike")).toBe("cs2");
  });

  it("lets a catalog name win over an alias", () => {
    const index = indexGamesByName(
      [{ id: "ow", name: "Overwatch" }],
      [{ name: "Overwatch", gameId: "ow2" }],
    );

    expect(index.get("overwatch")).toBe("ow");
  });

  it("drops an alias two games claim", () => {
    const index = indexGamesByName(
      [],
      [
        { name: "Lineage", gameId: "lineage" },
        { name: "Lineage", gameId: "lineage-2" },
      ],
    );

    expect(index.has("lineage")).toBe(false);
  });
});

describe("gameIdForName", () => {
  const index = indexGamesByName(
    [
      { id: "sports", name: "Sports" },
      { id: "helldivers", name: "HELLDIVERS 2" },
    ],
    [
      { name: "Animals", gameId: "animals-zoos" },
      { name: "Helldivers II", gameId: "helldivers" },
    ],
  );

  it("never matches a YouTube video category on YouTube", () => {
    expect(gameIdForName(index, "Sports", "yt")).toBeUndefined();
    expect(gameIdForName(index, "Sports", "ytg")).toBeUndefined();
    expect(gameIdForName(index, "Animals", "youtube")).toBeUndefined();
  });

  it("keeps the same names on Twitch and Kick, where they are categories", () => {
    expect(gameIdForName(index, "Sports", "twitch")).toBe("sports");
    expect(gameIdForName(index, "Animals", "kick")).toBe("animals-zoos");
  });

  it("resolves the spelling before and after a rename to one game", () => {
    expect(gameIdForName(index, "Helldivers II", "twitch")).toBe("helldivers");
    expect(gameIdForName(index, "Helldivers 2", "twitch")).toBe("helldivers");
  });
});

describe("streamHatchetNamesFor", () => {
  const games = [
    { id: "cs2", name: "Counter-Strike 2" },
    { id: "ow2", name: "Overwatch 2" },
  ];

  it("adds the names SH's discovery tied to the game", () => {
    const sources = {
      games,
      aliases: [{ name: "Counter-Strike", gameId: "cs2" }],
    };
    expect(
      streamHatchetNamesFor(
        "cs2",
        sources,
        indexGamesByName(sources.games, sources.aliases),
      ),
    ).toEqual(["Counter-Strike 2", "Counter-Strike"]);
  });

  it("drops an alias another game claims too", () => {
    const sources = {
      games,
      aliases: [
        { name: "Overwatch", gameId: "ow2" },
        { name: "Overwatch", gameId: "cs2" },
      ],
    };
    expect(
      streamHatchetNamesFor(
        "ow2",
        sources,
        indexGamesByName(sources.games, sources.aliases),
      ),
    ).toEqual(["Overwatch 2"]);
  });
});

describe("STREAMHATCHET_GAME_NAME_OVERRIDES", () => {
  it("names slugs, not display names", () => {
    for (const slug of Object.values(STREAMHATCHET_GAME_NAME_OVERRIDES)) {
      expect(slug).toMatch(/^[a-z0-9-]+$/);
    }
  });
});

describe("streamHatchetNamesForGame with warm caches", () => {
  const since = new Date(Date.now() - 86_400_000);

  /** One catalog game; each call gets its own client, so its own caches. */
  async function warmWorker() {
    const games = [{ id: "old", name: "Old Game", slug: "old-game" }];
    const mappings: { platformGameName: string; gameId: string }[] = [];
    const spellings = ["OLD GAME"];
    const findGames = vi.fn(async () => [...games]);
    const findGame = vi.fn(async ({ where }: { where: { id: string } }) => {
      const game = games.find(({ id }) => id === where.id);
      return game ? { id: game.id } : null;
    });
    // Like the real scan, only returns spellings of the keys it was asked for.
    const scanRollups = vi.fn(async (query: Prisma.Sql) =>
      spellings
        .map((gameName) => ({ gameName, key: gameName.toLowerCase() }))
        .filter(({ key }) =>
          query.values.some(
            (value) => Array.isArray(value) && value.includes(key),
          ),
        ),
    );
    const db = {
      game: { findMany: findGames, findUnique: findGame },
      platformGameMapping: { findMany: vi.fn(async () => [...mappings]) },
      $queryRaw: scanRollups,
    } as unknown as PrismaClient;
    const lookup = (id: string) => streamHatchetNamesForGame(db, id, since);
    await lookup("old");
    return {
      games,
      mappings,
      spellings,
      findGames,
      findGame,
      scanRollups,
      lookup,
    };
  }

  it("finds games added after warmup on their first concurrent visit", async () => {
    const worker = await warmWorker();
    worker.games.push(
      { id: "new", name: "New Game", slug: "new-game" },
      { id: "other", name: "Other Game", slug: "other-game" },
    );
    worker.mappings.push({ platformGameName: "New Alias", gameId: "new" });
    worker.spellings.push("NEW GAME", "new alias", "OTHER GAME");

    const [first, second, other] = await Promise.all([
      worker.lookup("new"),
      worker.lookup("new"),
      worker.lookup("other"),
    ]);

    const names = ["New Game", "New Alias", "NEW GAME", "new alias"];
    for (const result of [first, second]) {
      expect(result.all.sort()).toEqual([...names].sort());
      expect(result.youtube.sort()).toEqual([...names].sort());
    }
    expect(other.all.sort()).toEqual(["OTHER GAME", "Other Game"]);
    expect(worker.findGames).toHaveBeenCalledTimes(2);
    expect(worker.scanRollups).toHaveBeenCalledTimes(2);

    const verified = worker.findGame.mock.calls.length;
    expect((await worker.lookup("new")).all.sort()).toEqual([...names].sort());
    expect((await worker.lookup("old")).all.sort()).toEqual([
      "OLD GAME",
      "Old Game",
    ]);
    expect(worker.findGame).toHaveBeenCalledTimes(verified);
    expect(worker.findGames).toHaveBeenCalledTimes(2);
    expect(worker.scanRollups).toHaveBeenCalledTimes(2);
  });

  it("checks an unknown ID without reloading the catalog or rescanning", async () => {
    const worker = await warmWorker();

    expect(await worker.lookup("missing")).toEqual({ all: [], youtube: [] });
    expect(worker.findGame).toHaveBeenCalledWith({
      where: { id: "missing" },
      select: { id: true },
    });
    expect(worker.findGames).toHaveBeenCalledTimes(1);
    expect(worker.scanRollups).toHaveBeenCalledTimes(1);
  });

  it("does not re-check a cached game whose name belongs to another", async () => {
    const games = [
      { id: "first", name: "Same Name", slug: "same-name" },
      { id: "second", name: "same name", slug: "same-name-2" },
    ];
    const findGames = vi.fn(async () => games);
    const findGame = vi.fn(async () => ({ id: "second" }));
    const db = {
      game: { findMany: findGames, findUnique: findGame },
      platformGameMapping: { findMany: vi.fn(async () => []) },
      $queryRaw: vi.fn(async () => []),
    } as unknown as PrismaClient;

    await streamHatchetNamesForGame(db, "first", since);

    expect(await streamHatchetNamesForGame(db, "second", since)).toEqual({
      all: [],
      youtube: [],
    });
    expect(findGame).not.toHaveBeenCalled();
    expect(findGames).toHaveBeenCalledTimes(1);
  });
});
