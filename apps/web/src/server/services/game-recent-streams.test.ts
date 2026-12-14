import { describe, expect, it } from "vitest";
import { mergeChannelDays, type ChannelDayRow } from "./game-channel-day";
import { topStreamsPerDay as topMergedPerDay } from "./game-recent-streams";

type StreamRow = ChannelDayRow;

/** Rows as stored, merged into channel days the way the page's read does. */
const topStreamsPerDay = (rows: StreamRow[], perDay: number) =>
  topMergedPerDay(mergeChannelDays(rows), perDay);

const row = (
  platform: string,
  day: string,
  platformUserId: string,
  minutesWatched: number,
  extra: Partial<StreamRow> = {},
): StreamRow => ({
  platform,
  date: new Date(`${day}T00:00:00Z`),
  platformUserId,
  name: platformUserId,
  creatorProfileId: null,
  minutesWatched: BigInt(minutesWatched),
  airtimeMinutes: 60,
  peakViewers: null,
  ...extra,
});

describe("topStreamsPerDay", () => {
  it("lists the newest day first and the most watched stream first within it", () => {
    const top = topStreamsPerDay(
      [
        row("twitch", "2026-11-20", "a", 500),
        row("kick", "2026-11-21", "b", 100),
        row("twitch", "2026-11-21", "c", 900),
        row("ytg", "2026-11-20", "d", 800),
      ],
      5,
    );
    expect(top.map((stream) => stream.platformUserId)).toEqual([
      "c",
      "b",
      "d",
      "a",
    ]);
    expect(top[2]?.platform).toBe("youtube");
  });

  it("keeps the limit per day across platforms", () => {
    const top = topStreamsPerDay(
      [
        row("twitch", "2026-11-21", "a", 300),
        row("kick", "2026-11-21", "b", 200),
        row("yt", "2026-11-21", "c", 100),
        row("twitch", "2026-11-20", "d", 50),
      ],
      2,
    );
    expect(top.map((stream) => stream.platformUserId)).toEqual(["a", "b", "d"]);
  });

  it("adds up one channel's rows for a day: YouTube's two feeds, a game's spellings", () => {
    const [stream] = topStreamsPerDay(
      [
        row("yt", "2026-11-21", "UC1", 600, { peakViewers: 40 }),
        row("ytg", "2026-11-21", "UC1", 300, {
          peakViewers: 70,
          creatorProfileId: "profile",
        }),
      ],
      5,
    );
    expect(stream).toMatchObject({
      platform: "youtube",
      minutesWatched: 900n,
      airtimeMinutes: 120,
      peakViewers: 70,
      creatorProfileId: "profile",
    });
  });

  it("adds a channel's spellings up before the cut", () => {
    // Under either spelling alone "split" is below the day's top five.
    const top = topStreamsPerDay(
      [
        ...[500, 490, 480, 470, 460].map((minutes, i) =>
          row("twitch", "2026-11-21", `t${i}`, minutes),
        ),
        row("twitch", "2026-11-21", "split", 300),
        row("twitch", "2026-11-21", "split", 250),
      ],
      5,
    );
    expect(top.map((stream) => stream.platformUserId)).toEqual([
      "split",
      "t0",
      "t1",
      "t2",
      "t3",
    ]);
    expect(top[0]?.minutesWatched).toBe(550n);
  });

  it("drops platforms the site doesn't show", () => {
    expect(
      topStreamsPerDay([row("facebook", "2026-11-21", "x", 10)], 5),
    ).toEqual([]);
  });
});
