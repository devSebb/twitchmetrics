import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryRaw, cacheGet, cacheSet, twitchSearch } = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  cacheGet: vi.fn(async (_key: string) => null as unknown),
  cacheSet: vi.fn(
    async (_key: string, _value: unknown, _ttlSeconds?: number) => undefined,
  ),
  twitchSearch: vi.fn(async () => []),
}));
vi.mock("@/server/db", () => ({ db: { $queryRaw: queryRaw } }));
vi.mock("@/server/services/cache", () => ({
  cacheGet,
  cacheSet,
  CACHE_TTL: { SEARCH_RESULTS: 120, SEARCH_RESULTS_STALE: 21_600 },
}));
vi.mock("@/app/api/_lib/rateLimit", () => ({
  rateLimitOrResponse: vi.fn(async () => null),
}));
vi.mock("@/server/adapters/twitch", () => ({
  twitchAdapter: { search: twitchSearch },
}));

import { GET } from "./route";

const sqlText = (sql: { sql?: string }) =>
  String(sql?.sql ?? "").replace(/\s+/g, " ");

const asmongold = {
  id: "asmongold-id",
  displayName: "Asmongold",
  slug: "asmongold",
  avatarUrl: null,
  totalFollowers: 3_600_000n,
  relevance: 1,
};

const search = (params: string) =>
  GET(new Request(`http://localhost/api/search?${params}`));

beforeEach(() => {
  cacheGet.mockReset();
  cacheGet.mockResolvedValue(null);
  cacheSet.mockReset();
  twitchSearch.mockClear();
  queryRaw.mockReset();
  queryRaw.mockImplementation((sql: { sql?: string }) =>
    Promise.resolve(
      sqlText(sql).includes('FROM "CreatorProfile" cp') ? [asmongold] : [],
    ),
  );
});

describe("GET /api/search", () => {
  it("stores the matches under the v6 key", async () => {
    await search("q=%40ZackRawrr&type=creators");

    expect(cacheGet).toHaveBeenCalledWith("search:v6:creators:@zackrawrr");
    expect(cacheSet).toHaveBeenCalledWith(
      "search:v6:creators:@zackrawrr",
      expect.objectContaining({ value: expect.anything() }),
      21_600,
    );
  });

  it("stores under one key what every spelling of a handle would find", async () => {
    await search("q=TestUserABC&type=creators");
    await search("q=testuserabc&type=creators");
    await search("q=%40TESTUSERABC&type=creators");

    expect(cacheGet.mock.calls.map(([key]) => key)).toEqual([
      "search:v6:creators:testuserabc",
      "search:v6:creators:testuserabc",
      "search:v6:creators:@testuserabc",
    ]);
    const [typed, plain, shouted] = queryRaw.mock.calls.map(
      ([sql]) => sql as { sql: string; values: unknown[] },
    );
    expect(plain!.values).toContain("testuserabc");
    expect(typed!.values).toEqual(plain!.values);
    expect(shouted!.values).toEqual(plain!.values);
    expect(typed!.sql).toBe(plain!.sql);
  });

  it("looks creators up unmerged, the closest match before followers", async () => {
    await search("q=%40ZackRawrr&type=creators");

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const text = sqlText(queryRaw.mock.calls[0]![0] as { sql: string });
    expect(text).toContain(
      'FROM "CreatorProfile" cp WHERE cp."mergedIntoId" IS NULL AND (',
    );
    expect(text).not.toContain('cp."listed"');
    expect(text).toMatch(
      /ORDER BY relevance DESC, cp\."totalFollowers" DESC, cp\.id LIMIT 10\s*$/,
    );
  });

  it("answers in the same shape, and skips Twitch when a creator matched", async () => {
    const response = await search("q=zackrawrr");

    expect(await response.json()).toEqual({
      data: {
        creators: [{ ...asmongold, totalFollowers: "3600000" }],
        games: [],
        untrackedCreators: [],
      },
      meta: { query: "zackrawrr", totalResults: 1 },
    });
    expect(twitchSearch).not.toHaveBeenCalled();
    expect(
      cacheGet.mock.calls.some(([key]) =>
        String(key).startsWith("search:untracked:"),
      ),
    ).toBe(false);
  });

  it("searches games literally, escaping wildcards only for ILIKE", async () => {
    await search("q=%40Zack_Rawrr&type=games");

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sql = queryRaw.mock.calls[0]![0] as {
      sql: string;
      values: unknown[];
    };
    expect(sqlText(sql)).toContain(
      `FROM "Game" g WHERE g."searchText" % ? OR g."searchText" ILIKE '%' || ? || '%' ORDER BY relevance DESC, g."currentViewers" DESC LIMIT 10`,
    );
    expect(sql.values).toEqual(["@Zack_Rawrr", "@Zack_Rawrr", "@Zack\\_Rawrr"]);
  });

  it("cuts a long query to 100 characters, after trimming", async () => {
    const cut = "a".repeat(100);

    const response = await search(`q=%20%20${cut}bbbb&type=games`);

    expect((await response.json()).meta.query).toBe(cut);
    const sql = queryRaw.mock.calls[0]![0] as { values: unknown[] };
    expect(sql.values).toEqual([cut, cut, cut]);
  });

  it("asks Twitch under the unchanged v1 key when no creator matched", async () => {
    queryRaw.mockResolvedValue([]);

    const response = await search("q=nobodyhere&type=creators");

    expect(cacheGet).toHaveBeenCalledWith("search:untracked:v1:nobodyhere");
    expect(twitchSearch).toHaveBeenCalledWith("nobodyhere", 5);
    expect((await response.json()).data.untrackedCreators).toEqual([]);
  });
});
