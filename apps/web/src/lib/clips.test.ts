import { describe, expect, it } from "vitest";
import {
  CLIPS_JSON_LD_LIMIT,
  buildClipsJsonLd,
  cleanClipTitle,
  clipEmbedUrl,
  clipsSummary,
  isoDuration,
  type ClipText,
} from "./clips";

const clip = (over: Partial<ClipText> = {}): ClipText => ({
  id: "FunnyClipId",
  title: "wow",
  url: "https://clips.twitch.tv/FunnyClipId",
  thumbnailUrl: "https://static-cdn.jtvnw.net/t.jpg",
  viewCount: 961_700,
  duration: 29.6,
  gameName: "Cyberpunk 2077",
  createdAt: "2021-01-05T10:00:00.000Z",
  ...over,
});

describe("cleanClipTitle", () => {
  it("names a blank title and flattens whitespace", () => {
    expect(cleanClipTitle("  \n ")).toBe("Untitled clip");
    expect(cleanClipTitle(" a \n  b ")).toBe("a b");
  });

  it("bounds a very long title", () => {
    const cleaned = cleanClipTitle("x".repeat(400));
    expect(cleaned).toHaveLength(140);
    expect(cleaned.endsWith("…")).toBe(true);
  });
});

describe("clipEmbedUrl", () => {
  it("carries the clip and the embedding host", () => {
    expect(clipEmbedUrl("Abc-123_x", "noticed.gg")).toBe(
      "https://clips.twitch.tv/embed?clip=Abc-123_x&parent=noticed.gg",
    );
  });
});

describe("isoDuration", () => {
  it("rounds to whole seconds and skips a missing duration", () => {
    expect(isoDuration(29.6)).toBe("PT30S");
    expect(isoDuration(0)).toBeUndefined();
  });
});

describe("clipsSummary", () => {
  it("states the top clip, the counts and the update date in full", () => {
    expect(
      clipsSummary({
        displayName: "xQc",
        popular: [clip(), clip({ id: "b" })],
        recentCount: 12,
        syncedAt: "2026-12-01T20:46:14.000Z",
      }),
    ).toBe(
      'xQc\'s most-watched Twitch clip is "wow", with 961,700 views, clipped on January 5, 2021 while playing Cyberpunk 2077. This page lists the 2 most-viewed clips of all time and 12 from the last 30 days, updated December 1, 2026.',
    );
  });

  it("leaves out the game and the recent list when there is none", () => {
    const text = clipsSummary({
      displayName: "xQc",
      popular: [clip({ gameName: null })],
      recentCount: 0,
      syncedAt: "2026-12-01T20:46:14.000Z",
    });
    expect(text).not.toContain("while playing");
    expect(text).not.toContain("last 30 days");
  });
});

describe("buildClipsJsonLd", () => {
  const build = (clips: ClipText[]) =>
    buildClipsJsonLd({
      displayName: "xQc",
      pageUrl: "https://noticed.gg/creator/xqc/clips",
      profileUrl: "https://noticed.gg/creator/xqc",
      siteHost: "noticed.gg",
      clips,
      syncedAt: "2026-12-01T20:46:14.000Z",
    });

  it("lists each clip as a VideoObject with its player and view count", () => {
    const item = build([clip()]).mainEntity.itemListElement[0]!;
    expect(item.position).toBe(1);
    expect(item.item).toMatchObject({
      "@type": "VideoObject",
      name: "wow",
      uploadDate: "2021-01-05T10:00:00.000Z",
      duration: "PT30S",
      embedUrl:
        "https://clips.twitch.tv/embed?clip=FunnyClipId&parent=noticed.gg",
      interactionStatistic: { userInteractionCount: 961_700 },
    });
  });

  it("caps the list", () => {
    const many = Array.from({ length: 48 }, (_, i) => clip({ id: `c${i}` }));
    const list = build(many).mainEntity;
    expect(list.itemListElement).toHaveLength(CLIPS_JSON_LD_LIMIT);
    expect(list.numberOfItems).toBe(CLIPS_JSON_LD_LIMIT);
  });
});
