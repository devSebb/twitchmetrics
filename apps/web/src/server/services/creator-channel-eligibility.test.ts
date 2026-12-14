import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({
  createLogger: () => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  NOT_AUTHORITATIVE,
  channelKey,
  channelsNeedingActivity,
  classifyCreatorChannels,
  eligibleStreamRows,
  getEligibleStreamHatchetAccounts,
  loadChannelEligibility,
  type ChannelEligibility,
} from "./creator-channel-eligibility";
import {
  ASMONGOLD,
  CAEDREL,
  DORMANT_YOUTUBE_SECONDARY,
  ISHOWSPEED,
  LOFIGIRL,
  MAIN_PROFILE,
  activeKeys,
  channel,
  channelRow,
  creatorRow,
  fakeDb,
  freshTableDay,
  staleTableDay,
  type CreatorCase,
} from "./creator-channel-eligibility.fixtures";
import { getStreamHatchetAccounts } from "./streamhatchet-identity";

beforeEach(() => warn.mockClear());

const classify = (c: CreatorCase) =>
  classifyCreatorChannels(
    MAIN_PROFILE,
    c.channels,
    c.creatorRows,
    c.channelRows,
    activeKeys(c),
  );

/** [channel, role, reason, streams, followers] per decision. */
const table = (eligibility: ChannelEligibility) =>
  eligibility.decisions.map((d) => [
    d.platformUserId,
    d.role,
    d.reason,
    d.streams,
    d.followers,
  ]);

/** The decision of one channel, as a row of `table`. */
const decisionOf = (c: CreatorCase, platformUserId: string) =>
  table(classify(c)).find(([id]) => id === platformUserId);

describe("classifyCreatorChannels", () => {
  it("IShowSpeed: Kassan247 is live and not under the contact (active_elsewhere), so it counts nowhere, with the header's other channels NULL", () => {
    expect(ISHOWSPEED.channels[0]!.otherChannelsFollowerCount).toBeNull();
    const eligibility = classify(ISHOWSPEED);
    expect(eligibility.authoritative).toBe(true);
    expect(table(eligibility)).toEqual([
      ["ishowspeed", "header", undefined, true, true],
      ["kassan247", "unmatched", "active_elsewhere", false, false],
    ]);
    expect([...eligibility.excludedFromStreams]).toEqual(["twitch:kassan247"]);
    expect([...eligibility.excludedFromFollowers]).toEqual([
      "twitch:kassan247",
    ]);
  });

  it("LofiGirl-shaped: a channel the file lists under another contact (other_contact) counts nowhere", () => {
    const eligibility = classify(LOFIGIRL);
    expect(table(eligibility)).toEqual([
      ["lofigirl", "header", undefined, true, true],
      ["lofi-extra", "unmatched", "other_contact", false, false],
    ]);
  });

  it("Asmongold: asmongold247 (251,570) covers the other channels' 250,136, so the retired @asmongold is other_matched: no followers, streams kept", () => {
    expect(table(classify(ASMONGOLD))).toEqual([
      ["zackrawrr", "header", undefined, true, true],
      ["asmongold247", "secondary", undefined, true, true],
      ["asmongold", "unmatched", "other_matched", true, false],
    ]);
  });

  it("a matched channel alone is not enough: with room left in the other channels' total the unmatched one is dormant_uncertain and kept", () => {
    const withRoom: CreatorCase = {
      ...ASMONGOLD,
      channels: [
        { ...ASMONGOLD.channels[0]!, otherChannelsFollowerCount: 251_571n },
        ...ASMONGOLD.channels.slice(1),
      ],
    };
    expect(decisionOf(withRoom, "asmongold")).toEqual([
      "asmongold",
      "unmatched",
      "dormant_uncertain",
      true,
      true,
    ]);
  });

  it("Caedrel: caedrel and caedrel247 both count", () => {
    const eligibility = classify(CAEDREL);
    expect(table(eligibility)).toEqual([
      ["caedrel", "header", undefined, true, true],
      ["caedrel247", "secondary", undefined, true, true],
    ]);
    expect(eligibility.excludedFromStreams.size).toBe(0);
    expect(eligibility.excludedFromFollowers.size).toBe(0);
  });

  it("dormant YouTube secondary: other channels 1,000, matched 400, room 600: dormant_uncertain, followers and streams kept", () => {
    const eligibility = classify(DORMANT_YOUTUBE_SECONDARY);
    expect(table(eligibility)).toEqual([
      ["UC-main", "header", undefined, true, true],
      ["UC-clips", "secondary", undefined, true, true],
      ["UC-second", "unmatched", "dormant_uncertain", true, true],
    ]);
    expect(eligibility.excludedFromStreams.size).toBe(0);
    expect(eligibility.excludedFromFollowers.size).toBe(0);
  });

  it("dormant YouTube secondary with the header's other channels NULL: dormant_uncertain, kept", () => {
    const unknown: CreatorCase = {
      ...DORMANT_YOUTUBE_SECONDARY,
      channels: [
        {
          ...DORMANT_YOUTUBE_SECONDARY.channels[0]!,
          otherChannelsFollowerCount: null,
        },
        ...DORMANT_YOUTUBE_SECONDARY.channels.slice(1),
      ],
    };
    expect(decisionOf(unknown, "UC-second")).toEqual([
      "UC-second",
      "unmatched",
      "dormant_uncertain",
      true,
      true,
    ]);
  });

  it("a matched channel with unknown followers leaves the unmatched one dormant_uncertain", () => {
    const unknownCount: CreatorCase = {
      ...ASMONGOLD,
      channels: [
        ASMONGOLD.channels[0]!,
        { ...ASMONGOLD.channels[1]!, followerCount: null },
        ASMONGOLD.channels[2]!,
      ],
    };
    expect(decisionOf(unknownCount, "asmongold")![2]).toBe("dormant_uncertain");
  });

  it("other channels exactly 0 (other_zero): no followers, but a channel that is not live keeps its streams", () => {
    const zero: CreatorCase = {
      ...ISHOWSPEED,
      channels: [
        { ...ISHOWSPEED.channels[0]!, otherChannelsFollowerCount: 0n },
        ISHOWSPEED.channels[1]!,
      ],
      active: [],
    };
    expect(decisionOf(zero, "kassan247")).toEqual([
      "kassan247",
      "unmatched",
      "other_zero",
      true,
      false,
    ]);
  });

  it("gives one reason, the first that holds: other_contact, then active_elsewhere, then other_zero", () => {
    const zeroHeader = {
      ...ISHOWSPEED.channels[0]!,
      otherChannelsFollowerCount: 0n,
    };
    const all: CreatorCase = {
      ...ISHOWSPEED,
      channels: [zeroHeader, ISHOWSPEED.channels[1]!],
      channelRows: [
        ...ISHOWSPEED.channelRows,
        channelRow(8800n, "twitch", "kassan247"),
      ],
    };
    expect(decisionOf(all, "kassan247")![2]).toBe("other_contact");
    expect(
      decisionOf(
        { ...all, channelRows: ISHOWSPEED.channelRows },
        "kassan247",
      )![2],
    ).toBe("active_elsewhere");
    expect(
      decisionOf(
        { ...all, channelRows: ISHOWSPEED.channelRows, active: [] },
        "kassan247",
      )![2],
    ).toBe("other_zero");
  });

  it("header not confirmed under the contact: followers exclude nothing, streams still follow the contact", () => {
    for (const c of [ISHOWSPEED, LOFIGIRL]) {
      const merged = c.channels[1]!.platformUserId;
      const unconfirmed = classify({
        ...c,
        channelRows: c.channelRows.filter(
          (row) => row.platformUserId === merged,
        ),
      });
      expect(unconfirmed.decisions[0]).toMatchObject({
        role: "header",
        confirmed: false,
      });
      expect(unconfirmed.excludedFromFollowers.size).toBe(0);
      expect([...unconfirmed.excludedFromStreams]).toEqual([
        `twitch:${merged}`,
      ]);
    }
    expect(classify(ISHOWSPEED).decisions[0]).toMatchObject({
      role: "header",
      confirmed: true,
    });
  });

  it("keeps an unmatched channel's followers when the profile has no account on the platform", () => {
    const eligibility = classify({
      channels: [
        channel("UC-main", { platform: "youtube" }),
        channel("kassan247", { mergedOn: "copy-kassan247" }),
      ],
      creatorRows: [creatorRow(7001n)],
      channelRows: [channelRow(7001n, "yt", "UC-main")],
      active: [{ platform: "twitch", platformUserId: "kassan247" }],
    });
    expect(table(eligibility)).toEqual([
      ["kassan247", "unmatched", "active_elsewhere", false, true],
      ["UC-main", "header", undefined, true, true],
    ]);
  });

  it("always counts the header channel, in the contact or not", () => {
    expect(table(classify({ ...ISHOWSPEED, channelRows: [] }))[0]).toEqual([
      "ishowspeed",
      "header",
      undefined,
      true,
      true,
    ]);
  });

  it("matches a YouTube channel by Stream Hatchet's yt and ytg codes", () => {
    for (const code of ["yt", "ytg"]) {
      expect(
        decisionOf(
          {
            ...DORMANT_YOUTUBE_SECONDARY,
            channelRows: [
              ...DORMANT_YOUTUBE_SECONDARY.channelRows,
              channelRow(7004n, code, "UC-second"),
            ],
          },
          "UC-second",
        ),
      ).toEqual(["UC-second", "secondary", undefined, true, true]);
    }
  });

  it("does not match a channel by its id on another platform", () => {
    expect(
      decisionOf(
        {
          ...CAEDREL,
          channelRows: [
            channelRow(7003n, "twitch", "caedrel"),
            channelRow(7003n, "kick", "caedrel247"),
          ],
        },
        "caedrel247",
      )![1],
    ).toBe("unmatched");
  });

  it("decides nothing for platforms Stream Hatchet has no channel rows for", () => {
    const eligibility = classify({
      channels: [
        channel("ig-main", {
          platform: "instagram",
          otherChannelsFollowerCount: 0n,
        }),
        channel("ig-copy", { platform: "instagram", mergedOn: "copy-ig" }),
      ],
      creatorRows: [creatorRow(7001n)],
      channelRows: [],
    });
    expect(eligibility.decisions).toEqual([]);
    expect(eligibility.excludedFromFollowers.size).toBe(0);
  });

  it("is not authoritative without a creator row", () => {
    expect(classify({ ...ISHOWSPEED, creatorRows: [] })).toBe(
      NOT_AUTHORITATIVE,
    );
  });

  it("is not authoritative with two contacts on the profile for the day", () => {
    expect(
      classify({
        ...ISHOWSPEED,
        creatorRows: [creatorRow(7001n), creatorRow(7009n)],
      }),
    ).toBe(NOT_AUTHORITATIVE);
  });

  it("is not authoritative when the creator row is usable in no window", () => {
    expect(
      classify({ ...ISHOWSPEED, creatorRows: [creatorRow(7001n, false)] }),
    ).toBe(NOT_AUTHORITATIVE);
  });

  it("takes two creator rows of the same contact as one contact", () => {
    expect(
      classify({
        ...ISHOWSPEED,
        creatorRows: [creatorRow(7001n), creatorRow(7001n)],
      }).authoritative,
    ).toBe(true);
  });
});

describe("channelsNeedingActivity", () => {
  const needing = (c: CreatorCase) =>
    channelsNeedingActivity(
      MAIN_PROFILE,
      c.channels,
      c.creatorRows,
      c.channelRows,
    ).map((ch) => ch.platformUserId);

  it("names the merged channels with no channel row in the file", () => {
    expect(needing(ISHOWSPEED)).toEqual(["kassan247"]);
    expect(needing(ASMONGOLD)).toEqual(["asmongold"]);
    expect(needing(DORMANT_YOUTUBE_SECONDARY)).toEqual(["UC-second"]);
  });

  it("names none when every merged channel is under the contact or under another one", () => {
    expect(needing(CAEDREL)).toEqual([]);
    expect(needing(LOFIGIRL)).toEqual([]);
  });

  it("names none without a single contact", () => {
    expect(needing({ ...ISHOWSPEED, creatorRows: [] })).toEqual([]);
  });
});

describe("eligibleStreamRows", () => {
  const rows = [
    { platform: "twitch", platformUserId: "ishowspeed", minutes: 5_391 },
    // Filed under the main profile since the merge.
    { platform: "twitch", platformUserId: "kassan247", minutes: 13_720 },
    // The same id on another platform is another channel.
    { platform: "kick", platformUserId: "kassan247", minutes: 60 },
    // SwaggFace-style: no account of the creator has this id (a Kick stream
    // matched by name).
    { platform: "kick", platformUserId: "1404642sh", minutes: 240 },
  ];

  it("IShowSpeed: drops Kassan247's rows, keeps the header's and rows of ids the creator holds no account for", () => {
    expect(
      eligibleStreamRows(classify(ISHOWSPEED), rows).map((r) => r.minutes),
    ).toEqual([5_391, 60, 240]);
  });

  it("drops an excluded YouTube channel's yt and ytg rows", () => {
    const youtube = [
      { platform: "yt", platformUserId: "UC-main" },
      { platform: "yt", platformUserId: "UC-second" },
      { platform: "ytg", platformUserId: "UC-second" },
    ];
    expect(
      eligibleStreamRows(
        classify({
          ...DORMANT_YOUTUBE_SECONDARY,
          active: [{ platform: "yt", platformUserId: "UC-second" }],
        }),
        youtube,
      ),
    ).toEqual([{ platform: "yt", platformUserId: "UC-main" }]);
  });

  it("keeps the rows of channels that are not live: Asmongold's @asmongold, the dormant YouTube secondary, Caedrel's two", () => {
    const of = (c: CreatorCase) =>
      c.channels.map((ch) => ({
        platform: ch.platform === "youtube" ? "yt" : ch.platform,
        platformUserId: ch.platformUserId,
      }));
    for (const c of [ASMONGOLD, DORMANT_YOUTUBE_SECONDARY, CAEDREL]) {
      expect(eligibleStreamRows(classify(c), of(c))).toEqual(of(c));
    }
  });

  it("returns the same rows when the contact is not authoritative", () => {
    expect(eligibleStreamRows(NOT_AUTHORITATIVE, rows)).toBe(rows);
  });
});

describe("channelKey", () => {
  it("is one key for our platform and Stream Hatchet's codes", () => {
    expect(channelKey("youtube", "UC-1")).toBe("youtube:UC-1");
    expect(channelKey("yt", "UC-1")).toBe("youtube:UC-1");
    expect(channelKey("ytg", "UC-1")).toBe("youtube:UC-1");
    expect(channelKey("twitch", "1")).toBe("twitch:1");
  });
});

const NOW = new Date("2026-12-14T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function fakePrisma(c: CreatorCase, tableDay: Date | null) {
  const { db, client } = fakeDb({ ...c, tableDay });
  const prisma = {
    platformAccount: { findMany: vi.spyOn(db.platformAccount, "findMany") },
    streamHatchetSourceObject: {
      findFirst: vi.spyOn(db.streamHatchetSourceObject, "findFirst"),
    },
    shLiveMetric: { findMany: vi.spyOn(db.shLiveMetric, "findMany") },
    shChannelDaily: { findMany: vi.spyOn(db.shChannelDaily, "findMany") },
  };
  return { prisma, client };
}

const load = (
  client: ReturnType<typeof fakePrisma>["client"],
  c: CreatorCase,
) => loadChannelEligibility(client, MAIN_PROFILE, c.channels, NOW);

describe("loadChannelEligibility", () => {
  it("IShowSpeed: reads the fresh day's rows, then Kassan247's days in the daily file, and excludes it", async () => {
    const { prisma, client } = fakePrisma(ISHOWSPEED, freshTableDay(NOW));
    const eligibility = await load(client, ISHOWSPEED);
    expect(table(eligibility)[1]).toEqual([
      "kassan247",
      "unmatched",
      "active_elsewhere",
      false,
      false,
    ]);

    // Each lookup by an index: the profile's creator rows, and its
    // channels' rows by (date, level, platform, channel).
    expect(
      prisma.shLiveMetric.findMany.mock.calls.map(([args]) => args?.where),
    ).toEqual([
      {
        creatorProfileId: MAIN_PROFILE,
        level: "creator",
        date: freshTableDay(NOW),
      },
      {
        date: freshTableDay(NOW),
        level: "channel",
        platform: { in: ["twitch"] },
        platformUserId: { in: ["ishowspeed", "kassan247"] },
      },
    ]);

    // The daily file by (platform, date, channel): the 90 days by name, for
    // the one channel without a channel row, one column.
    expect(prisma.shChannelDaily.findMany).toHaveBeenCalledTimes(1);
    const [activity] = prisma.shChannelDaily.findMany.mock.calls[0]!;
    const where = activity!.where as {
      platform: string;
      date: { in: Date[] };
      platformUserId: { in: string[] };
    };
    expect(Object.keys(where).sort()).toEqual([
      "date",
      "platform",
      "platformUserId",
    ]);
    expect(where.platform).toBe("twitch");
    expect(where.platformUserId).toEqual({ in: ["kassan247"] });
    const days = where.date.in.map((day) => day.getTime()).sort();
    expect(days).toHaveLength(90);
    expect(new Set(days).size).toBe(90);
    // Yesterday (2026-12-13) back to 2026-09-15.
    expect(days.at(-1)).toBe(Date.parse("2026-12-13T00:00:00Z"));
    expect(days[0]).toBe(Date.parse("2026-09-15T00:00:00Z"));
    expect(activity).toHaveProperty("select", { platformUserId: true });
  });

  it("counts a day in the daily file only inside the 90 days the file covers", async () => {
    const liveOn = async (day: Date) => {
      const { client } = fakeDb({
        ...ISHOWSPEED,
        active: [],
        tableDay: freshTableDay(NOW),
        shChannelDaily: [
          { platform: "twitch", platformUserId: "kassan247", date: day },
        ],
      });
      return table(await load(client, ISHOWSPEED))[1]![2];
    };
    const lastDay = freshTableDay(NOW).getTime();
    expect(await liveOn(new Date(lastDay))).toBe("active_elsewhere");
    expect(await liveOn(new Date(lastDay - 89 * DAY_MS))).toBe(
      "active_elsewhere",
    );
    expect(await liveOn(new Date(lastDay - 90 * DAY_MS))).toBe(
      "dormant_uncertain",
    );
    // Today's rows are newer than the file: they prove nothing yet.
    expect(await liveOn(new Date(lastDay + DAY_MS))).toBe("dormant_uncertain");
  });

  it("reads the daily file per platform, by its code, for channels on two platforms", async () => {
    const c: CreatorCase = {
      ...ISHOWSPEED,
      channels: [
        ...ISHOWSPEED.channels,
        channel("UC-old", { platform: "youtube", mergedOn: "copy-old" }),
      ],
      active: [
        ...ISHOWSPEED.active!,
        { platform: "yt", platformUserId: "UC-old" },
      ],
    };
    const { prisma, client } = fakePrisma(c, freshTableDay(NOW));
    const eligibility = await load(client, c);
    expect([...eligibility.excludedFromStreams].sort()).toEqual([
      "twitch:kassan247",
      "youtube:UC-old",
    ]);
    expect(
      prisma.shChannelDaily.findMany.mock.calls
        .map(([args]) => {
          const where = args!.where as {
            platform: string;
            platformUserId: { in: string[] };
          };
          return [where.platform, where.platformUserId.in];
        })
        .sort(),
    ).toEqual([
      ["twitch", ["kassan247"]],
      ["yt", ["UC-old"]],
    ]);
  });

  it("does not read the daily file when no merged channel needs it (Caedrel: all matched; LofiGirl: under another contact)", async () => {
    for (const c of [CAEDREL, LOFIGIRL]) {
      const { prisma, client } = fakePrisma(c, freshTableDay(NOW));
      expect((await load(client, c)).authoritative).toBe(true);
      expect(prisma.shChannelDaily.findMany).not.toHaveBeenCalled();
    }
  });

  it("accepts the file two days behind yesterday, as the stats tiles do, and reads the 90 days ending on its day", async () => {
    const twoDaysBehind = new Date(freshTableDay(NOW).getTime() - 2 * DAY_MS);
    const { prisma, client } = fakePrisma(ISHOWSPEED, twoDaysBehind);
    expect((await load(client, ISHOWSPEED)).authoritative).toBe(true);
    const where = prisma.shChannelDaily.findMany.mock.calls[0]![0]!.where as {
      date: { in: Date[] };
    };
    const days = where.date.in.map((day) => day.getTime()).sort();
    expect(days).toHaveLength(90);
    expect(days.at(-1)).toBe(twoDaysBehind.getTime());
  });

  it("is not authoritative when the file is stale, and reads no rows", async () => {
    const { prisma, client } = fakePrisma(ISHOWSPEED, staleTableDay(NOW));
    expect(await load(client, ISHOWSPEED)).toBe(NOT_AUTHORITATIVE);
    expect(prisma.shLiveMetric.findMany).not.toHaveBeenCalled();
    expect(prisma.shChannelDaily.findMany).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("is not authoritative when the file was never imported", async () => {
    const { client } = fakePrisma(ISHOWSPEED, null);
    expect(await load(client, ISHOWSPEED)).toBe(NOT_AUTHORITATIVE);
  });

  it("is not authoritative when the profile has no creator row, and does not read the daily file", async () => {
    const c = { ...ISHOWSPEED, creatorRows: [] };
    const { prisma, client } = fakePrisma(c, freshTableDay(NOW));
    expect(await load(client, c)).toBe(NOT_AUTHORITATIVE);
    expect(prisma.shChannelDaily.findMany).not.toHaveBeenCalled();
  });

  it("is not authoritative with two contacts on the day", async () => {
    const c = {
      ...ISHOWSPEED,
      creatorRows: [creatorRow(7001n), creatorRow(7009n)],
    };
    const { client } = fakePrisma(c, freshTableDay(NOW));
    expect(await load(client, c)).toBe(NOT_AUTHORITATIVE);
  });

  it("reads nothing for a creator without a merged copy's channel", async () => {
    const { prisma, client } = fakePrisma(ISHOWSPEED, freshTableDay(NOW));
    expect(
      await loadChannelEligibility(
        client,
        MAIN_PROFILE,
        [ISHOWSPEED.channels[0]!],
        NOW,
      ),
    ).toBe(NOT_AUTHORITATIVE);
    expect(prisma.streamHatchetSourceObject.findFirst).not.toHaveBeenCalled();
    expect(prisma.shLiveMetric.findMany).not.toHaveBeenCalled();
    expect(prisma.shChannelDaily.findMany).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  describe("a failed lookup", () => {
    /** An error whose text names a creator and an address, as a driver's can. */
    const failure = (fields: object = {}) =>
      Object.assign(
        new Error(
          `connection lost for ${MAIN_PROFILE} kassan247 owner@example.com`,
        ),
        fields,
      );

    it.each([
      [
        "file_day",
        (p: ReturnType<typeof fakePrisma>["prisma"]) =>
          p.streamHatchetSourceObject.findFirst,
      ],
      [
        "contact_rows",
        (p: ReturnType<typeof fakePrisma>["prisma"]) => p.shLiveMetric.findMany,
      ],
      [
        "channel_activity",
        (p: ReturnType<typeof fakePrisma>["prisma"]) =>
          p.shChannelDaily.findMany,
      ],
    ])(
      "at %s: keeps every channel and logs the step and the error's class only",
      async (step, lookup) => {
        const { prisma, client } = fakePrisma(ISHOWSPEED, freshTableDay(NOW));
        lookup(prisma).mockRejectedValue(failure());
        expect(await load(client, ISHOWSPEED)).toBe(NOT_AUTHORITATIVE);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]).toEqual([
          { step, error: "Error" },
          "Channel eligibility lookup failed, every channel is kept",
        ]);
      },
    );

    it("logs the error's code where it has one, and nothing of its text", async () => {
      const { prisma, client } = fakePrisma(ISHOWSPEED, freshTableDay(NOW));
      prisma.shLiveMetric.findMany.mockRejectedValue(
        failure({ name: "PrismaClientKnownRequestError", code: "P2024" }),
      );
      expect(await load(client, ISHOWSPEED)).toBe(NOT_AUTHORITATIVE);
      expect(warn.mock.calls).toEqual([
        [
          { step: "contact_rows", error: "P2024" },
          "Channel eligibility lookup failed, every channel is kept",
        ],
      ]);
      const logged = JSON.stringify(warn.mock.calls);
      for (const secret of [MAIN_PROFILE, "kassan247", "example.com"]) {
        expect(logged).not.toContain(secret);
      }
    });

    it("logs 'unknown' for something thrown that is not an error", async () => {
      const { prisma, client } = fakePrisma(ISHOWSPEED, freshTableDay(NOW));
      prisma.shLiveMetric.findMany.mockRejectedValue("kassan247 failed");
      expect(await load(client, ISHOWSPEED)).toBe(NOT_AUTHORITATIVE);
      expect(warn.mock.calls[0]![0]).toEqual({
        step: "contact_rows",
        error: "unknown",
      });
    });
  });
});

describe("getEligibleStreamHatchetAccounts", () => {
  const names = (accounts: { platformUserId: string }[]) =>
    accounts.map((a) => a.platformUserId);
  const split = async (c: CreatorCase, tableDay = freshTableDay(NOW)) => {
    const { accounts, excluded } = await getEligibleStreamHatchetAccounts(
      fakePrisma(c, tableDay).client,
      MAIN_PROFILE,
      NOW,
    );
    return { accounts: names(accounts), excluded: names(excluded) };
  };

  it("IShowSpeed: ishowspeed stays, Kassan247 (live, not the contact's) is excluded", async () => {
    expect(await split(ISHOWSPEED)).toEqual({
      accounts: ["ishowspeed"],
      excluded: ["kassan247"],
    });
  });

  it("LofiGirl-shaped: the channel under another contact is excluded", async () => {
    expect(await split(LOFIGIRL)).toEqual({
      accounts: ["lofigirl"],
      excluded: ["lofi-extra"],
    });
  });

  it("Asmongold: the retired @asmongold is not live and keeps its streams", async () => {
    expect(await split(ASMONGOLD)).toEqual({
      accounts: ["zackrawrr", "asmongold247", "asmongold"],
      excluded: [],
    });
  });

  it("Caedrel and the dormant YouTube secondary: every channel stays", async () => {
    expect(await split(CAEDREL)).toEqual({
      accounts: ["caedrel", "caedrel247"],
      excluded: [],
    });
    expect(await split(DORMANT_YOUTUBE_SECONDARY)).toEqual({
      accounts: ["UC-main", "UC-clips", "UC-second"],
      excluded: [],
    });
  });

  it("stale file: the accounts getStreamHatchetAccounts returns, by the same lookup", async () => {
    const { prisma, client } = fakePrisma(ISHOWSPEED, staleTableDay(NOW));
    const { accounts, excluded } = await getEligibleStreamHatchetAccounts(
      client,
      MAIN_PROFILE,
      NOW,
    );
    expect(excluded).toEqual([]);

    const before = await getStreamHatchetAccounts(
      {
        platformAccount: {
          findMany: async () =>
            ISHOWSPEED.channels.map((c) => ({
              platform: c.platform,
              platformUserId: c.platformUserId,
              platformUsername: c.platformUsername,
            })),
        },
      },
      MAIN_PROFILE,
    );
    expect(accounts).toEqual(before);

    // The same accounts are asked for: only the profile id is added to the
    // columns, to tell the profile's own account from a merged copy's.
    const spy = vi.fn(async () => []);
    await getStreamHatchetAccounts(
      { platformAccount: { findMany: spy } },
      MAIN_PROFILE,
    );
    const [[oldArgs]] = spy.mock.calls as unknown as [
      [{ where: unknown; select: object }],
    ];
    const [[newArgs]] = prisma.platformAccount.findMany.mock
      .calls as unknown as [[{ where: unknown; select: object }]];
    expect(newArgs.where).toEqual(oldArgs.where);
    expect(newArgs.select).toEqual({
      ...oldArgs.select,
      creatorProfileId: true,
    });
  });
});
