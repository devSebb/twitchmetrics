import { describe, expect, it } from "vitest";
import { clampMergedAirtime } from "./platform-airtime";

describe("clampMergedAirtime", () => {
  it("keeps the sessions' merged time between the longest channel and the sum", () => {
    expect(clampMergedAirtime(900, 600, 1_000)).toBe(900);
  });

  it("is never under the longest channel: the sessions can miss a stream", () => {
    expect(clampMergedAirtime(300, 600, 1_000)).toBe(600);
  });

  it("is never over the channels' sum or the 30 days", () => {
    expect(clampMergedAirtime(1_200, 600, 1_000)).toBe(1_000);
    expect(clampMergedAirtime(60_000, 43_200, 57_000)).toBe(43_200);
  });

  it("falls back to the longest channel without sessions", () => {
    expect(clampMergedAirtime(null, 600, 1_000)).toBe(600);
  });
});
