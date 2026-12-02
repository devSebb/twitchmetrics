import { describe, expect, it } from "vitest";
import { creatorSearchSql } from "./creator-search";

describe("creatorSearchSql", () => {
  it("also tries a spaced name written together", () => {
    const { matches, relevance } = creatorSearchSql("hand of blood");
    expect(matches.values).toEqual([
      "hand of blood",
      "hand of blood",
      "handofblood",
      "handofblood",
    ]);
    expect(relevance.values).toEqual(["hand of blood", "handofblood"]);
  });

  it("leaves a one-word query as it was", () => {
    const { matches, relevance } = creatorSearchSql("ibai");
    expect(matches.values).toEqual(["ibai", "ibai"]);
    expect(relevance.values).toEqual(["ibai"]);
  });
});
