import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyVertical,
  NON_GAME_CATEGORIES,
} from "@/lib/constants/categories";
import {
  type CatalogGame,
  type CreateInput,
  type TwitchCategory,
  type TwitchIdentity,
  catalogGameDays,
  dataDayCandidates,
  dataDayWindow,
  decideCreate,
  displayHours,
  exactMinutes,
  findGameGaps,
  isContentCategory,
  loadDataDay,
  loadTopGames,
  nameProblem,
  parseParityArgs,
  safeCell,
  safeErrorMessage,
  TOP_GAMES_LIMIT,
  twitchTokenRequest,
  windowDays,
  YOUTUBE_PLATFORM_CODES,
} from "./game-discovery";
import {
  gameIdForName,
  indexGamesByName,
  normalizePopularGameName,
  YOUTUBE_VIDEO_CATEGORIES,
} from "./game-names";

/**
 * The rules workers/check-site-parity.ts and workers/create-sh-game-pages.ts
 * share. The two queries (loadDataDay, loadTopGames) run against stubs
 * here: the tests read the SQL text and the bound values, and no Postgres
 * executes them.
 */

describe("windowDays", () => {
  it("gives 30 days ending on the day, newest first", () => {
    const days = windowDays("2026-12-13", 30);

    expect(days).toHaveLength(30);
    expect(days[0]).toBe("2026-12-13");
    expect(days[1]).toBe("2026-12-12");
    expect(days[29]).toBe("2026-11-14");
    expect([...days].sort().reverse()).toEqual(days);
    expect(new Set(days).size).toBe(30);
  });

  it("crosses a month and a year boundary", () => {
    expect(windowDays("2026-03-02", 4)).toEqual([
      "2026-03-02",
      "2026-03-01",
      "2026-02-28",
      "2026-02-27",
    ]);
    expect(windowDays("2027-01-01", 2)).toEqual(["2027-01-01", "2026-12-31"]);
  });

  it("defaults to 30 days", () => {
    expect(windowDays("2026-12-13")).toHaveLength(30);
  });

  it("refuses anything that is not a real ISO day", () => {
    expect(() => windowDays("yesterday")).toThrow();
    expect(() => windowDays("2026-02-30")).toThrow();
    expect(() => windowDays("2026-12-13T05:00:00Z")).toThrow();
  });
});

describe("dataDayWindow", () => {
  it("ends before today (UTC) and starts 10 days earlier", () => {
    expect(dataDayWindow(new Date("2026-12-14T00:00:00Z"))).toEqual({
      from: "2026-12-04",
      before: "2026-12-14",
    });
    expect(dataDayWindow(new Date("2026-12-13T23:59:59.999Z"))).toEqual({
      from: "2026-12-03",
      before: "2026-12-13",
    });
  });

  it("crosses a month and a year boundary", () => {
    expect(dataDayWindow(new Date("2027-01-02T12:00:00Z"))).toEqual({
      from: "2026-12-23",
      before: "2027-01-02",
    });
  });

  it("takes the day in UTC, whatever offset the time was written in", () => {
    // 23:30 on the 13th in New York is 04:30 on the 14th in UTC.
    expect(dataDayWindow(new Date("2026-12-13T23:30:00-05:00")).before).toBe(
      "2026-12-14",
    );
  });
});

describe("dataDayCandidates", () => {
  it("gives the 10 complete UTC days before today, newest first", () => {
    const days = dataDayCandidates(new Date("2026-12-14T00:30:00Z"));

    expect(days).toEqual([
      "2026-12-13",
      "2026-12-12",
      "2026-12-11",
      "2026-12-10",
      "2026-12-09",
      "2026-12-08",
      "2026-12-07",
      "2026-12-06",
      "2026-12-05",
      "2026-12-04",
    ]);
    expect(days).not.toContain("2026-12-14");
  });

  it("covers dataDayWindow: from its `from` up to the day before its `before`", () => {
    for (const now of [
      new Date("2026-12-14T00:00:00Z"),
      new Date("2026-12-13T23:59:59.999Z"),
      new Date("2027-01-02T12:00:00Z"),
    ]) {
      const days = dataDayCandidates(now);
      const { from, before } = dataDayWindow(now);

      expect(days).toHaveLength(10);
      expect(days[9]).toBe(from);
      expect(days.every((day) => day >= from && day < before)).toBe(true);
      expect(windowDays(before, 2)[1]).toBe(days[0]);
    }
  });

  it("takes today in UTC, whatever offset the time was written in", () => {
    // 23:30 on the 13th in New York is 04:30 on the 14th in UTC.
    expect(dataDayCandidates(new Date("2026-12-13T23:30:00-05:00"))[0]).toBe(
      "2026-12-13",
    );
  });
});

// A stub in place of the database, not Postgres, for loadDataDay. It reads
// the two bound parameters in the order the query binds them (the candidate
// days, then the game file's platforms) and the channel platform out of the
// SQL text, and answers as the SQL should: the newest candidate day with a
// game row on one of those platforms and a channel row on that platform. It
// proves what is sent and what that leaves, not that Postgres runs the SQL.
type DayRow = [platform: string, day: string];
const dayRows = (platform: string, ...days: string[]): DayRow[] =>
  days.map((day) => [platform, day]);
const dataDayClient = (fixture: { game: DayRow[]; channel: DayRow[] }) => {
  const seen = { sql: "", values: [] as unknown[] };
  return {
    seen,
    $queryRaw: async <T>(query: TemplateStringsArray, ...values: unknown[]) => {
      seen.sql = query.join("?");
      seen.values = values;
      const [candidates, gamePlatforms] = values as [string[], string[]];
      const channelPlatform = /ch\.platform = '([a-z]+)'/.exec(seen.sql)?.[1];
      const shared = candidates
        .filter(
          (day) =>
            fixture.game.some(
              ([platform, date]) =>
                date === day && gamePlatforms.includes(platform),
            ) &&
            fixture.channel.some(
              ([platform, date]) =>
                date === day &&
                (channelPlatform === undefined || platform === channelPlatform),
            ),
        )
        .sort();
      const last = shared[shared.length - 1];
      return [{ day: last ? new Date(`${last}T00:00:00Z`) : null }] as T;
    },
  };
};

describe("loadDataDay", () => {
  const client = dataDayClient;
  // The day before yesterday, yesterday, today (partial) and a future day,
  // as seen at 00:30 UTC on the 14th.
  const days = ["2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"];
  const twitch = (...list: string[]) => dayRows("twitch", ...list);
  const now = new Date("2026-12-14T00:30:00Z");

  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves out today and a future day: the previous day is the data day", async () => {
    const db = client({ game: twitch(...days), channel: twitch(...days) });

    expect(await loadDataDay(db, now)).toBe("2026-12-13");
  });

  it("leaves out the 13th while it is still the 13th in UTC", async () => {
    const db = client({ game: twitch(...days), channel: twitch(...days) });

    expect(await loadDataDay(db, new Date("2026-12-13T23:59:59Z"))).toBe(
      "2026-12-12",
    );
  });

  it("takes the newest day both files hold, not the earlier of two newest days", async () => {
    // The newest days are the 13th and the 12th; the earlier, the 12th, is
    // a day the game file does not hold.
    const db = client({
      game: twitch("2026-12-11", "2026-12-13"),
      channel: twitch("2026-12-11", "2026-12-12"),
    });

    expect(await loadDataDay(db, now)).toBe("2026-12-11");
  });

  it("takes the 12th when the game file reaches the 13th and the channel file the 12th", async () => {
    const db = client({
      game: twitch("2026-12-11", "2026-12-12", "2026-12-13"),
      channel: twitch("2026-12-11", "2026-12-12"),
    });

    expect(await loadDataDay(db, now)).toBe("2026-12-12");
  });

  it("has no data day when the two files share no day", async () => {
    expect(
      await loadDataDay(
        client({ game: twitch("2026-12-13"), channel: twitch("2026-12-12") }),
        now,
      ),
    ).toBeNull();
    expect(
      await loadDataDay(client({ game: [], channel: twitch(...days) }), now),
    ).toBeNull();
    expect(
      await loadDataDay(client({ game: twitch(...days), channel: [] }), now),
    ).toBeNull();
    // Shared, but today: not a complete day.
    expect(
      await loadDataDay(
        client({ game: twitch(...days), channel: twitch("2026-12-14") }),
        now,
      ),
    ).toBeNull();
  });

  it("never returns a day only one file holds", async () => {
    const lists = [
      ["2026-12-13"],
      ["2026-12-12"],
      ["2026-12-11", "2026-12-13"],
      ["2026-12-11", "2026-12-12"],
      ["2026-12-05", "2026-12-09", "2026-12-13"],
      ["2026-12-04"],
      [],
    ];
    for (const game of lists) {
      for (const channel of lists) {
        const day = await loadDataDay(
          client({ game: twitch(...game), channel: twitch(...channel) }),
          now,
        );
        const shared = game.filter((d) => channel.includes(d)).sort();

        expect(day).toBe(shared[shared.length - 1] ?? null);
      }
    }
  });

  it("binds the 10 candidate days and the game file's platforms, with no database clock", async () => {
    const db = client({ game: twitch(...days), channel: twitch(...days) });
    await loadDataDay(db, now);

    expect(db.seen.values).toEqual([
      dataDayCandidates(now),
      ["twitch", "kick", "yt"],
    ]);
    expect(db.seen.values[0]).toHaveLength(10);
    expect(db.seen.values[0]).not.toContain("2026-12-14");
    expect(db.seen.sql).toContain("FROM unnest(?::date[]) AS c(day)");
    expect(db.seen.sql).not.toMatch(/now\(\)|interval|current_date/i);
  });

  it("constrains the platform and the day by equality on both files", async () => {
    const db = client({ game: twitch(...days), channel: twitch(...days) });
    await loadDataDay(db, now);

    expect(db.seen.sql).toContain(
      `EXISTS (SELECT 1 FROM "ShGameDaily" g WHERE g.platform = ANY(?::text[]) AND g.date = c.day)`,
    );
    expect(db.seen.sql).toContain(
      `EXISTS (SELECT 1 FROM "ShChannelDaily" ch WHERE ch.platform = 'twitch' AND ch.date = c.day)`,
    );
    // No read of either table without its platform.
    expect(db.seen.sql.match(/"Sh(Game|Channel)Daily"/g)).toHaveLength(2);
    expect(db.seen.sql.match(/\.platform = /g)).toHaveLength(2);
  });

  it("counts a game day on any of the game file's platforms, a channel day on Twitch only", async () => {
    expect(
      await loadDataDay(
        client({
          game: dayRows("kick", "2026-12-13"),
          channel: twitch("2026-12-13"),
        }),
        now,
      ),
    ).toBe("2026-12-13");
    expect(
      await loadDataDay(
        client({
          game: twitch("2026-12-12", "2026-12-13"),
          channel: [...dayRows("kick", "2026-12-13"), ...twitch("2026-12-12")],
        }),
        now,
      ),
    ).toBe("2026-12-12");
  });

  it("reads only the 10 days before today", async () => {
    expect(
      await loadDataDay(
        client({
          game: twitch("2026-12-03"),
          channel: twitch("2026-12-03"),
        }),
        now,
      ),
    ).toBeNull();
    expect(
      await loadDataDay(
        client({
          game: twitch("2026-12-04"),
          channel: twitch("2026-12-04"),
        }),
        now,
      ),
    ).toBe("2026-12-04");
  });

  it("reads the day whether the driver returns a Date or a string", async () => {
    const answering = (day: unknown) => ({
      $queryRaw: async <T>() => [{ day }] as T,
    });

    expect(await loadDataDay(answering("2026-12-12"), now)).toBe("2026-12-12");
    expect(
      await loadDataDay(answering(new Date("2026-12-12T00:00:00Z")), now),
    ).toBe("2026-12-12");
    expect(await loadDataDay(answering(null), now)).toBeNull();
    expect(await loadDataDay({ $queryRaw: async <T>() => [] as T }, now)).toBe(
      null,
    );
  });

  it("uses the current time when called with the client only", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);

    expect(
      await loadDataDay(
        client({ game: twitch(...days), channel: twitch(...days) }),
      ),
    ).toBe("2026-12-13");
  });
});

describe("catalogGameDays", () => {
  it("gives the 30 days ending on the data day", () => {
    const window = catalogGameDays("2026-12-12");

    expect(window).toEqual({ ok: true, days: windowDays("2026-12-12", 30) });
  });

  it("fails without a data day, with the reason and no days", () => {
    const window = catalogGameDays(null);

    expect(window).toEqual({
      ok: false,
      reason:
        "no day both the game file and the Twitch daily channel file hold in the last 10 complete UTC days",
    });
    expect(window).not.toHaveProperty("days");
  });

  it("fails when the files share no day, and never takes the channel day", async () => {
    // What check-site-parity does: the channel file's newest day is the
    // 12th, the game file holds the 13th only.
    const window = catalogGameDays(
      await loadDataDay(
        dataDayClient({
          game: dayRows("twitch", "2026-12-13"),
          channel: dayRows("twitch", "2026-12-12"),
        }),
        new Date("2026-12-14T00:30:00Z"),
      ),
    );

    expect(window.ok).toBe(false);
    expect(JSON.stringify(window)).not.toContain("2026-12-12");
  });
});

describe("loadTopGames", () => {
  type GameRow = {
    platform: string;
    date: string;
    gameName: string;
    minutesWatched: bigint;
  };
  // btrim, regexp_replace('\s+', ' ', 'g') and lower, as the query writes
  // them.
  const sqlKey = (name: string) =>
    name
      .replace(/^ +| +$/g, "")
      .replace(/\s+/g, " ")
      .toLowerCase();
  // A stub in place of the database, not Postgres. It records the SQL and
  // the bound values, and answers by applying the query's rules to the
  // fixture rows with those values: the days, the exclusion (platform code
  // and normalised name), the sum per name, the order (minutes, then the
  // name by code unit, which is "C" order for ASCII) and the limit. It
  // proves what is sent and what that leaves, not that Postgres runs the SQL.
  const client = (fixture: GameRow[]) => {
    const seen = { sql: "", values: [] as unknown[] };
    return {
      seen,
      $queryRaw: async <T>(
        query: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        seen.sql = query.join("?");
        seen.values = values;
        const [days, codes, categories, limit] = values as [
          string[],
          string[],
          string[],
          number,
        ];
        const sums = new Map<string, bigint>();
        for (const row of fixture) {
          if (!days.includes(row.date) || row.gameName === "") continue;
          if (
            codes.includes(row.platform) &&
            categories.includes(sqlKey(row.gameName))
          ) {
            continue;
          }
          sums.set(
            row.gameName,
            (sums.get(row.gameName) ?? 0n) + row.minutesWatched,
          );
        }
        return [...sums]
          .sort(([aName, a], [bName, b]) =>
            a !== b ? (a < b ? 1 : -1) : aName < bName ? -1 : 1,
          )
          .slice(0, limit)
          .map(([gameName, minutes]) => ({ gameName, minutes })) as T;
      },
    };
  };
  const days = windowDays("2026-12-13", 3);
  const row = (
    platform: string,
    gameName: string,
    minutesWatched: bigint,
    date = "2026-12-13",
  ): GameRow => ({ platform, date, gameName, minutesWatched });

  it("leaves YouTube's video categories out in WHERE, before the sum, the order and the limit", async () => {
    const db = client([]);
    await loadTopGames(db, days, 5);
    const sql = db.seen.sql.replace(/\s+/g, " ");
    const at = (text: string) => {
      expect(sql).toContain(text);
      return sql.indexOf(text);
    };

    expect(sql).toContain(
      String.raw`AND NOT ( platform = ANY(?::text[]) AND lower(regexp_replace(btrim("gameName"), '\s+', ' ', 'g')) = ANY(?::text[]) )`,
    );
    expect(at("WHERE date = ANY(?::date[])")).toBeLessThan(at("AND NOT ("));
    // Both leading index columns, including all supported YouTube codes.
    expect(sql).toContain(
      "AND platform IN ('twitch', 'kick', 'yt', 'ytg', 'youtube')",
    );
    expect(at("AND NOT (")).toBeLessThan(at(`GROUP BY "gameName"`));
    expect(at(`GROUP BY "gameName"`)).toBeLessThan(at("ORDER BY"));
    expect(at("ORDER BY")).toBeLessThan(at("LIMIT ?"));
    // One WHERE, one GROUP BY: no outer query filters after the limit.
    expect(sql.match(/\bWHERE\b/g)).toHaveLength(1);
    expect(sql.match(/\bSELECT\b/g)).toHaveLength(1);
  });

  it("sends the regular expression with its backslash", async () => {
    const db = client([]);
    await loadTopGames(db, days);

    // As game-names.ts normalizedGameNameSql sends it: '\s+', not 's+'.
    expect(db.seen.sql).toContain(String.raw`'\s+', ' ', 'g'`);
    expect(db.seen.sql).not.toContain("'s+'");
  });

  it("binds the days, the YouTube codes, the category keys and the limit", async () => {
    const db = client([]);
    await loadTopGames(db, days, 5);

    expect(db.seen.values).toEqual([
      days,
      ["yt", "ytg", "youtube"],
      [...YOUTUBE_VIDEO_CATEGORIES],
      5,
    ]);
    expect(db.seen.values[2]).toContain("sports");
    expect(db.seen.values[1]).not.toContain("twitch");
    expect(db.seen.values[1]).not.toContain("kick");

    await loadTopGames(db, days);
    expect(db.seen.values[3]).toBe(TOP_GAMES_LIMIT);
  });

  it("binds category keys the SQL normalisation leaves as they are", () => {
    for (const key of YOUTUBE_VIDEO_CATEGORIES) {
      expect(key).toMatch(/^[\x20-\x7e]+$/);
      expect(sqlKey(key)).toBe(key);
      expect(normalizePopularGameName(key)).toBe(key);
    }
  });

  it("gives a YouTube category no place in the top, and keeps the Twitch category of that name", async () => {
    const fixture = [
      row("yt", "Sports", 1_000_000n),
      row("yt", "  SPORTS ", 900_000n),
      row("ytg", "Music", 800_000n),
      row("youtube", "Gaming", 700_000n),
      row("twitch", "Sports", 500n),
      row("kick", "Sports", 100n, "2026-12-12"),
      row("yt", "Minecraft", 300n),
      row("twitch", "Minecraft", 400n),
      row("twitch", "Chess", 50n),
    ];

    // The YouTube rows take none of the two places.
    expect(await loadTopGames(client(fixture), days, 2)).toEqual([
      { gameName: "Minecraft", minutes: 700n },
      // Twitch and Kick only: YouTube's 1,000,000 are not in the sum.
      { gameName: "Sports", minutes: 600n },
    ]);
    expect(await loadTopGames(client(fixture), days, 10)).toEqual([
      { gameName: "Minecraft", minutes: 700n },
      { gameName: "Sports", minutes: 600n },
      { gameName: "Chess", minutes: 50n },
    ]);
  });

  it("keeps a YouTube game, and a name that is no YouTube category", async () => {
    expect(
      await loadTopGames(
        client([
          row("yt", "Minecraft", 300n),
          row("yt", "Sports Story", 200n),
          row("twitch", "Music", 100n),
          row("twitch", "", 999n),
          row("twitch", "Old", 999n, "2026-12-01"),
        ]),
        days,
      ),
    ).toEqual([
      { gameName: "Minecraft", minutes: 300n },
      { gameName: "Sports Story", minutes: 200n },
      { gameName: "Music", minutes: 100n },
    ]);
  });

  it("orders by exact minutes, then by the name in C collation, in SQL", async () => {
    const db = client([
      row("twitch", "apex", 9007199254740993n),
      row("twitch", "Zelda", 9007199254740993n),
      row("twitch", "Big", 9007199254740994n),
    ]);

    expect(await loadTopGames(db, days)).toEqual([
      { gameName: "Big", minutes: 9007199254740994n },
      { gameName: "Zelda", minutes: 9007199254740993n },
      { gameName: "apex", minutes: 9007199254740993n },
    ]);
    expect(db.seen.sql).toContain(
      `ORDER BY sum("minutesWatched") DESC, "gameName" COLLATE "C" ASC`,
    );
    expect(db.seen.sql).toContain(`sum("minutesWatched") AS minutes`);
    expect(db.seen.sql).not.toMatch(/float|::numeric|round\(/i);
  });

  it("keeps the rows in the order the database gave, with exact minutes", async () => {
    const answered = [
      { gameName: "Small", minutes: 1n },
      { gameName: "Big", minutes: { toFixed: () => "9007199254740993" } },
      { gameName: "Middle", minutes: 500 },
    ];

    expect(
      await loadTopGames({ $queryRaw: async <T>() => answered as T }, days),
    ).toEqual([
      { gameName: "Small", minutes: 1n },
      { gameName: "Big", minutes: 9007199254740993n },
      { gameName: "Middle", minutes: 500n },
    ]);
  });
});

describe("YOUTUBE_PLATFORM_CODES", () => {
  const index = indexGamesByName([{ id: "sports-id", name: "Sports" }]);

  it("are the codes game-names.ts takes for YouTube", () => {
    expect(YOUTUBE_PLATFORM_CODES).toEqual(["yt", "ytg", "youtube"]);
    for (const code of YOUTUBE_PLATFORM_CODES) {
      expect(gameIdForName(index, "Sports", code)).toBeUndefined();
      expect(gameIdForName(index, "  SPORTS ", code)).toBeUndefined();
    }
  });

  it("leave the Twitch and Kick category of the same name a game", () => {
    for (const code of ["twitch", "kick"]) {
      expect(YOUTUBE_PLATFORM_CODES).not.toContain(code);
      expect(gameIdForName(index, "Sports", code)).toBe("sports-id");
    }
  });
});

describe("exactMinutes", () => {
  it("keeps integers exact, whatever the driver returns", () => {
    expect(exactMinutes(120n)).toBe(120n);
    expect(exactMinutes(120)).toBe(120n);
    // Prisma's Decimal, for sum() of a bigint column.
    expect(exactMinutes({ toFixed: () => "9007199254740993" })).toBe(
      9007199254740993n,
    );
  });

  it("refuses anything that is not an integer", () => {
    expect(() => exactMinutes(1.5)).toThrow();
    expect(() => exactMinutes({ toFixed: () => "1.5" })).toThrow();
    expect(() => exactMinutes(null)).toThrow();
    expect(() => exactMinutes("120")).toThrow();
  });
});

describe("displayHours", () => {
  it("rounds minutes to hours", () => {
    expect(displayHours(89n)).toBe(1);
    expect(displayHours(90n)).toBe(2);
    expect(displayHours(6_000_000n)).toBe(100_000);
  });
});

describe("findGameGaps", () => {
  const games = [
    { id: "g-chat", name: "Just Chatting", slug: "just-chatting" },
    { id: "g-cs2", name: "Counter-Strike 2", slug: "counter-strike-2" },
    { id: "g-hd2", name: "HELLDIVERS 2", slug: "helldivers-2-1" },
    { id: "g-dq", name: "Dragon Quest", slug: "dragon-quest" },
    { id: "g-dq3", name: "Dragon Quest III", slug: "dragon-quest-iii" },
    { id: "g-metin", name: "Metin2", slug: "metin2" },
  ];
  const mappings = [
    { gameId: "g-cs2", platformGameName: "Counter-Strike" },
    { gameId: "g-cs2", platformGameName: null },
    // One alias, two games.
    { gameId: "g-dq", platformGameName: "Torneko" },
    { gameId: "g-dq3", platformGameName: " torneko " },
    // One alias, the same game twice.
    { gameId: "g-dq3", platformGameName: "DQ3" },
    { gameId: "g-dq3", platformGameName: "dq3" },
    // A catalog name, claimed as an alias by two other games.
    { gameId: "g-dq", platformGameName: "Helldivers 2" },
    { gameId: "g-dq3", platformGameName: "Helldivers 2" },
    // Discovery ties "Metin 2" to one game, the override below to another.
    { gameId: "g-dq", platformGameName: "Metin 2" },
  ];
  const overrides = {
    "Helldivers II": "helldivers-2-1",
    "Metin 2": "metin2",
    // Its slug is not in the catalog above.
    Stalzone: "stalcraft-x",
  };
  const top = [
    { gameName: "Just Chatting", minutes: 9000n },
    { gameName: "  counter-strike   2 ", minutes: 8000n },
    { gameName: "Counter-Strike", minutes: 7000n },
    { gameName: "Helldivers II", minutes: 6000n },
    { gameName: "Dragon Warrior", minutes: 5000n },
    { gameName: "Sports", minutes: 4500n },
    { gameName: "Ghost of Tsushima", minutes: 4000n },
    { gameName: "Stalzone", minutes: 3000n },
    { gameName: "Gran Turismo 7", minutes: 2000n },
    { gameName: "Torneko", minutes: 1500n },
    { gameName: "Helldivers 2", minutes: 1400n },
    { gameName: "DQ3", minutes: 1300n },
    { gameName: "Metin 2", minutes: 1200n },
  ];
  const result = findGameGaps({ top, games, mappings, overrides });
  const gapNames = result.gaps.map((gap) => gap.gameName);
  const gapAt = (rank: number, gameName: string, minutes: bigint) => ({
    rank,
    gameName,
    minutes,
    aliasConflict: false,
  });

  it("finds the games with no page, with their rank and exact minutes", () => {
    expect(result.gaps).toEqual([
      gapAt(5, "Dragon Warrior", 5000n),
      gapAt(6, "Sports", 4500n),
      gapAt(7, "Ghost of Tsushima", 4000n),
      gapAt(8, "Stalzone", 3000n),
      gapAt(9, "Gran Turismo 7", 2000n),
      { ...gapAt(10, "Torneko", 1500n), aliasConflict: true },
      { ...gapAt(13, "Metin 2", 1200n), aliasConflict: true },
    ]);
  });

  it("knows a catalog name whatever its case and spacing", () => {
    expect(gapNames).not.toContain("Just Chatting");
    expect(gapNames).not.toContain("  counter-strike   2 ");
  });

  it("knows a name Stream Hatchet's discovery tied to a game", () => {
    expect(gapNames).not.toContain("Counter-Strike");
    expect(gapNames).not.toContain("DQ3");
  });

  it("knows an override whose slug is in the catalog", () => {
    expect(gapNames).not.toContain("Helldivers II");
  });

  it("keeps an override whose slug is missing as a gap, and reports it", () => {
    expect(result.gaps).toContainEqual(gapAt(8, "Stalzone", 3000n));
    expect(result.unresolvedOverrides).toEqual([
      { name: "Stalzone", slug: "stalcraft-x" },
    ]);
  });

  it("lets a catalog name win over an alias, a conflicting one included", () => {
    // "Helldivers 2" is HELLDIVERS 2's own name; the two games that claim it
    // as an alias neither take it nor make it a conflict.
    expect(gapNames).not.toContain("Helldivers 2");
  });

  it("keeps a name two games claim as an alias a gap, marked aliasConflict", () => {
    expect(result.gaps).toContainEqual({
      ...gapAt(10, "Torneko", 1500n),
      aliasConflict: true,
    });
  });

  it("marks a conflict between a discovery alias and an override", () => {
    expect(result.gaps).toContainEqual({
      ...gapAt(13, "Metin 2", 1200n),
      aliasConflict: true,
    });
    expect(result.unresolvedOverrides).not.toContainEqual(
      expect.objectContaining({ name: "Metin 2" }),
    );
  });

  it("drops no name after the limit: a Twitch category named as a YouTube one stays a gap", () => {
    // loadTopGames leaves YouTube's own rows out before the limit; a
    // "Sports" row here is Twitch's or Kick's category.
    expect(YOUTUBE_VIDEO_CATEGORIES.has("sports")).toBe(true);
    expect(result.gaps).toContainEqual(gapAt(6, "Sports", 4500n));
    expect(
      findGameGaps({
        top: [...YOUTUBE_VIDEO_CATEGORIES].map((gameName) => ({
          gameName,
          minutes: 1n,
        })),
        games: [],
        mappings: [],
        overrides: {},
      }).gaps,
    ).toHaveLength(YOUTUBE_VIDEO_CATEGORIES.size);
  });

  it("resolves a name as the site's index does", () => {
    const idBySlug = new Map(games.map((game) => [game.slug, game.id]));
    const index = indexGamesByName(games, [
      ...mappings.flatMap((mapping) =>
        mapping.platformGameName
          ? [{ name: mapping.platformGameName, gameId: mapping.gameId }]
          : [],
      ),
      ...Object.entries(overrides).flatMap(([name, slug]) => {
        const gameId = idBySlug.get(slug);
        return gameId ? [{ name, gameId }] : [];
      }),
    ]);

    for (const game of top) {
      expect(gapNames.includes(game.gameName)).toBe(
        gameIdForName(index, game.gameName, "twitch") === undefined,
      );
    }
  });

  it("takes the rank from the order of the rows, not from the minutes", () => {
    const { gaps } = findGameGaps({
      top: [
        { gameName: "Small", minutes: 1n },
        { gameName: "Big", minutes: 999n },
      ],
      games: [],
      mappings: [],
      overrides: {},
    });

    expect(gaps.map((gap) => [gap.rank, gap.gameName])).toEqual([
      [1, "Small"],
      [2, "Big"],
    ]);
  });

  it("reports an unresolved override even when its name is not in the top", () => {
    const { gaps, unresolvedOverrides } = findGameGaps({
      top: [],
      games,
      mappings,
      overrides,
    });

    expect(gaps).toEqual([]);
    expect(unresolvedOverrides).toEqual([
      { name: "Stalzone", slug: "stalcraft-x" },
    ]);
  });
});

describe("decideCreate", () => {
  const catalog: CatalogGame[] = [
    {
      name: "Helldivers 2",
      slug: "helldivers-2",
      twitchGameId: "459931",
      igdbId: 1001,
    },
    {
      name: "Ghost of Tsushima: Director's Cut",
      slug: "ghost-of-tsushima",
      twitchGameId: "500",
      igdbId: 2002,
    },
  ];
  const category = (over: Partial<TwitchCategory> = {}): TwitchCategory => ({
    id: "777",
    name: "Dragon Warrior",
    box_art_url:
      "https://static-cdn.jtvnw.net/ttv-boxart/777-{width}x{height}.jpg",
    igdb_id: "3003",
    ...over,
  });
  const input = (over: Partial<CreateInput> = {}): CreateInput => ({
    gameName: "Dragon Warrior",
    slug: "dragon-warrior",
    identity: { status: "validated", entries: [category()] },
    force: false,
    aliasConflict: false,
    catalog,
    brokenOverrideSlug: null,
    batchSlugs: new Set(),
    batchNames: new Set(),
    batchTwitchIds: new Set(),
    batchIgdbIds: new Set(),
    ...over,
  });
  const noMatch = {
    action: "skip",
    reason: "no_match",
    holder: null,
    detail: "no Twitch category of exactly that name: needs manual review",
  };

  it("creates a game Twitch knows and nobody holds", () => {
    expect(decideCreate(input())).toEqual({
      action: "create",
      twitch: category(),
      igdbId: 3003,
      holder: null,
      detail: "Twitch id 777",
    });
  });

  it("creates on a match that differs only in case and spacing", () => {
    expect(
      decideCreate(
        input({
          gameName: " dragon   WARRIOR ",
          identity: {
            status: "validated",
            entries: [category({ name: "DRAGON  Warrior" })],
          },
        }),
      ),
    ).toMatchObject({ action: "create", twitch: { id: "777" }, igdbId: 3003 });
  });

  it("skips a name Twitch has no category of exactly, for manual review", () => {
    expect(
      decideCreate(input({ identity: { status: "validated", entries: [] } })),
    ).toEqual(noMatch);
    expect(
      decideCreate(
        input({
          identity: {
            status: "validated",
            entries: [category({ name: "Dragon Warrior II" })],
          },
        }),
      ),
    ).toEqual(noMatch);
  });

  it("never assigns a category of another title", () => {
    expect(
      decideCreate(
        input({
          gameName: "Gran Turismo 7",
          slug: "gran-turismo-7",
          identity: {
            status: "validated",
            entries: [category({ id: "900", name: "Gran Turismo" })],
          },
        }),
      ),
    ).toEqual(noMatch);
  });

  it("does not create a name without a match under --force-create", () => {
    expect(
      decideCreate(
        input({
          force: true,
          identity: { status: "validated", entries: [] },
        }),
      ),
    ).toEqual(noMatch);
  });

  const contentCategory = {
    action: "skip",
    reason: "content_category",
    holder: null,
    detail: "content category: manual review, no Twitch lookup",
  };
  const contentCategoryNames = [
    ...Object.keys(NON_GAME_CATEGORIES),
    "News & Politics",
    "Gaming",
    "just chatting",
    "  JUST   Chatting ",
    "irl",
    "reaction",
  ];

  it.each(contentCategoryNames)(
    "skips the content category %j for manual review, whatever the identity",
    (gameName) => {
      const identities: (TwitchIdentity | null)[] = [
        null,
        // Twitch has a category of exactly that name: still no page.
        { status: "validated", entries: [category({ name: gameName })] },
        { status: "validated", entries: [] },
        { status: "not_validated", reason: "Twitch credentials missing" },
      ];

      expect(isContentCategory(gameName)).toBe(true);
      expect(nameProblem(gameName)).toBeNull();
      for (const identity of identities) {
        for (const force of [false, true]) {
          expect(
            decideCreate(
              input({ gameName, slug: "some-slug", identity, force }),
            ),
          ).toEqual(contentCategory);
        }
      }
    },
  );

  it("takes no game, and no Object member, for a content category", () => {
    for (const gameName of [
      "Dragon Warrior",
      "Just Chatting 2",
      "constructor",
      "__proto__",
      "hasOwnProperty",
      "",
    ]) {
      expect(isContentCategory(gameName)).toBe(false);
    }
  });

  const notAsked = {
    action: "skip",
    reason: "identity_not_validated",
    holder: null,
    detail: "Twitch was not asked about this name",
  };

  it("never creates a page for a name without Twitch's answer", () => {
    expect(decideCreate(input({ identity: null }))).toEqual(notAsked);
    expect(decideCreate(input({ identity: null, force: true }))).toEqual(
      notAsked,
    );
  });

  it("never creates on an identity that is not a validated one", () => {
    for (const identity of [
      { status: "not_needed" },
      { status: "validated_maybe", entries: [category()] },
      {},
    ]) {
      expect(
        decideCreate(
          input({ identity: identity as unknown as TwitchIdentity }),
        ),
      ).toEqual(notAsked);
    }
  });

  const aliasConflict = {
    action: "skip",
    reason: "alias_conflict",
    holder: null,
    detail: "name is an alias of two games: manual review",
  };

  it("skips a name that is an alias of two games, for manual review", () => {
    expect(decideCreate(input({ aliasConflict: true }))).toEqual(aliasConflict);
    expect(decideCreate(input({ aliasConflict: true, force: true }))).toEqual(
      aliasConflict,
    );
  });

  it("puts a name problem and a missing Twitch answer before an alias conflict", () => {
    expect(
      decideCreate(input({ aliasConflict: true, gameName: "Dragon <Warrior" })),
    ).toMatchObject({ action: "skip", reason: "invalid_name" });
    expect(
      decideCreate(input({ aliasConflict: true, gameName: "Reaction" })),
    ).toEqual(contentCategory);
    // So a run that could not ask Twitch still aborts.
    expect(
      decideCreate(
        input({
          aliasConflict: true,
          identity: { status: "not_validated", reason: "no token" },
        }),
      ),
    ).toMatchObject({ action: "skip", reason: "identity_not_validated" });
  });

  it("does not decide on a name Twitch could not be asked about", () => {
    expect(
      decideCreate(
        input({
          identity: {
            status: "not_validated",
            reason: "Twitch credentials missing",
          },
        }),
      ),
    ).toEqual({
      action: "skip",
      reason: "identity_not_validated",
      holder: null,
      detail: "Twitch credentials missing",
    });
  });

  it("does not decide on it under --force-create either", () => {
    expect(
      decideCreate(
        input({
          force: true,
          identity: {
            status: "not_validated",
            reason: "Twitch lookup failed (HTTP 500)",
          },
        }),
      ),
    ).toMatchObject({ action: "skip", reason: "identity_not_validated" });
  });

  it("skips a name two Twitch categories share, instead of the first", () => {
    const decision = decideCreate(
      input({
        identity: {
          status: "validated",
          entries: [
            category({ id: "777" }),
            category({ id: "778", name: "DRAGON  WARRIOR" }),
          ],
        },
      }),
    );

    expect(decision).toMatchObject({ action: "skip", reason: "ambiguous" });
  });

  it("skips a game whose Twitch id another game holds", () => {
    expect(
      decideCreate(
        input({
          gameName: "Old School RuneScape",
          slug: "old-school-runescape",
          identity: {
            status: "validated",
            entries: [category({ id: "459931", name: "Old School RuneScape" })],
          },
        }),
      ),
    ).toMatchObject({
      action: "skip",
      reason: "holder",
      holder: { name: "Helldivers 2", slug: "helldivers-2" },
    });
  });

  it("creates it without the id under --force-create", () => {
    expect(
      decideCreate(
        input({
          gameName: "Old School RuneScape",
          slug: "old-school-runescape",
          force: true,
          identity: {
            status: "validated",
            entries: [category({ id: "459931", name: "Old School RuneScape" })],
          },
        }),
      ),
    ).toMatchObject({
      action: "create",
      twitch: null,
      igdbId: null,
      holder: { name: "Helldivers 2", slug: "helldivers-2" },
    });
  });

  it("skips a name whose slug a catalog game holds, with no -2 page", () => {
    expect(
      decideCreate(
        input({
          gameName: "Ghost of Tsushima",
          slug: "ghost-of-tsushima",
          identity: {
            status: "validated",
            entries: [category({ name: "Ghost of Tsushima" })],
          },
        }),
      ),
    ).toEqual({
      action: "skip",
      reason: "slug",
      holder: {
        name: "Ghost of Tsushima: Director's Cut",
        slug: "ghost-of-tsushima",
      },
      detail:
        "slug held by ghost-of-tsushima, probably an alias: add an override",
    });
  });

  it("skips a name that gives no slug", () => {
    expect(
      decideCreate(
        input({
          gameName: "原神",
          slug: "",
          identity: {
            status: "validated",
            entries: [category({ name: "原神" })],
          },
        }),
      ),
    ).toMatchObject({ action: "skip", reason: "slug", holder: null });
  });

  it("skips the second gap of a run with the same slug or name", () => {
    const sameSlug = decideCreate(
      input({ batchSlugs: new Set(["dragon-warrior"]) }),
    );
    const sameName = decideCreate(
      input({
        gameName: "DRAGON  Warrior",
        slug: "dragon-warrior-other",
        batchNames: new Set(["dragon warrior"]),
      }),
    );

    expect(sameSlug).toMatchObject({ action: "skip", reason: "duplicate" });
    expect(sameName).toMatchObject({ action: "skip", reason: "duplicate" });
  });

  it("skips a gap whose Twitch id an earlier gap of the run took", () => {
    expect(decideCreate(input({ batchTwitchIds: new Set(["777"]) }))).toEqual({
      action: "skip",
      reason: "duplicate",
      holder: null,
      detail: "Twitch id 777 already used by an earlier gap in this run",
    });
    expect(
      decideCreate(input({ batchTwitchIds: new Set(["778"]) })),
    ).toMatchObject({ action: "create" });
  });

  it("skips a gap whose IGDB id an earlier gap of the run took", () => {
    expect(decideCreate(input({ batchIgdbIds: new Set([3003]) }))).toEqual({
      action: "skip",
      reason: "duplicate",
      holder: null,
      detail: "IGDB id 3003 already used by an earlier gap in this run",
    });
    expect(
      decideCreate(input({ batchIgdbIds: new Set([3004]) })),
    ).toMatchObject({ action: "create" });
  });

  it("adds no page for a name whose override points at another, missing slug", () => {
    expect(decideCreate(input({ brokenOverrideSlug: "dragon-quest" }))).toEqual(
      {
        action: "skip",
        reason: "broken_override",
        holder: null,
        detail: "Fix the override: the target slug is not in the catalog.",
      },
    );
  });

  it("gives a broken override detail that fits a report cell", () => {
    const cell = (slug: string) =>
      safeCell(decideCreate(input({ brokenOverrideSlug: slug })).detail);

    expect(cell("a".repeat(100))).toBe(
      "Fix the override: the target slug is not in the catalog.",
    );
  });

  it("looks up a name that is an Object member like any other game", () => {
    for (const gameName of [
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "__proto__",
    ]) {
      const named = (entries: TwitchCategory[]) =>
        decideCreate(
          input({
            gameName,
            slug: "some-slug",
            identity: { status: "validated", entries },
          }),
        );

      expect(nameProblem(gameName)).toBeNull();
      expect(classifyVertical({ name: gameName, igdbId: 1 })).toBe("gaming");
      expect(named([])).toEqual(noMatch);
      expect(named([category({ name: gameName })])).toMatchObject({
        action: "create",
        twitch: { id: "777" },
      });
    }
  });

  it("creates the page a broken override names: it fills the override", () => {
    expect(
      decideCreate(input({ brokenOverrideSlug: "dragon-warrior" })),
    ).toMatchObject({ action: "create", twitch: { id: "777" } });
  });

  it("skips a slug longer than 100 characters", () => {
    expect(decideCreate(input({ slug: "a".repeat(101) }))).toEqual({
      action: "skip",
      reason: "invalid_name",
      holder: null,
      detail: "slug longer than 100 characters",
    });
    expect(decideCreate(input({ slug: "a".repeat(100) }))).toMatchObject({
      action: "create",
    });
  });

  const unsafeNames: [string, string, string][] = [
    ["an angle bracket", "Dragon <Warrior", "contains angle brackets"],
    [
      "a control character",
      "Dragon\u0007Warrior",
      "contains control or format characters",
    ],
    [
      "a zero-width space",
      "Dragon\u200bWarrior",
      "contains control or format characters",
    ],
    [
      "a line separator",
      "Dragon\u2028Warrior",
      "contains control or format characters",
    ],
    ["161 characters", "a".repeat(161), "longer than 160 characters"],
    [
      "a legacy workflow command",
      "::error::Dragon Warrior",
      "contains a workflow command sequence",
    ],
    [
      "a workflow command",
      "##[error]Dragon Warrior",
      "contains a workflow command sequence",
    ],
  ];

  it.each(unsafeNames)("skips a name with %s", (_what, gameName, detail) => {
    const skipped = {
      action: "skip",
      reason: "invalid_name",
      holder: null,
      detail,
    };

    expect(
      decideCreate(
        input({
          gameName,
          identity: {
            status: "validated",
            entries: [category({ name: gameName })],
          },
        }),
      ),
    ).toEqual(skipped);
    // Before every other check: the worker never asks Twitch about it, and
    // passes no identity.
    expect(
      decideCreate(input({ gameName, force: true, identity: null })),
    ).toEqual(skipped);
    expect(
      decideCreate(input({ gameName, aliasConflict: true, identity: null })),
    ).toEqual(skipped);
    expect(
      decideCreate(
        input({
          gameName,
          identity: { status: "not_validated", reason: "no token" },
        }),
      ),
    ).toEqual(skipped);
  });

  it("skips an unsafe spelling of a content category as an unsafe name", () => {
    for (const gameName of ["Just\u200bChatting", "Just Chatting\n", "<IRL>"]) {
      expect(
        decideCreate(input({ gameName, slug: "some-slug", identity: null })),
      ).toMatchObject({ action: "skip", reason: "invalid_name" });
    }
  });

  it("lets a 160-character name and an accented name through", () => {
    for (const gameName of ["a".repeat(160), "Pokémon Légendes: Z-A"]) {
      expect(
        decideCreate(
          input({
            gameName,
            identity: {
              status: "validated",
              entries: [category({ name: gameName })],
            },
          }),
        ),
      ).toMatchObject({ action: "create", twitch: { id: "777" } });
    }
  });

  it("skips a game whose IGDB id another game holds", () => {
    expect(
      decideCreate(
        input({
          identity: {
            status: "validated",
            entries: [category({ igdb_id: "2002" })],
          },
        }),
      ),
    ).toMatchObject({
      action: "skip",
      reason: "igdb",
      holder: { slug: "ghost-of-tsushima" },
    });
  });

  it("creates without an IGDB id when Twitch has none", () => {
    expect(
      decideCreate(
        input({
          identity: {
            status: "validated",
            entries: [category({ igdb_id: "" })],
          },
        }),
      ),
    ).toMatchObject({ action: "create", twitch: { id: "777" }, igdbId: null });
  });
});

describe("nameProblem", () => {
  it("finds nothing wrong with a plain or an accented name", () => {
    expect(nameProblem("Gran Turismo 7")).toBeNull();
    expect(nameProblem("Pokémon Légendes: Z-A")).toBeNull();
    expect(nameProblem("原神 #1 [beta]")).toBeNull();
  });

  it("counts the length in code points, up to 160", () => {
    expect(nameProblem("a".repeat(160))).toBeNull();
    expect(nameProblem("a".repeat(161))).toBe("longer than 160 characters");
    // Two UTF-16 units each.
    expect(nameProblem("𝔸".repeat(160))).toBeNull();
    expect(nameProblem("𝔸".repeat(161))).toBe("longer than 160 characters");
  });

  it("checks the name as sent, before any trimming", () => {
    expect(nameProblem("Dragon Warrior\n")).toBe(
      "contains control or format characters",
    );
    expect(nameProblem("Dragon\u2029Warrior")).toBe(
      "contains control or format characters",
    );
  });

  it("never puts the name in the reason", () => {
    const reason = nameProblem("<script>alert(1)</script>::##[");

    expect(reason).toBe("contains angle brackets");
    expect(reason).not.toMatch(/script|alert|[<>]|::|##\[/);
  });
});

describe("twitchTokenRequest", () => {
  const { url, init } = twitchTokenRequest("client-id-123", "s3cret-value");

  it("keeps the secret and the client id out of the URL", () => {
    expect(url).toBe("https://id.twitch.tv/oauth2/token");
    expect(url).not.toContain("s3cret-value");
    expect(url).not.toContain("client-id-123");
    expect(url).not.toContain("?");
  });

  it("posts them as a form body", () => {
    const body = new URLSearchParams(init.body);

    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(body.get("client_id")).toBe("client-id-123");
    expect(body.get("client_secret")).toBe("s3cret-value");
    expect(body.get("grant_type")).toBe("client_credentials");
  });
});

describe("safeCell", () => {
  it("leaves a plain name alone", () => {
    expect(safeCell("Gran Turismo 7")).toBe("Gran Turismo 7");
  });

  it("escapes pipes, so a name cannot add a table column", () => {
    expect(safeCell("a|b")).toBe("a\\|b");
  });

  it("escapes backticks and the other Markdown marks", () => {
    expect(safeCell("`rm -rf`")).toBe("\\`rm -rf\\`");
    expect(safeCell("*bold* _it_ [link](x) # h \\")).toBe(
      "\\*bold\\* \\_it\\_ \\[link\\](x) \\# h \\\\",
    );
  });

  it("escapes HTML", () => {
    expect(safeCell("<script>alert(1)</script>")).toBe(
      "\\<script\\>alert(1)\\</script\\>",
    );
  });

  it("puts a name with newlines and control characters on one line", () => {
    const cell = safeCell(
      "  Dragon\r\nWarrior\n\n| injected | row |\u0000\u202e ",
    );

    expect(cell).toBe("Dragon Warrior \\| injected \\| row \\|");
    expect(cell).not.toMatch(/[\r\n\u0000\u202e]/);
  });

  it("breaks up workflow command sequences", () => {
    const legacy = safeCell("::error file=a.ts::boom");
    const current = safeCell("##[error]boom");

    expect(legacy).toBe(":\\:error file=a.ts:\\:boom");
    expect(current).toBe("\\#\\#\\[error\\]boom");
    expect(safeCell("a::::b")).toBe("a:\\:\\:\\:b");
    for (const cell of [legacy, current, safeCell(":".repeat(200))]) {
      expect(cell).not.toContain("::");
      expect(cell).not.toContain("##[");
    }
  });

  it("leaves a single colon alone", () => {
    expect(safeCell("Ghost of Tsushima: Director's Cut")).toBe(
      "Ghost of Tsushima: Director's Cut",
    );
  });

  it("caps the length at 80 characters, escapes included", () => {
    const long = safeCell("a".repeat(200));
    const pipes = safeCell("|".repeat(200));

    expect(long).toHaveLength(80);
    expect(long.endsWith("…")).toBe(true);
    expect(pipes.length).toBeLessThanOrEqual(80);
    // Never cut between a backslash and the character it escapes.
    expect(pipes.replace(/\\\|/g, "")).toBe("…");
    expect(safeCell("a".repeat(80))).toBe("a".repeat(80));
  });
});

describe("safeErrorMessage", () => {
  it("keeps the name, the code and the first line only", () => {
    const error = Object.assign(
      new Error(
        "\nInvalid `prisma.game.create()` invocation\n\nstack and query",
      ),
      { code: "P2002" },
    );

    expect(safeErrorMessage(error)).toBe(
      "Error P2002: Invalid `prisma.game.create()` invocation",
    );
  });

  it("caps the length at 200 characters", () => {
    expect(safeErrorMessage(new Error("x".repeat(500)))).toHaveLength(200);
  });

  it("blanks secrets, URL credentials and tokens", () => {
    const message = safeErrorMessage(
      new Error(
        "connect postgresql://user:hunter2pass@db.example.com:5432/app failed client_secret=abc123 Bearer tok_456 with s3cret-value",
      ),
      ["s3cret-value", undefined, null],
    );

    expect(message).not.toContain("hunter2pass");
    expect(message).not.toContain("abc123");
    expect(message).not.toContain("tok_456");
    expect(message).not.toContain("s3cret-value");
    expect(message).toContain("postgresql://[redacted]@db.example.com");
  });

  it("never prints an object that is not an Error", () => {
    expect(safeErrorMessage({ secret: "s3cret-value" })).toBe(
      "Error: unknown error",
    );
    expect(safeErrorMessage("plain\nsecond line")).toBe("Error: plain");
  });
});

describe("parseParityArgs", () => {
  it("is not a dry run unless asked", () => {
    expect(parseParityArgs([])).toEqual({ dryRun: false });
    expect(parseParityArgs(["--write", "--dry"])).toEqual({ dryRun: false });
  });

  it("reads --dry-run wherever it stands", () => {
    expect(parseParityArgs(["--dry-run"])).toEqual({ dryRun: true });
    expect(parseParityArgs(["--top", "5", "--dry-run"])).toEqual({
      dryRun: true,
    });
  });
});
