import { describe, expect, it } from "vitest";
import {
  buildDailyFollowerSeries,
  type FollowerReading,
} from "./follower-history";

const DAY = 24 * 60 * 60 * 1000;
const d = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const at = (iso: string) => Date.parse(iso);

function series(
  readings: FollowerReading[],
  startIso: string,
  endIso: string,
  now: {
    channel: string;
    count: number | null;
    syncedAt: number | null;
  }[] = [],
) {
  return buildDailyFollowerSeries({
    readings,
    now,
    startDay: d(startIso),
    endDay: d(endIso),
  }).map((p) => [new Date(p.day).toISOString().slice(0, 10), p.count]);
}

describe("buildDailyFollowerSeries", () => {
  it("draws one point per day, carrying a count until the next reading", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: at("2026-11-28T12:00:00Z"),
            count: 100,
            kind: "snapshot",
          },
          {
            channel: "a",
            at: at("2026-12-01T12:00:00Z"),
            count: 130,
            kind: "snapshot",
          },
        ],
        "2026-11-29",
        "2026-12-02",
      ),
    ).toEqual([
      ["2026-11-29", 100],
      ["2026-11-30", 100],
      ["2026-12-01", 130],
      ["2026-12-02", 130],
    ]);
  });

  it("holds the first reading back to the window's start, so no false jump", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: at("2026-12-01T12:00:00Z"),
            count: 50,
            kind: "snapshot",
          },
        ],
        "2026-11-30",
        "2026-12-01",
      ),
    ).toEqual([
      ["2026-11-30", 50],
      ["2026-12-01", 50],
    ]);
  });

  it("adds up every channel of the creator, merged duplicates included", () => {
    // Codie Sanchez: main YouTube channel and the one on a merged duplicate.
    expect(
      series(
        [
          {
            channel: "main",
            at: at("2026-11-20T00:00:00Z"),
            count: 2_280_000,
            kind: "snapshot",
          },
          {
            channel: "bigdeal",
            at: at("2026-11-25T00:00:00Z"),
            count: 781_000,
            kind: "snapshot",
          },
        ],
        "2026-12-01",
        "2026-12-02",
      ),
    ).toEqual([
      ["2026-12-01", 3_061_000],
      ["2026-12-02", 3_061_000],
    ]);
  });

  it("prefers the daily file's reading over other points that day", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: at("2026-12-01T05:00:00Z"),
            count: 900,
            kind: "snapshot",
          },
          {
            channel: "a",
            at: d("2026-12-01") + DAY - 1,
            count: 1_000,
            kind: "file",
          },
          {
            channel: "a",
            at: at("2026-12-01T20:00:00Z"),
            count: 950,
            kind: "snapshot",
          },
        ],
        "2026-12-01",
        "2026-12-01",
      ),
    ).toEqual([["2026-12-01", 1_000]]);
  });

  it("ignores the social export's old counts when the channel has other readings", () => {
    // lulu_panzona, 2026-12-02: export 913, daily file 6,311.
    expect(
      series(
        [
          {
            channel: "a",
            at: d("2026-11-28") + DAY - 1,
            count: 6_250,
            kind: "file",
          },
          { channel: "a", at: d("2026-11-30"), count: 913, kind: "weak" },
          {
            channel: "a",
            at: d("2026-12-02") + DAY - 1,
            count: 6_311,
            kind: "file",
          },
        ],
        "2026-11-29",
        "2026-12-02",
      ),
    ).toEqual([
      ["2026-11-29", 6_250],
      ["2026-11-30", 6_250],
      ["2026-12-01", 6_250],
      ["2026-12-02", 6_311],
    ]);
  });

  it("keeps the export's counts for a channel that has nothing else", () => {
    expect(
      series(
        [{ channel: "a", at: d("2026-11-30"), count: 913, kind: "weak" }],
        "2026-12-01",
        "2026-12-01",
      ),
    ).toEqual([["2026-12-01", 913]]);
  });

  it("ends on today's count when it is at least as new as the readings", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: at("2026-11-30T12:00:00Z"),
            count: 100,
            kind: "snapshot",
          },
        ],
        "2026-11-30",
        "2026-12-02",
        [{ channel: "a", count: 120, syncedAt: at("2026-12-02T11:30:00Z") }],
      ),
    ).toEqual([
      ["2026-11-30", 100],
      ["2026-12-01", 100],
      ["2026-12-02", 120],
    ]);
  });

  it("does not let an older stored count pull the line back", () => {
    expect(
      series(
        [
          {
            channel: "a",
            at: d("2026-12-01") + DAY - 1,
            count: 6_311,
            kind: "file",
          },
        ],
        "2026-12-01",
        "2026-12-02",
        [{ channel: "a", count: 913, syncedAt: d("2026-11-30") }],
      ),
    ).toEqual([
      ["2026-12-01", 6_311],
      ["2026-12-02", 6_311],
    ]);
  });

  it("returns nothing when there is no reading at all", () => {
    expect(series([], "2026-12-01", "2026-12-02")).toEqual([]);
  });
});
