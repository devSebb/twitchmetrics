import { describe, expect, it } from "vitest";
import { isWeakFollowerSource } from "./follower-sources";

describe("isWeakFollowerSource", () => {
  it("marks Stream Hatchet's export points as lagging on YouTube", () => {
    expect(
      isWeakFollowerSource("youtube", "streamhatchet_social_profiles"),
    ).toBe(true);
    // tempodotco: links point 408,000 (2026-11-30), API 2,040,000.
    expect(isWeakFollowerSource("youtube", "streamhatchet_social_links")).toBe(
      true,
    );
  });

  it("trusts the YouTube API's own readings", () => {
    expect(
      isWeakFollowerSource("youtube", "youtube_api_subscriber_sweep"),
    ).toBe(false);
  });

  it("keeps each platform's own list", () => {
    expect(
      isWeakFollowerSource("twitch", "streamhatchet_social_profiles"),
    ).toBe(true);
    expect(isWeakFollowerSource("twitch", "streamhatchet_social_links")).toBe(
      false,
    );
    expect(isWeakFollowerSource("kick", "streamhatchet_live_channels")).toBe(
      true,
    );
    // Kick's only follower source is the export: never dropped.
    expect(isWeakFollowerSource("kick", "streamhatchet_social_profiles")).toBe(
      false,
    );
  });

  it("is false without a source", () => {
    expect(isWeakFollowerSource("youtube", undefined)).toBe(false);
    expect(isWeakFollowerSource("youtube", null)).toBe(false);
  });
});
