import { describe, expect, it } from "vitest";
import {
  isDatabaseLegacyPath,
  isLegacyHost,
  legacyChannelListTarget,
  resolveStaticLegacy,
  stripTrailingSlash,
} from "./legacy-urls";

const none = new URLSearchParams();
const target = (path: string, query = "") =>
  resolveStaticLegacy(path, new URLSearchParams(query));
const to = (path: string) => ({ kind: "redirect", to: path });

describe("isLegacyHost", () => {
  const hosts = new Set(["twitchmetrics.net", "www.twitchmetrics.net"]);
  const site = "https://getnoticed.gg";

  it("knows both old hosts, whatever the case or port", () => {
    expect(isLegacyHost("twitchmetrics.net", hosts, site)).toBe(true);
    expect(isLegacyHost("WWW.TwitchMetrics.net:443", hosts, site)).toBe(true);
  });

  it("leaves the real site and other hosts alone", () => {
    expect(isLegacyHost("getnoticed.gg", hosts, site)).toBe(false);
    expect(isLegacyHost("twitchmetrics.vercel.app", hosts, site)).toBe(false);
    expect(isLegacyHost("localhost:3000", hosts, site)).toBe(false);
    expect(isLegacyHost(null, hosts, site)).toBe(false);
  });

  it("never treats the site's own host as old, so it cannot loop", () => {
    expect(
      isLegacyHost("twitchmetrics.net", hosts, "https://twitchmetrics.net"),
    ).toBe(false);
  });
});

describe("stripTrailingSlash", () => {
  it("drops trailing slashes but keeps the root", () => {
    expect(stripTrailingSlash("/key-campaigns/")).toBe("/key-campaigns");
    expect(stripTrailingSlash("/a/b//")).toBe("/a/b");
    expect(stripTrailingSlash("/")).toBe("/");
    expect(stripTrailingSlash("/creators")).toBe("/creators");
  });
});

describe("resolveStaticLegacy", () => {
  it("sends the old game lists to the category rankings", () => {
    expect(target("/games/viewership")).toEqual(
      to("/rankings/categories/most-watched"),
    );
    expect(target("/games/peak")).toEqual(
      to("/rankings/categories/most-watched"),
    );
    expect(target("/games/popularity")).toEqual(
      to("/rankings/categories/most-watched"),
    );
    expect(target("/games/played")).toEqual(
      to("/rankings/categories/most-streamed"),
    );
    expect(target("/games")).toEqual(to("/browse"));
  });

  it("sends the overviews to the most watched rankings", () => {
    expect(target("/overviews/twitch")).toEqual(
      to("/rankings/twitch/most-watched"),
    );
    expect(target("/overviews/kick")).toEqual(
      to("/rankings/kick/most-watched"),
    );
  });

  it("maps the Kick lists, popularity being average viewers", () => {
    expect(target("/kick_channels/viewership", "lang=Spanish")).toEqual(
      to("/rankings/kick/most-watched"),
    );
    expect(target("/kick_channels/peak")).toEqual(
      to("/rankings/kick/peak-viewers"),
    );
    expect(target("/kick_channels/popularity")).toEqual(
      to("/rankings/kick/average-viewers"),
    );
    expect(target("/kick_channels/other")).toEqual(
      to("/creators?platform=kick"),
    );
  });

  it("maps the YouTube lists and drops their filters", () => {
    expect(target("/youtube_channels/viewership", "country=ES")).toEqual(
      to("/rankings/youtube/most-watched"),
    );
    expect(target("/youtube_channels/subscriber")).toEqual(
      to("/rankings/youtube/most-followed"),
    );
    expect(target("/youtube_channels/peak")).toEqual(
      to("/rankings/youtube/peak-viewers"),
    );
    expect(target("/youtube_channels/popularity")).toEqual(
      to("/rankings/youtube/average-viewers"),
    );
  });

  it("maps the sales pages, with or without a trailing slash", () => {
    expect(target("/pro")).toEqual(to("/"));
    expect(target("/request-a-demo", "utm_source=x")).toEqual(to("/contact"));
    for (const path of [
      "/key-campaigns/",
      "/reporting-for-campaigns/",
      "/influencer-marketing-feature/",
      "/analytics-and-data-feeds/",
      "/api/",
      "/api",
    ]) {
      expect(target(path)).toEqual(to("/contact"));
    }
    // Talent manager pages are off unless the switch is on (it is not here).
    expect(target("/creator-management/")).toEqual(to("/contact"));
  });

  it("never claims this app's own API routes", () => {
    expect(target("/api/creators")).toBeNull();
    expect(target("/api/auth/session")).toBeNull();
  });

  it("carries the query of the old search pages over", () => {
    expect(target("/search/channel", "q=ibai")).toEqual(to("/search?q=ibai"));
    expect(target("/search/game", "q=just chatting")).toEqual(
      to("/search?q=just+chatting"),
    );
    expect(target("/search/channel")).toEqual(to("/search"));
    expect(target("/search", "q=ibai")).toBeNull();
  });

  it("maps the old account pages", () => {
    expect(target("/auth/signin")).toEqual(to("/login"));
    expect(target("/auth/sign_up")).toEqual(to("/register"));
    expect(target("/auth/password/new")).toEqual(to("/forgot-password"));
    expect(target("/faq")).toEqual(to("/about"));
  });

  it("answers gone for emotes and subscriber pages", () => {
    for (const path of [
      "/emotes",
      "/emotes/subscriber",
      "/e/25-Kappa",
      "/subscribers",
    ]) {
      expect(target(path)?.kind).toBe("gone");
    }
  });

  it("leaves this site's pages alone", () => {
    for (const path of [
      "/",
      "/creators",
      "/creator/ibai",
      "/game/minecraft",
      "/rankings/twitch/most-watched",
      "/browse",
      "/login",
      "/contact",
      "/c/220476955-ishowspeed",
      "/channels/viewership",
    ]) {
      expect(resolveStaticLegacy(path, none)).toBeNull();
    }
  });
});

describe("isDatabaseLegacyPath", () => {
  it("covers the three looked-up shapes only", () => {
    expect(isDatabaseLegacyPath("/c/220476955-ishowspeed/clips")).toBe(true);
    expect(isDatabaseLegacyPath("/g/27471-minecraft")).toBe(true);
    expect(isDatabaseLegacyPath("/channels/follower")).toBe(true);
    expect(isDatabaseLegacyPath("/creators")).toBe(false);
    expect(isDatabaseLegacyPath("/contact")).toBe(false);
  });
});

describe("legacyChannelListTarget", () => {
  it("maps the plain lists, popularity being average viewers", () => {
    expect(legacyChannelListTarget("viewership", null)).toBe(
      "/rankings/twitch/most-watched",
    );
    expect(legacyChannelListTarget("follower", null)).toBe(
      "/rankings/twitch/most-followed",
    );
    expect(legacyChannelListTarget("growth", null)).toBe(
      "/rankings/twitch/fastest-growing",
    );
    expect(legacyChannelListTarget("peak", null)).toBe(
      "/rankings/twitch/peak-viewers",
    );
    expect(legacyChannelListTarget("popularity", null)).toBe(
      "/rankings/twitch/average-viewers",
    );
  });

  it("does not know other list names", () => {
    expect(legacyChannelListTarget("nonsense", null)).toBeNull();
  });

  const ranked = { slug: "league-of-legends", hasRanking: true };
  const unranked = { slug: "crab-game", hasRanking: false };

  it("sends most watched for a game to that game's ranking", () => {
    expect(legacyChannelListTarget("viewership", ranked)).toBe(
      "/rankings/game/league-of-legends",
    );
    expect(legacyChannelListTarget("viewership", unranked)).toBe(
      "/creators?platform=twitch&sort=viewership&game=crab-game",
    );
  });

  it("keeps the other metrics for a game, ranking or not", () => {
    expect(legacyChannelListTarget("follower", ranked)).toBe(
      "/creators?platform=twitch&game=league-of-legends",
    );
    expect(legacyChannelListTarget("peak", ranked)).toBe(
      "/creators?platform=twitch&sort=peak&game=league-of-legends",
    );
    expect(legacyChannelListTarget("growth", ranked)).toBe(
      "/creators?platform=twitch&sort=trending&game=league-of-legends",
    );
    expect(legacyChannelListTarget("popularity", ranked)).toBe(
      "/creators?platform=twitch&sort=viewership&game=league-of-legends",
    );
  });
});
