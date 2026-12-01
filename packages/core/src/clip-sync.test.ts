import { describe, expect, it } from "vitest";
import {
  CLIPS_PAGE_MIN_CLIPS,
  CLIPS_PAGE_MIN_TOP_VIEWS,
  DAILY_INTERVAL_MS,
  INACTIVE_INTERVAL_MS,
  WEEKLY_INTERVAL_MS,
  nextClipSyncAt,
  selectClipsToKeep,
  streamedRecently,
  summarizeClips,
} from "./clip-sync";

const NOW = new Date("2026-12-01T12:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const clip = (
  id: string,
  viewCount: number,
  createdAt = "2026-01-01T00:00:00Z",
) => ({
  id,
  viewCount,
  createdAt,
});

describe("streamedRecently", () => {
  it("is true inside the window and false outside or with no stream", () => {
    expect(streamedRecently(daysAgo(29), NOW)).toBe(true);
    expect(streamedRecently(daysAgo(31), NOW)).toBe(false);
    expect(streamedRecently(null, NOW)).toBe(false);
  });
});

describe("nextClipSyncAt", () => {
  const after = (date: Date) => date.getTime() - NOW.getTime();

  it("checks a streaming daily creator again within a day", () => {
    expect(
      after(
        nextClipSyncAt({ now: NOW, lastStreamAt: daysAgo(1), daily: true }),
      ),
    ).toBe(DAILY_INTERVAL_MS);
  });

  it("checks other streaming creators weekly", () => {
    expect(
      after(
        nextClipSyncAt({ now: NOW, lastStreamAt: daysAgo(1), daily: false }),
      ),
    ).toBe(WEEKLY_INTERVAL_MS);
  });

  it("checks an idle creator monthly, daily or not", () => {
    for (const daily of [true, false]) {
      expect(
        after(nextClipSyncAt({ now: NOW, lastStreamAt: daysAgo(60), daily })),
      ).toBe(INACTIVE_INTERVAL_MS);
    }
  });
});

describe("selectClipsToKeep", () => {
  it("keeps the most viewed of each list and counts a shared clip once", () => {
    const allTime = [clip("a", 900), clip("b", 800), clip("c", 700)];
    const recent = [clip("b", 800), clip("d", 50), clip("e", 40)];
    expect(selectClipsToKeep(allTime, recent, 2).map((c) => c.id)).toEqual([
      "a",
      "b",
      "d",
    ]);
  });

  it("cuts by views even when the input is not ordered", () => {
    const allTime = [clip("low", 1), clip("high", 100), clip("mid", 50)];
    expect(selectClipsToKeep(allTime, [], 2).map((c) => c.id)).toEqual([
      "high",
      "mid",
    ]);
  });

  it("keeps nothing when there is nothing", () => {
    expect(selectClipsToKeep([], [])).toEqual([]);
  });
});

describe("summarizeClips", () => {
  const many = (count: number, views: number) =>
    Array.from({ length: count }, (_, i) => clip(`c${i}`, views));

  it("reports count, best clip and newest clip", () => {
    const summary = summarizeClips([
      clip("a", 10, "2026-01-01T00:00:00Z"),
      clip("b", 700, "2026-11-20T00:00:00Z"),
    ]);
    expect(summary.clipCount).toBe(2);
    expect(summary.topViewCount).toBe(700);
    expect(summary.newestClipAt?.toISOString()).toBe(
      "2026-11-20T00:00:00.000Z",
    );
  });

  it("gives a clips page only with enough clips and a watched one", () => {
    const enough = CLIPS_PAGE_MIN_CLIPS;
    const watched = CLIPS_PAGE_MIN_TOP_VIEWS;
    expect(summarizeClips(many(enough, watched)).hasClipsPage).toBe(true);
    expect(summarizeClips(many(enough - 1, watched)).hasClipsPage).toBe(false);
    expect(summarizeClips(many(enough, watched - 1)).hasClipsPage).toBe(false);
  });

  it("handles no clips", () => {
    expect(summarizeClips([])).toEqual({
      clipCount: 0,
      topViewCount: 0,
      newestClipAt: null,
      hasClipsPage: false,
    });
  });
});
