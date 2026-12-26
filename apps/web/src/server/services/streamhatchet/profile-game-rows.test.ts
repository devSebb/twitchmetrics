import { describe, expect, it } from "vitest";
import {
  channelDayRow,
  channelGameRow,
  newMinuteIntervalCounts,
  type ChannelDayLine,
  type ChannelGameLine,
} from "./profile-game-rows";

const day = new Date("2026-12-07T00:00:00Z");

const cgLine = (over: Partial<ChannelGameLine> = {}): ChannelGameLine => ({
  user_id: "42",
  creator_profile_id: "00000000-0000-4000-8000-000000000042",
  display_name: " Some\u0000one ",
  game: " Chess ",
  game_id: "743",
  airtime: 90,
  mw: 4500,
  peak: 80,
  minute_state: "ok",
  minute_intervals: [
    [0, 30],
    [60, 120],
  ],
  ...over,
});

const cdLine = (over: Partial<ChannelDayLine> = {}): ChannelDayLine => ({
  user_id: "42",
  creator_profile_id: "00000000-0000-4000-8000-000000000042",
  display_name: "Someone",
  username: "someone",
  logo: null,
  followers: 1200,
  start_followers: 1190,
  primary_game: "Chess",
  games: ["Chess", " ", "Go "],
  languages: ["en", ""],
  airtime: 90,
  mw: 4500,
  peak: 80,
  peak_ts: 1765069200,
  intervals: [[0, 90]],
  ...over,
});

describe("the import's row builders", () => {
  it("builds a channel-game row: cleaned names, stats, exact minute ranges", () => {
    const counts = newMinuteIntervalCounts();
    expect(channelGameRow("twitch", day, cgLine(), counts)).toEqual({
      platform: "twitch",
      date: day,
      creatorProfileId: "00000000-0000-4000-8000-000000000042",
      platformUserId: "42",
      displayName: "Someone",
      gameName: "Chess",
      shGameId: "743",
      airtimeMinutes: 90,
      minutesWatched: 4500n,
      averageViewers: 50,
      peakViewers: 80,
      minuteIntervals: [
        [0, 30],
        [60, 120],
      ],
    });
    expect(counts).toEqual({
      stored: 1,
      empty: 0,
      malformed: 0,
      "airtime-mismatch": 0,
    });
  });

  it("leaves minuteIntervals out (null in the table) when the samples are not exact, counted", () => {
    const counts = newMinuteIntervalCounts();
    const row = channelGameRow(
      "yt",
      day,
      cgLine({ minute_state: "empty", game: "", airtime: 0, peak: null }),
      counts,
    );
    expect("minuteIntervals" in row).toBe(false);
    expect(row).toMatchObject({
      gameName: "",
      averageViewers: null,
      peakViewers: null,
    });
    expect(counts.empty).toBe(1);
  });

  it("builds a channel-day row", () => {
    expect(channelDayRow("twitch", day, cdLine())).toEqual({
      platform: "twitch",
      date: day,
      creatorProfileId: "00000000-0000-4000-8000-000000000042",
      platformUserId: "42",
      username: "someone",
      displayName: "Someone",
      logoUrl: null,
      airtimeMinutes: 90,
      minutesWatched: 4500n,
      averageViewers: 50,
      peakViewers: 80,
      peakViewersAt: new Date(1765069200 * 1000),
      followers: 1200n,
      startFollowers: 1190n,
      primaryGameName: "Chess",
      gameNames: ["Chess", "Go"],
      languages: ["en"],
      intervals: [[0, 90]],
    });
  });
});
