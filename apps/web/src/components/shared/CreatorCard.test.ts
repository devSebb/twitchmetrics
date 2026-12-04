import { describe, expect, it } from "vitest";
import { noChangeLabel } from "./CreatorCard";

describe("noChangeLabel", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");

  it("says a Twitch creator was not live this week when they were not", () => {
    expect(noChangeLabel("twitch", "2026-11-20T20:00:00Z", now)).toBe(
      "Not live this week",
    );
    expect(noChangeLabel("twitch", null, now)).toBe("Not live this week");
  });

  it("keeps the generic text for a recent stream, other platforms, or no date", () => {
    expect(noChangeLabel("twitch", "2026-12-02T20:00:00Z", now)).toBe(
      "Not enough history",
    );
    expect(noChangeLabel("youtube", null, now)).toBe("Not enough history");
    expect(noChangeLabel("twitch", undefined, now)).toBe("Not enough history");
  });
});
