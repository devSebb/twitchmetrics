import { describe, expect, it } from "vitest";
import {
  hoursWatched,
  mergeChannelDays,
  type ChannelDayRow,
} from "./game-channel-day";
import { rankMostWatched } from "./game-most-watched";
import { topStreamsPerDay } from "./game-recent-streams";

const row = (
  platform: string,
  platformUserId: string,
  minutes: number,
  extra: Partial<ChannelDayRow> = {},
): ChannelDayRow => ({
  platform,
  date: new Date("2026-12-07T00:00:00Z"),
  platformUserId,
  name: platformUserId,
  creatorProfileId: null,
  minutesWatched: BigInt(minutes),
  airtimeMinutes: 60,
  peakViewers: null,
  ...extra,
});

const on = (day: string) => ({ date: new Date(`${day}T00:00:00Z`) });

const rank = (rows: ChannelDayRow[]) => rankMostWatched(mergeChannelDays(rows));

describe("rankMostWatched", () => {
  it("adds a channel's yt and ytg hours together and re-ranks", () => {
    const ranked = rank([
      row("twitch", "a", 900),
      row("yt", "b", 600),
      row("ytg", "b", 500, { creatorProfileId: "profile-b" }),
    ]);

    expect(
      ranked.map((r) => [r.platform, r.platformUserId, r.minutesWatched]),
    ).toEqual([
      ["youtube", "b", 1100n],
      ["twitch", "a", 900n],
    ]);
    expect(ranked[0]?.creatorProfileId).toBe("profile-b");
    expect(ranked[0]?.airtimeMinutes).toBe(120);
  });

  it("drops platforms we don't show", () => {
    expect(rank([row("facebook", "x", 10)])).toEqual([]);
  });

  it("adds a channel's days up, under its newest day's name and profile", () => {
    const [channel] = rank([
      row("twitch", "a", 100, { ...on("2026-12-07"), name: "Old Name" }),
      row("twitch", "a", 300, {
        ...on("2026-12-09"),
        name: "New Name",
        creatorProfileId: "profile-new",
      }),
      row("twitch", "a", 200, {
        ...on("2026-12-08"),
        creatorProfileId: "profile-old",
      }),
    ]);
    expect(channel).toEqual({
      platform: "twitch",
      platformUserId: "a",
      name: "New Name",
      creatorProfileId: "profile-new",
      minutesWatched: 600n,
      airtimeMinutes: 180,
    });
  });

  it("ranks a YouTube channel in the top six when neither of its feeds is", () => {
    const ranked = rank([
      ...[1000, 990, 980, 970, 960, 950].map((minutes, i) =>
        row("twitch", `t${i}`, minutes),
      ),
      row("yt", "UC1", 500),
      row("ytg", "UC1", 480),
    ]).slice(0, 6);
    expect(ranked.map((r) => r.platformUserId)).toEqual([
      "t0",
      "t1",
      "t2",
      "UC1",
      "t3",
      "t4",
    ]);
  });

  it("merges before the cut: seventh as yt alone, first with ytg", () => {
    const rows = [
      ...[1000, 990, 980, 970, 960, 950].map((minutes, i) =>
        row("twitch", `t${i}`, minutes),
      ),
      row("yt", "UC1", 900),
      row("ytg", "UC1", 200),
    ];
    const ytAlone = rank(rows.filter((r) => r.platform !== "ytg"));
    expect(ytAlone.findIndex((r) => r.platformUserId === "UC1")).toBe(6);

    const [first] = rank(rows);
    expect(first).toMatchObject({
      platform: "youtube",
      platformUserId: "UC1",
      minutesWatched: 1100n,
    });
  });
});

/**
 * Shape only: the games and channels are the ones reported in 2026-12, the
 * minutes are made up. What the site showed for them is not reproduced.
 */
describe("a channel's week and its days", () => {
  const week = [
    "2026-12-07",
    "2026-12-08",
    "2026-12-09",
    "2026-12-10",
    "2026-12-11",
    "2026-12-12",
    "2026-12-13",
  ];
  const fixtures: [string, ChannelDayRow[]][] = [
    [
      "Fortnite, TypicalGamer, Twitch: one spelling, a day off",
      week
        .filter((day) => day !== "2026-12-10")
        .map((day, i) =>
          row("twitch", "typicalgamer", 3_000 + 417 * i, on(day)),
        ),
    ],
    [
      "Onimusha, Nix, Twitch: two spellings on the same days",
      week.flatMap((day, i) => [
        row("twitch", "nix", 1_000 + 131 * i, on(day)),
        row("twitch", "nix", 500 + 29 * i, on(day)),
      ]),
    ],
    [
      "Marvel Rivals, TheBurntPeanut: Twitch, and YouTube under both codes",
      week.flatMap((day, i) => [
        row("twitch", "theburntpeanut", 5_000 + 611 * i, on(day)),
        row("yt", "UCpeanut", 700 + 53 * i, on(day)),
        row("ytg", "UCpeanut", 300 + 17 * i, on(day)),
      ]),
    ],
  ];

  it.each(fixtures)("%s", (_name, rows) => {
    const channelDays = mergeChannelDays(rows);
    const weekly = rankMostWatched(channelDays);
    const daily = topStreamsPerDay(channelDays, 5);
    expect(weekly.length).toBeGreaterThan(0);

    for (const channel of weekly) {
      const days = daily.filter(
        (stream) =>
          stream.platform === channel.platform &&
          stream.platformUserId === channel.platformUserId,
      );
      expect(days.length).toBeGreaterThan(0);
      const minutes = days.reduce((sum, d) => sum + d.minutesWatched, 0n);
      expect(channel.minutesWatched).toBe(minutes);
      expect(hoursWatched(channel.minutesWatched)).toBe(
        Math.round(Number(minutes) / 60),
      );
      for (const stream of days) {
        expect(hoursWatched(stream.minutesWatched)).toBeLessThanOrEqual(
          hoursWatched(channel.minutesWatched),
        );
      }
    }
  });
});
