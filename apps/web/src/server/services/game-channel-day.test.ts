import { describe, expect, it } from "vitest";
import {
  cutLookups,
  gameReads,
  hoursWatched,
  mergeChannelDays,
  selectChannelDayRows,
  unseenCeilings,
  unseenCouldRank,
  type ChannelDayReader,
  type ChannelGameDayRow,
} from "./game-channel-day";

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

const row = (
  platform: string,
  date: string,
  platformUserId: string,
  minutesWatched: number,
  extra: Partial<ChannelGameDayRow> = {},
): ChannelGameDayRow => ({
  platform,
  date: day(date),
  platformUserId,
  gameName: "Game",
  name: platformUserId,
  creatorProfileId: null,
  minutesWatched: BigInt(minutesWatched),
  airtimeMinutes: 60,
  peakViewers: null,
  ...extra,
});

/** Answers the two reads from a list of rows, as the table would. */
function tableReader(table: ChannelGameDayRow[]): ChannelDayReader & {
  lookups: number;
} {
  const reader = {
    lookups: 0,
    async topRows(
      reads: { platform: string; name: string }[],
      days: Date[],
      limit: number,
    ) {
      return reads.flatMap((read) =>
        days.flatMap((date) =>
          table
            .filter(
              (r) =>
                r.platform === read.platform &&
                r.gameName === read.name &&
                r.date.getTime() === date.getTime(),
            )
            .sort((a, b) => Number(b.minutesWatched - a.minutesWatched))
            .slice(0, limit),
        ),
      );
    },
    async rowsByKey(
      lookups: {
        platform: string;
        name: string;
        date: Date;
        platformUserId: string;
      }[],
    ) {
      reader.lookups += lookups.length;
      return lookups.flatMap((lookup) =>
        table.filter(
          (r) =>
            r.platform === lookup.platform &&
            r.gameName === lookup.name &&
            r.date.getTime() === lookup.date.getTime() &&
            r.platformUserId === lookup.platformUserId,
        ),
      );
    },
  };
  return reader;
}

describe("gameReads", () => {
  it("reads the platform codes the table holds, YouTube without its video categories", () => {
    expect(
      gameReads({ all: ["Sports", "sports"], youtube: ["sports ball"] }),
    ).toEqual([
      { platform: "twitch", name: "Sports" },
      { platform: "twitch", name: "sports" },
      { platform: "kick", name: "Sports" },
      { platform: "kick", name: "sports" },
      { platform: "yt", name: "sports ball" },
    ]);
  });
});

describe("mergeChannelDays", () => {
  it("adds up one channel's rows for a day: YouTube's two feeds, a game's spellings", () => {
    const merged = mergeChannelDays([
      row("yt", "2026-11-21", "UC1", 600, { peakViewers: 40 }),
      row("ytg", "2026-11-21", "UC1", 300, {
        peakViewers: 70,
        creatorProfileId: "profile",
      }),
      row("yt", "2026-11-21", "UC1", 100, { gameName: "game" }),
      row("yt", "2026-11-20", "UC1", 50),
    ]);
    expect(merged).toEqual([
      {
        platform: "youtube",
        date: day("2026-11-21"),
        platformUserId: "UC1",
        name: "UC1",
        creatorProfileId: "profile",
        minutesWatched: 1000n,
        airtimeMinutes: 180,
        peakViewers: 70,
      },
      {
        platform: "youtube",
        date: day("2026-11-20"),
        platformUserId: "UC1",
        name: "UC1",
        creatorProfileId: null,
        minutesWatched: 50n,
        airtimeMinutes: 60,
        peakViewers: null,
      },
    ]);
  });

  it("keeps the same id on two platforms apart and drops platforms the site doesn't show", () => {
    const merged = mergeChannelDays([
      row("twitch", "2026-11-21", "1", 10),
      row("kick", "2026-11-21", "1", 20),
      row("facebook", "2026-11-21", "1", 30),
    ]);
    expect(merged.map((d) => [d.platform, d.minutesWatched])).toEqual([
      ["twitch", 10n],
      ["kick", 20n],
    ]);
  });
});

describe("cutLookups", () => {
  it("asks for a channel's row in every full read that came back without it", () => {
    const top = [
      row("twitch", "2026-12-07", "a", 900),
      row("twitch", "2026-12-07", "b", 800),
      row("twitch", "2026-12-08", "c", 700),
      row("twitch", "2026-12-08", "a", 600),
    ];
    expect(cutLookups(top, 2)).toEqual([
      {
        platform: "twitch",
        name: "Game",
        date: day("2026-12-07"),
        platformUserId: "c",
      },
      {
        platform: "twitch",
        name: "Game",
        date: day("2026-12-08"),
        platformUserId: "b",
      },
    ]);
  });

  it("asks nothing of a read that returned every row it has", () => {
    const top = [
      row("twitch", "2026-12-07", "a", 900),
      row("twitch", "2026-12-08", "b", 800),
    ];
    expect(cutLookups(top, 200)).toEqual([]);
  });

  it("looks a YouTube channel up under the other code and the other spelling", () => {
    const top = [
      row("yt", "2026-12-07", "UC1", 900),
      row("ytg", "2026-12-07", "UC2", 800),
      row("yt", "2026-12-07", "UC3", 700, { gameName: "game" }),
      row("twitch", "2026-12-07", "t", 600),
    ];
    expect(
      cutLookups(top, 1).map((l) => [l.platform, l.name, l.platformUserId]),
    ).toEqual([
      ["yt", "Game", "UC2"],
      ["yt", "Game", "UC3"],
      ["ytg", "Game", "UC1"],
      ["ytg", "Game", "UC3"],
      ["yt", "game", "UC1"],
      ["yt", "game", "UC2"],
    ]);
  });
});

describe("selectChannelDayRows", () => {
  const days = [day("2026-12-07"), day("2026-12-08")];
  const reads = [{ platform: "twitch", name: "Game" }];

  it("keeps the day a channel fell outside the rows read per day", async () => {
    // Read two rows a day: c is third on the 7th and first on the 8th.
    const table = [
      row("twitch", "2026-12-07", "a", 900),
      row("twitch", "2026-12-07", "b", 800),
      row("twitch", "2026-12-07", "c", 100),
      row("twitch", "2026-12-08", "c", 1000),
      row("twitch", "2026-12-08", "a", 500),
      row("twitch", "2026-12-08", "d", 5),
    ];
    const reader = tableReader(table);
    const { rows } = await selectChannelDayRows(reader, reads, days, 2);

    const minutes = (id: string) =>
      rows
        .filter((r) => r.platformUserId === id)
        .map((r) => Number(r.minutesWatched));
    expect(minutes("c")).toEqual([1000, 100]);
    expect(minutes("a")).toEqual([900, 500]);
    // d reached no day's top two: it is not a candidate and is not read.
    expect(minutes("d")).toEqual([]);
    // One lookup each: c on the 7th, b on the 8th.
    expect(reader.lookups).toBe(2);
  });

  it("reads every row once", async () => {
    const table = [
      row("twitch", "2026-12-07", "a", 900),
      row("twitch", "2026-12-07", "b", 800),
      row("twitch", "2026-12-08", "b", 700),
      row("twitch", "2026-12-08", "a", 600),
    ];
    const reader = tableReader(table);
    const { rows } = await selectChannelDayRows(reader, reads, days, 2);
    expect(rows).toHaveLength(4);
    expect(reader.lookups).toBe(0);
  });

  it("reads nothing for a game with no names", async () => {
    const reader = tableReader([row("twitch", "2026-12-07", "a", 900)]);
    expect(await selectChannelDayRows(reader, [], days, 2)).toEqual({
      rows: [],
      unseen: [],
    });
  });
});

describe("unseenCeilings", () => {
  it("is the lowest row of each full read, added up per platform and day", () => {
    const top = [
      row("twitch", "2026-12-07", "a", 900),
      row("twitch", "2026-12-07", "b", 300),
      row("twitch", "2026-12-07", "c", 50, { gameName: "game" }),
      row("twitch", "2026-12-07", "d", 40, { gameName: "game" }),
      row("yt", "2026-12-07", "UC1", 70),
      row("yt", "2026-12-07", "UC2", 60),
      row("ytg", "2026-12-07", "UC1", 20),
      row("ytg", "2026-12-07", "UC3", 10),
      // Not full: every row of this read is in hand.
      row("kick", "2026-12-07", "k", 500),
    ];
    expect(unseenCeilings(top, 2)).toEqual([
      { platform: "twitch", date: day("2026-12-07"), minutesWatched: 340n },
      { platform: "youtube", date: day("2026-12-07"), minutesWatched: 70n },
    ]);
  });
});

describe("unseenCouldRank", () => {
  const ranked = [600, 500, 400].map((m) => ({ minutesWatched: BigInt(m) }));
  const ceiling = (platform: "twitch" | "kick", date: string, m: number) => ({
    platform,
    date: day(date),
    minutesWatched: BigInt(m),
  });

  it("rules a channel outside the rows read out when its best week is under the last place", () => {
    const unseen = [
      ceiling("twitch", "2026-12-07", 150),
      ceiling("twitch", "2026-12-08", 150),
      // Another platform's days are another channel's.
      ceiling("kick", "2026-12-07", 399),
    ];
    expect(unseenCouldRank(unseen, ranked, 3)).toBe(false);
  });

  it("can't rule it out when its best week reaches the last place", () => {
    const unseen = [
      ceiling("twitch", "2026-12-07", 200),
      ceiling("twitch", "2026-12-08", 200),
    ];
    expect(unseenCouldRank(unseen, ranked, 3)).toBe(true);
  });

  it("can't rule it out when there are places left to fill", () => {
    expect(
      unseenCouldRank([ceiling("twitch", "2026-12-07", 1)], ranked, 6),
    ).toBe(true);
  });

  it("is exact when every read returned all its rows", () => {
    expect(unseenCouldRank([], ranked, 6)).toBe(false);
  });
});

describe("hoursWatched", () => {
  it("rounds minutes to whole hours", () => {
    expect(hoursWatched(89n)).toBe(1);
    expect(hoursWatched(90n)).toBe(2);
    expect(hoursWatched(32_418_000n)).toBe(540_300);
  });
});
