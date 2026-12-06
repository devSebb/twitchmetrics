import { beforeEach, describe, expect, it, vi } from "vitest";

// --- Mocks (vi.hoisted: vi.mock factories run before module-level consts) ---
const { queryRaw, findMany, cacheGet, cacheSet } = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  findMany: vi.fn(async () => []),
  cacheGet: vi.fn(async (_key: string) => null as unknown),
  cacheSet: vi.fn(
    async (_key: string, _value: unknown, _ttlSeconds?: number) => undefined,
  ),
}));
vi.mock("@/server/db", () => ({
  db: { $queryRaw: queryRaw, creatorProfile: { findMany } },
}));
vi.mock("@/server/services/cache", () => ({
  cacheGet,
  cacheSet,
  CACHE_TTL: {
    CREATOR_LIST: 120,
    CREATOR_LIST_STALE: 86_400,
    CREATOR_TOTAL: 3600,
    CREATOR_TOTAL_STALE: 604_800,
  },
}));

import {
  listPublicCreators,
  ListOffsetOutOfRangeError,
  maxListPage,
  MAX_LIST_OFFSET,
  type CreatorListParams,
} from "./creator-list";

const params = (overrides: Partial<CreatorListParams> = {}) =>
  ({
    page: 1,
    limit: 32,
    sort: "followers",
    platform: null,
    game: null,
    query: null,
    view: "grid",
    ...overrides,
  }) satisfies CreatorListParams;

/** $queryRaw serves the id query then the count query, in call order. */
function mockQueries({ ids = [], total }: { ids?: string[]; total: number }) {
  queryRaw.mockReset();
  queryRaw.mockImplementation((sql: { strings?: string[]; sql?: string }) => {
    const text = String(sql?.sql ?? sql?.strings?.join("") ?? "");
    if (text.includes("COUNT(*)"))
      return Promise.resolve([{ total: BigInt(total) }]);
    return Promise.resolve(ids.map((id) => ({ id })));
  });
}

beforeEach(() => {
  cacheGet.mockReset();
  cacheGet.mockResolvedValue(null);
  cacheSet.mockReset();
  findMany.mockClear();
});

describe("total count caching", () => {
  it("skips the COUNT query when the total key is warm", async () => {
    mockQueries({ total: 593_000 });
    cacheGet.mockImplementation(async (key: string) =>
      key.startsWith("creators:total:")
        ? { value: 593_000, storedAt: Date.now() }
        : null,
    );

    const result = await listPublicCreators(params({ page: 40 }));

    expect(result.meta.total).toBe(593_000);
    const countCalls = queryRaw.mock.calls.filter(([sql]) =>
      String(sql?.sql ?? "").includes("COUNT(*)"),
    );
    expect(countCalls).toHaveLength(0);
  });

  it("runs the COUNT query on a cold key and caches it as a number", async () => {
    mockQueries({ total: 593_000 });

    await listPublicCreators(params({ page: 40 }));

    expect(cacheSet).toHaveBeenCalledWith(
      "creators:total:v2:all",
      { value: 593_000, storedAt: expect.any(Number) },
      604_800,
    );
  });

  it("keys the total per platform", async () => {
    mockQueries({ total: 42 });
    await listPublicCreators(params({ platform: "twitch" }));
    expect(cacheGet).toHaveBeenCalledWith("creators:total:v2:twitch");
  });

  it("never caches a filtered total", async () => {
    mockQueries({ total: 7 });
    await listPublicCreators(params({ query: "ninja" }));

    expect(
      cacheGet.mock.calls.filter(([key]) =>
        String(key).startsWith("creators:total:"),
      ),
    ).toHaveLength(0);
    expect(
      cacheSet.mock.calls.filter(([key]) =>
        String(key).startsWith("creators:total:"),
      ),
    ).toHaveLength(0);
    expect(
      queryRaw.mock.calls.filter(([sql]) =>
        String(sql?.sql ?? "").includes("COUNT(*)"),
      ),
    ).toHaveLength(1);
  });
});

describe("deep pagination cap", () => {
  it("serves the last page within the cap", async () => {
    mockQueries({ total: 593_000 });
    await expect(listPublicCreators(params({ page: 500 }))).resolves.toEqual(
      expect.objectContaining({ data: [] }),
    );
  });

  it("rejects the first page past the cap, for any limit", async () => {
    mockQueries({ total: 593_000 });
    await expect(listPublicCreators(params({ page: 501 }))).rejects.toThrow(
      ListOffsetOutOfRangeError,
    );
    await expect(
      listPublicCreators(params({ page: 161, limit: 100 })),
    ).rejects.toThrow(ListOffsetOutOfRangeError);
    expect(maxListPage(32)).toBe(500);
    expect(maxListPage(100)).toBe(MAX_LIST_OFFSET / 100);
  });

  it("clamps totalPages so the grid cannot link past the cap", async () => {
    mockQueries({ total: 593_000 });
    const result = await listPublicCreators(params({ page: 500 }));
    expect(result.meta.totalPages).toBe(500);
    expect(result.meta.hasMore).toBe(false);
  });

  it("leaves totalPages alone for a short list", async () => {
    mockQueries({ total: 100 });
    const result = await listPublicCreators(params());
    expect(result.meta.totalPages).toBe(4);
    expect(result.meta.hasMore).toBe(true);
  });
});

describe("serving a stored list while it is recomputed", () => {
  const stored = (ageSeconds: number) => ({
    value: { data: [], meta: { total: 7 } },
    storedAt: Date.now() - ageSeconds * 1000,
  });

  it("serves a list younger than 2 minutes without a query", async () => {
    mockQueries({ total: 593_000 });
    cacheGet.mockImplementation(async (key: string) =>
      key.startsWith("creators:list:") ? stored(30) : null,
    );

    const result = await listPublicCreators(params({ sort: "trending" }));

    expect(result.meta.total).toBe(7);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("serves an older list at once and recomputes it afterwards", async () => {
    mockQueries({ total: 593_000 });
    cacheGet.mockImplementation(async (key: string) =>
      key.startsWith("creators:list:") ? stored(600) : null,
    );

    const result = await listPublicCreators(params({ sort: "trending" }));
    expect(result.meta.total).toBe(7);

    await vi.waitFor(() =>
      expect(
        cacheSet.mock.calls.some(([key]) =>
          String(key).startsWith("creators:list:"),
        ),
      ).toBe(true),
    );
    const [, value, ttl] = cacheSet.mock.calls.find(([key]) =>
      String(key).startsWith("creators:list:"),
    )!;
    expect(
      (value as { value: { meta: { total: number } } }).value.meta.total,
    ).toBe(593_000);
    expect(ttl).toBe(86_400);
  });

  it("keeps deep pages and free-text lists for 2 minutes only", async () => {
    mockQueries({ total: 593_000 });
    await listPublicCreators(params({ page: 9 }));
    await listPublicCreators(params({ query: "ninja" }));

    const listTtls = cacheSet.mock.calls
      .filter(([key]) => String(key).startsWith("creators:list:"))
      .map(([, , ttl]) => ttl);
    expect(listTtls).toEqual([120, 120]);
  });
});

describe("platform tab follower count", () => {
  const creator = (
    accounts: {
      platform: string;
      followerCount: bigint | null;
      otherChannelsFollowerCount?: bigint | null;
      subscriberCount?: bigint | null;
    }[],
  ) => ({
    id: "kai",
    displayName: "Kai Cenat",
    slug: "kaicenat",
    avatarUrl: null,
    primaryPlatform: "twitch",
    totalFollowers: 93_500_000n,
    state: "unclaimed",
    snapshotTier: "tier1",
    lastStreamAt: null,
    platformAccounts: accounts.map((a) => ({
      platformUsername: "kaicenat",
      otherChannelsFollowerCount: null,
      subscriberCount: null,
      ...a,
    })),
    growthRollups: [],
  });

  it("adds the creator's other channels, like the header cell", async () => {
    mockQueries({ ids: ["kai"], total: 1 });
    findMany.mockResolvedValueOnce([
      creator([
        {
          platform: "youtube",
          followerCount: 25_300_000n,
          otherChannelsFollowerCount: 17_600_000n,
        },
      ]),
    ] as never);

    const result = await listPublicCreators(params({ platform: "youtube" }));

    expect(result.data[0]?.displayFollowers).toBe("42900000");
  });

  it("keeps the channel's own count when no other channel is known", async () => {
    mockQueries({ ids: ["kai"], total: 1 });
    findMany.mockResolvedValueOnce([
      creator([{ platform: "twitch", followerCount: 25_400_000n }]),
    ] as never);

    const result = await listPublicCreators(params({ platform: "twitch" }));

    expect(result.data[0]?.displayFollowers).toBe("25400000");
  });

  it("falls back to subscriberCount, then 0, when nothing else is known", async () => {
    mockQueries({ ids: ["kai"], total: 1 });
    findMany.mockResolvedValueOnce([
      creator([
        { platform: "youtube", followerCount: null, subscriberCount: 7n },
        { platform: "kick", followerCount: null },
      ]),
    ] as never);
    const youtube = await listPublicCreators(params({ platform: "youtube" }));
    expect(youtube.data[0]?.displayFollowers).toBe("7");

    mockQueries({ ids: ["kai"], total: 1 });
    findMany.mockResolvedValueOnce([
      creator([{ platform: "kick", followerCount: null }]),
    ] as never);
    const kick = await listPublicCreators(params({ platform: "kick" }));
    expect(kick.data[0]?.displayFollowers).toBe("0");
  });

  it("shows the stored total on the all-platforms list", async () => {
    mockQueries({ ids: ["kai"], total: 1 });
    findMany.mockResolvedValueOnce([
      creator([
        {
          platform: "youtube",
          followerCount: 25_300_000n,
          otherChannelsFollowerCount: 17_600_000n,
        },
      ]),
    ] as never);

    const result = await listPublicCreators(params());

    expect(result.data[0]?.displayFollowers).toBe("93500000");
  });
});

describe("trending order", () => {
  const sqlText = (sql: { sql?: string }) => String(sql?.sql ?? "");

  it("reads the first pages from the growth rows, not a full sort", async () => {
    queryRaw.mockReset();
    queryRaw.mockImplementation((sql: { sql?: string }) => {
      const text = sqlText(sql);
      if (text.includes("COUNT(*)"))
        return Promise.resolve([{ total: 593_000n }]);
      return Promise.resolve(
        Array.from({ length: 32 }, (_, i) => ({ id: `rising-${i}` })),
      );
    });

    await listPublicCreators(params({ sort: "trending" }));

    const idQueries = queryRaw.mock.calls
      .map(([sql]) => sqlText(sql))
      .filter((text) => !text.includes("COUNT(*)"));
    expect(idQueries).toHaveLength(1);
    expect(idQueries[0]).toContain('FROM "CreatorGrowthRollup" cgr');
  });

  it("fills a page the rising creators do not fill with the flat ones", async () => {
    queryRaw.mockReset();
    queryRaw.mockImplementation((sql: { sql?: string }) => {
      const text = sqlText(sql);
      if (text.includes("COUNT(*)"))
        return Promise.resolve([{ total: 593_000n }]);
      if (text.includes("NOT EXISTS"))
        return Promise.resolve(
          Array.from({ length: 22 }, (_, i) => ({ id: `flat-${i}` })),
        );
      return Promise.resolve(
        Array.from({ length: 10 }, (_, i) => ({ id: `rising-${i}` })),
      );
    });
    findMany.mockClear();

    await listPublicCreators(params({ sort: "trending", page: 2 }));

    const flatQuery = queryRaw.mock.calls.find(([sql]) =>
      sqlText(sql).includes("NOT EXISTS"),
    )!;
    // 22 rows wanted, from the start of the flat band.
    expect((flatQuery[0] as { values: unknown[] }).values.slice(-2)).toEqual([
      22, 0,
    ]);
    const where = (
      findMany.mock.calls[0] as unknown as [{ where: { id: { in: string[] } } }]
    )[0].where;
    expect(where.id.in).toHaveLength(32);
    expect(where.id.in[0]).toBe("rising-0");
    expect(where.id.in[31]).toBe("flat-21");
  });

  it("runs the full sort when a page reaches the falling creators", async () => {
    queryRaw.mockReset();
    queryRaw.mockImplementation((sql: { sql?: string }) => {
      const text = sqlText(sql);
      if (text.includes("COUNT(*)")) return Promise.resolve([{ total: 3n }]);
      if (text.includes("ORDER BY COALESCE("))
        return Promise.resolve([{ id: "a" }, { id: "b" }, { id: "c" }]);
      return Promise.resolve([{ id: "a" }]);
    });

    await listPublicCreators(
      params({
        sort: "trending",
        game: { id: "g", slug: "small-game", name: "Small Game" },
      }),
    );

    expect(
      queryRaw.mock.calls.filter(([sql]) =>
        sqlText(sql).includes("ORDER BY COALESCE("),
      ),
    ).toHaveLength(1);
  });

  it("runs the full sort for deep pages", async () => {
    mockQueries({ total: 593_000 });
    await listPublicCreators(params({ sort: "trending", page: 200 }));
    const idQueries = queryRaw.mock.calls
      .map(([sql]) => sqlText(sql))
      .filter((text) => !text.includes("COUNT(*)"));
    expect(idQueries).toHaveLength(1);
    expect(idQueries[0]).toContain("ORDER BY COALESCE(");
  });
});
