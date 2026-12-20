import { describe, expect, it } from "vitest";
import { exactMinuteIntervals, parseMinuteIntervals } from "./minute-intervals";

/**
 * Stored minute ranges (ShChannelGameDaily.minuteIntervals), checked as the
 * importer writes them and as popular-games.ts reads them. How they are
 * built from the file is in profile-game-channels.test.ts.
 */
describe("parseMinuteIntervals", () => {
  it("reads ranges as the importer writes them", () => {
    expect(
      parseMinuteIntervals([
        [0, 3],
        [5, 1440],
      ]),
    ).toEqual([
      [0, 3],
      [5, 1440],
    ]);
  });

  it("reads the most ranges a day can have: 720, every other minute", () => {
    const ranges = Array.from({ length: 720 }, (_, i) => [2 * i, 2 * i + 1]);
    expect(parseMinuteIntervals(ranges)).toHaveLength(720);
    expect(parseMinuteIntervals([...ranges, [1439, 1440]])).toBeNull();
  });

  it("is null for an absent, empty or damaged value", () => {
    for (const value of [
      null,
      undefined,
      [],
      {},
      "[[0,3]]",
      [[0, 3], [5]],
      [[3, 3]],
      [[-1, 3]],
      [[0, 1441]],
      [[0.5, 3]],
      [["0", "3"]],
    ]) {
      expect(parseMinuteIntervals(value)).toBeNull();
    }
  });

  it("is null unless sorted, apart and not touching", () => {
    for (const value of [
      [
        [5, 7],
        [0, 3],
      ],
      [
        [0, 5],
        [3, 7],
      ],
      [
        [0, 3],
        [3, 7],
      ],
    ]) {
      expect(parseMinuteIntervals(value)).toBeNull();
    }
  });
});

describe("exactMinuteIntervals", () => {
  it("keeps ranges that add up to the airtime", () => {
    expect(
      exactMinuteIntervals(
        [
          [10, 13],
          [20, 22],
        ],
        5,
      ),
    ).toEqual({
      intervals: [
        [10, 13],
        [20, 22],
      ],
      problem: null,
    });
  });

  it("says why it keeps none", () => {
    expect(exactMinuteIntervals(null, 5).problem).toBe("empty");
    expect(exactMinuteIntervals([[10, 10]], 5).problem).toBe("malformed");
    expect(exactMinuteIntervals([[10, 14]], 5).problem).toBe(
      "airtime-mismatch",
    );
  });
});
