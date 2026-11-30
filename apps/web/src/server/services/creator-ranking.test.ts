import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/db", () => ({ db: {} }));
vi.mock("@/server/services/creator-streaming-stats", () => ({
  getLastCompleteStatsDay: vi.fn(),
}));

import { mergeRanked } from "./creator-ranking";

describe("mergeRanked", () => {
  it("orders creators from both rankings by score, watch time breaking ties", () => {
    const fromLiveTotals = [
      { id: "kai", score: 74_759, mw: 900 },
      { id: "xqc", score: 37_457, mw: 500 },
    ];
    const fromRollups = [
      { id: "lolesports", score: 128_455, mw: 700 },
      { id: "tie", score: 37_457, mw: 800 },
      { id: "soda", score: 18_152, mw: null },
    ];
    expect(mergeRanked(fromLiveTotals, fromRollups).map((r) => r.id)).toEqual([
      "lolesports",
      "kai",
      "tie",
      "xqc",
      "soda",
    ]);
  });
});
