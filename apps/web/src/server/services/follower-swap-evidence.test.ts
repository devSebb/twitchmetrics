import { describe, expect, it } from "vitest";
import {
  MIN_OVERLAP_DAYS,
  swapEvidence,
  type StoredPoint,
} from "./follower-swap-evidence";

const d = (day: string) => Date.parse(`${day}T00:00:00Z`);
const pt = (iso: string, count: number | null): StoredPoint => ({
  at: Date.parse(`${iso}Z`),
  count,
});
const noon = (day: string, count: number | null) =>
  pt(`${day}T12:00:00`, count);

/** IShowSpeed and Kassan247, production 2026-12-14. */
const F0 = { day: d("2026-08-21"), count: 6_050_236 };
const LX = { day: d("2026-08-31"), count: 53 };
const header = [
  ...[48, 48, 48, 49, 49, 49, 49, 50, 50, 50, 51, 51, 51].map((count, i) =>
    noon(`2026-08-${String(i + 4).padStart(2, "0")}`, count),
  ),
  noon("2026-08-17", 5_996_092),
];
const excluded = [
  noon("2026-08-08", 5_574_820),
  noon("2026-08-10", 5_744_134),
  noon("2026-08-11", 5_867_207),
  noon("2026-08-12", 5_923_823),
];

/** Two days of both, swapped against file readings of 1,000 (H) and 10 (X). */
function twoDays(
  h: number,
  x: number,
  second: [number, number] = [h, x],
  files: { f0: number | null; lx: number | null } = { f0: 1_000, lx: 10 },
) {
  return swapEvidence({
    header: [noon("2026-08-08", h), noon("2026-08-09", second[0])],
    excluded: [noon("2026-08-08", x), noon("2026-08-09", second[1])],
    headerFirstFile: { day: F0.day, count: files.f0 },
    excludedFirstFile: { day: LX.day, count: files.lx },
  });
}

const notSwapped = (overlapDays: number) => ({
  swapped: false,
  overlapDays,
  discard: [],
});

describe("swapEvidence", () => {
  it("swapped histories: discards the 13 counts of about 50 and keeps 5,996,092 on 08-17", () => {
    const result = swapEvidence({
      header,
      excluded,
      headerFirstFile: F0,
      excludedFirstFile: LX,
    });
    expect(result.swapped).toBe(true);
    expect(result.overlapDays).toBe(4);
    expect(result.discard).toEqual(header.slice(0, 13));
  });

  it("needs two distinct days: one is not enough, two are", () => {
    expect(MIN_OVERLAP_DAYS).toBe(2);
    const run = (stub: StoredPoint[]) =>
      swapEvidence({
        header,
        excluded: stub,
        headerFirstFile: F0,
        excludedFirstFile: LX,
      });
    expect(run(excluded.slice(0, 1))).toEqual(notSwapped(1));
    const two = run(excluded.slice(0, 2));
    expect(two.swapped).toBe(true);
    expect(two.overlapDays).toBe(2);
    expect(two.discard).toEqual(header.slice(0, 13));
  });

  it("repeated points on one day count as one day", () => {
    expect(
      swapEvidence({
        header: [
          pt("2026-08-08T00:00:00", 49),
          pt("2026-08-08T12:00:00", 49),
          pt("2026-08-08T23:59:59", 50),
        ],
        excluded: [
          pt("2026-08-08T01:00:00", 5_574_820),
          pt("2026-08-08T22:00:00", 5_580_000),
        ],
        headerFirstFile: F0,
        excludedFirstFile: LX,
      }),
    ).toEqual(notSwapped(1));
  });

  it("judges each day by its latest positive point, whatever the input order", () => {
    const run = (earlier: number, later: number) =>
      swapEvidence({
        header: [
          pt("2026-08-08T20:00:00", later),
          pt("2026-08-08T02:00:00", earlier),
          pt("2026-08-08T22:00:00", 0),
          pt("2026-08-08T23:00:00", null),
          noon("2026-08-09", 20),
        ],
        excluded: [noon("2026-08-08", 900), noon("2026-08-09", 900)],
        headerFirstFile: { day: F0.day, count: 1_000 },
        excludedFirstFile: { day: LX.day, count: 10 },
      });
    expect(run(900, 20).swapped).toBe(true);
    expect(run(20, 900)).toEqual(notSwapped(2));
  });

  describe("every shared day must look swapped", () => {
    it("control: H near X's file and X near H's file", () => {
      expect(twoDays(20, 201).swapped).toBe(true);
    });

    it.each([
      ["H's point is as near its own file as X's (tie)", 100, 900],
      ["H's point is nearer its own file", 101, 900],
      ["X's point is as near its own file as H's (tie)", 20, 100],
      ["X's point is nearer its own file", 20, 99],
      ["the points are as alike as they are like the files (tie)", 20, 200],
      ["the points are more alike than they are like the files", 20, 199],
    ])("not swapped when %s", (_case, h, x) => {
      expect(twoDays(h, x)).toEqual(notSwapped(2));
    });

    it("one day that does not fit leaves every point in place", () => {
      expect(twoDays(20, 900, [900, 900])).toEqual(notSwapped(2));
      expect(twoDays(20, 900, [20, 12])).toEqual(notSwapped(2));
    });
  });

  it.each([
    [
      "two independent channels, each like its own file",
      [5_900_000, 5_950_000],
      [50, 52],
      { f0: 6_000_000, lx: 53 },
    ],
    [
      "a header that grew a hundredfold beside a steady small channel",
      [1_000, 2_000],
      [500, 500],
      { f0: 100_000, lx: 500 },
    ],
    [
      "a header that grew beside a larger independent channel",
      [100_000, 150_000],
      [2_000_000, 2_010_000],
      { f0: 900_000, lx: 2_050_000 },
    ],
    [
      "file readings unrelated to either history",
      [20, 25],
      [30, 35],
      { f0: 6_000_000, lx: 1_000_000 },
    ],
    ["equal file readings", [20, 25], [5_000, 5_100], { f0: 1_000, lx: 1_000 }],
  ])("not swapped: %s", (_case, h, x, files) => {
    expect(twoDays(h[0]!, x[0]!, [h[1]!, x[1]!], files)).toEqual(notSwapped(2));
  });

  it.each([
    ["no header file reading", null, LX],
    ["no left-out file reading", F0, null],
    ["a NULL header file count", { ...F0, count: null }, LX],
    ["a NULL left-out file count", F0, { ...LX, count: null }],
    ["a zero header file count", { ...F0, count: 0 }, LX],
    ["a zero left-out file count", F0, { ...LX, count: 0 }],
  ])("absent file data (%s): nothing is discarded", (_case, f0, lx) => {
    expect(
      swapEvidence({
        header,
        excluded,
        headerFirstFile: f0,
        excludedFirstFile: lx,
      }),
    ).toEqual(notSwapped(0));
  });

  it.each([
    ["no stored points", [] as StoredPoint[]],
    [
      "only zero and NULL counts",
      [noon("2026-08-08", 0), noon("2026-08-10", null)],
    ],
    [
      "only other days",
      [noon("2026-08-02", 5_500_000), noon("2026-08-03", 5_500_000)],
    ],
  ])("left-out channel with %s: nothing is discarded", (_case, stub) => {
    expect(
      swapEvidence({
        header,
        excluded: stub,
        headerFirstFile: F0,
        excludedFirstFile: LX,
      }),
    ).toEqual(notSwapped(0));
  });

  it("shared days from the header's first file day on are no evidence", () => {
    const late = ["2026-08-21", "2026-08-22"];
    expect(
      swapEvidence({
        header: late.map((day) => noon(day, 50)),
        excluded: late.map((day) => noon(day, 5_900_000)),
        headerFirstFile: F0,
        excludedFirstFile: LX,
      }),
    ).toEqual(notSwapped(0));
  });

  it("shared days on or after the left-out channel's first file day are no evidence", () => {
    expect(
      swapEvidence({
        header,
        excluded,
        headerFirstFile: F0,
        excludedFirstFile: { day: d("2026-08-12"), count: 53 },
      }),
    ).toEqual(notSwapped(4));
  });

  it("discards only positive pre-file points nearer the left-out file, and mutates nothing", () => {
    const kept = [
      noon("2026-08-01", 0),
      noon("2026-08-02", null),
      noon("2026-08-03", 100), // as near 10 as 1,000
      noon("2026-08-04", 101),
      noon("2026-08-17", 990),
      pt("2026-08-21T00:00:00", 20), // the first file day itself
      noon("2026-08-25", 20),
    ];
    const gone = [
      noon("2026-08-05", 99), // not a shared day
      noon("2026-08-08", 20),
      noon("2026-08-09", 25),
    ];
    const input = [...kept, ...gone].map((point) => ({
      ...point,
      id: point.at,
    }));
    const stub = [noon("2026-08-08", 900), noon("2026-08-09", 900)];
    const before = structuredClone({ input, stub });
    const result = swapEvidence({
      header: input,
      excluded: stub,
      headerFirstFile: { day: F0.day, count: 1_000 },
      excludedFirstFile: { day: LX.day, count: 10 },
    });
    expect(result.discard).toEqual(
      gone.map((point) => ({ ...point, id: point.at })),
    );
    expect({ input, stub }).toEqual(before);
  });
});
