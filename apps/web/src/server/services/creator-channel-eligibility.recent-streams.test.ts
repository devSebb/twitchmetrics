/**
 * Recent Streams (snapshot router, getRecentStreams) with the creator's
 * contact: the one reader that applies creator-channel-eligibility.ts inside
 * its query, because it reads the 200 newest streams only.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ASMONGOLD,
  CAEDREL,
  ISHOWSPEED,
  LOFIGIRL,
  MAIN_PROFILE,
  channel,
  creatorRow,
  fakeDb,
  freshTableDay,
  staleTableDay,
  type FakeDbData,
} from "./creator-channel-eligibility.fixtures";

// No Twitch API and no database: the VOD list is empty and the stats
// helpers (other procedures of the router) are never called.
vi.mock("@/server/adapters/twitch", () => ({
  fetchVideos: vi.fn(async () => []),
}));
vi.mock("@/server/services/creator-streaming-stats", () => ({
  getStatsWindow: vi.fn(),
  loadSessionSpans: vi.fn(),
}));

import { snapshotRouter } from "@/server/trpc/routers/snapshot";
import {
  averageSessionAirtime,
  completeDayWindow,
} from "@/server/services/streaming-stats";

const HOUR_MS = 60 * 60 * 1000;
const now = new Date();

/** A stream that ended `hoursAgo` hours ago and ran `hours`. */
const stream = (
  platformUserId: string,
  hoursAgo: number,
  hours: number,
  primaryGameName: string,
  platform = "twitch",
) => ({
  platform,
  platformUserId,
  // A merge files the copy's streams under the profile.
  creatorProfileId: MAIN_PROFILE,
  streamBeginsAt: new Date(now.getTime() - (hoursAgo + hours) * HOUR_MS),
  streamEndsAt: new Date(now.getTime() - hoursAgo * HOUR_MS),
  peakViewersAt: null,
  primaryGameName,
  airtimeMinutes: hours * 60,
  averageViewers: 100,
  peakViewers: 200,
  sessionTitle: null,
  sessionViews: null,
  sightingsByDay: null,
});

/**
 * IShowSpeed: three streams of the main channel a week ago, and Kassan247's
 * "Always On" in 210 newer pieces: more than the 200 rows the list reads.
 */
const speedStreams = [
  stream("ishowspeed", 170, 3, "IRL"),
  stream("ishowspeed", 190, 3, "IRL"),
  stream("ishowspeed", 210, 3, "IRL"),
  ...Array.from({ length: 210 }, (_, i) =>
    stream("kassan247", i * 0.5, 0.5, "Always On"),
  ),
];

async function recentStreams(data: FakeDbData) {
  const { db, client } = fakeDb(data);
  const read = vi.spyOn(db.streamSessionFact, "findMany");
  const caller = snapshotRouter.createCaller({
    prisma: client,
    session: null,
    headers: new Headers(),
    user: null,
  } as unknown as Parameters<typeof snapshotRouter.createCaller>[0]);
  const result = await caller.getRecentStreams({
    creatorProfileId: MAIN_PROFILE,
    pageSize: 50,
  });
  const games = new Map<string, number>();
  for (const s of result.sessions) {
    games.set(s.game ?? "", (games.get(s.game ?? "") ?? 0) + 1);
  }
  return {
    total: result.total,
    firstPage: Object.fromEntries(games),
    where: read.mock.calls[0]![0]!.where!,
  };
}

describe("getRecentStreams and the creator's contact", () => {
  it("IShowSpeed repro: Kassan247's streams are not listed, though filed under the profile, and no longer push the main channel's out of the 200 rows", async () => {
    const { total, firstPage, where } = await recentStreams({
      ...ISHOWSPEED,
      tableDay: freshTableDay(now),
      streamSessionFact: speedStreams,
    });
    expect({ total, firstPage }).toEqual({ total: 3, firstPage: { IRL: 3 } });
    expect(where).toEqual({
      NOT: {
        OR: [{ platform: "twitch", OR: [{ platformUserId: "kassan247" }] }],
      },
      OR: [
        { platform: "twitch", OR: [{ platformUserId: "ishowspeed" }] },
        { creatorProfileId: MAIN_PROFILE },
      ],
    });
  });

  it("two excluded channels (Twitch kassan247 and a YouTube one): a stream of either is left out", async () => {
    const { total, firstPage, where } = await recentStreams({
      ...ISHOWSPEED,
      channels: [
        ...ISHOWSPEED.channels,
        channel("UC-old", { platform: "youtube", mergedOn: "copy-old" }),
      ],
      // Both live in the daily file, neither under the contact.
      active: [
        ...ISHOWSPEED.active!,
        { platform: "yt", platformUserId: "UC-old" },
      ],
      tableDay: freshTableDay(now),
      streamSessionFact: [
        stream("ishowspeed", 170, 3, "IRL"),
        stream("kassan247", 1, 20, "Always On"),
        stream("UC-old", 30, 2, "Old Show", "yt"),
        stream("UC-old", 40, 2, "Old Game", "ytg"),
      ],
    });
    expect({ total, firstPage }).toEqual({ total: 1, firstPage: { IRL: 1 } });
    // One NOT over an OR of the channels: none of them may match. A bare
    // list under NOT could be read as "not all of them at once".
    expect(where).toEqual({
      NOT: {
        OR: [
          { platform: "twitch", OR: [{ platformUserId: "kassan247" }] },
          { platform: "yt", OR: [{ platformUserId: "UC-old" }] },
          { platform: "ytg", OR: [{ platformUserId: "UC-old" }] },
        ],
      },
      OR: [
        { platform: "twitch", OR: [{ platformUserId: "ishowspeed" }] },
        { creatorProfileId: MAIN_PROFILE },
      ],
    });
  });

  it.each([
    ["the file is stale", { tableDay: staleTableDay(now) }],
    ["the file was never imported", { tableDay: null }],
    [
      "the profile has no creator row",
      { tableDay: freshTableDay(now), creatorRows: [] },
    ],
    [
      "the profile has two contacts on the day",
      {
        tableDay: freshTableDay(now),
        creatorRows: [creatorRow(7001n), creatorRow(7009n)],
      },
    ],
  ])(
    "not authoritative (%s): the query is the one from before the change",
    async (_case, contact) => {
      const { total, firstPage, where } = await recentStreams({
        ...ISHOWSPEED,
        streamSessionFact: speedStreams,
        ...contact,
      });
      // The 200 newest rows, all Kassan247's.
      expect({ total, firstPage }).toEqual({
        total: 200,
        firstPage: { "Always On": 50 },
      });
      expect(where).toEqual({
        OR: [
          { platform: "twitch", OR: [{ platformUserId: "ishowspeed" }] },
          { platform: "twitch", OR: [{ platformUserId: "kassan247" }] },
          { creatorProfileId: MAIN_PROFILE },
        ],
      });
    },
  );

  it("LofiGirl-shaped: the streams of the channel under another contact are not listed", async () => {
    const { total, firstPage, where } = await recentStreams({
      ...LOFIGIRL,
      tableDay: freshTableDay(now),
      streamSessionFact: [
        stream("lofigirl", 30, 24, "Music"),
        stream("lofi-extra", 2, 5, "Slots"),
      ],
    });
    expect({ total, firstPage }).toEqual({ total: 1, firstPage: { Music: 1 } });
    expect(where).toMatchObject({
      NOT: {
        OR: [{ platform: "twitch", OR: [{ platformUserId: "lofi-extra" }] }],
      },
    });
  });

  it("Asmongold-shaped: the retired @asmongold keeps its streams, also those older than 90 days", async () => {
    // Not live in the file's 90 days and under no other contact: nothing
    // says its old streams are someone else's. The list has no date floor.
    const { total, firstPage, where } = await recentStreams({
      ...ASMONGOLD,
      tableDay: freshTableDay(now),
      streamSessionFact: [
        stream("zackrawrr", 30, 6, "Just Chatting"),
        stream("asmongold247", 2, 20, "Reruns"),
        stream("asmongold", 24 * 200, 8, "World of Warcraft"),
        stream("asmongold", 24 * 400, 8, "Dark Souls"),
      ],
    });
    expect({ total, firstPage }).toEqual({
      total: 4,
      firstPage: {
        "Just Chatting": 1,
        Reruns: 1,
        "World of Warcraft": 1,
        "Dark Souls": 1,
      },
    });
    expect(where).not.toHaveProperty("NOT");
  });

  it("header not confirmed under the contact: streams still follow the single contact, Kassan247's are not listed", async () => {
    const { total, firstPage } = await recentStreams({
      ...ISHOWSPEED,
      channelRows: [],
      tableDay: freshTableDay(now),
      streamSessionFact: speedStreams,
    });
    expect({ total, firstPage }).toEqual({ total: 3, firstPage: { IRL: 3 } });
  });

  it("Caedrel: the streams of caedrel and caedrel247 are both listed", async () => {
    const { total, firstPage, where } = await recentStreams({
      ...CAEDREL,
      tableDay: freshTableDay(now),
      streamSessionFact: [
        stream("caedrel", 30, 5, "League of Legends"),
        stream("caedrel247", 2, 20, "Reruns"),
      ],
    });
    expect({ total, firstPage }).toEqual({
      total: 2,
      firstPage: { "League of Legends": 1, Reruns: 1 },
    });
    expect(where).not.toHaveProperty("NOT");
  });

  it("SwaggFace-style: keeps a stream filed under the profile whose channel id is no account of the creator", async () => {
    // A Kick stream the import matched by name (its id in the session file
    // is not our account's): not a merged copy's channel, so it stays.
    const { total, firstPage } = await recentStreams({
      ...ISHOWSPEED,
      tableDay: freshTableDay(now),
      streamSessionFact: [
        stream("ishowspeed", 170, 3, "IRL"),
        stream("kassan247", 1, 20, "Always On"),
        stream("1404642sh", 50, 2, "Slots", "kick"),
      ],
    });
    expect({ total, firstPage }).toEqual({
      total: 2,
      firstPage: { IRL: 1, Slots: 1 },
    });
  });
});

/** The durations in the list are the ones the average tile measures. */
describe("getRecentStreams durations of cut streams", () => {
  const fact = (
    platform: string,
    begin: string,
    end: string,
    airtimeMinutes: number,
    averageViewers = 100,
  ) => ({
    ...stream("durations", 0, 1, "IRL", platform),
    streamBeginsAt: new Date(begin),
    streamEndsAt: new Date(end),
    airtimeMinutes,
    averageViewers,
  });

  async function listed(streamSessionFact: ReturnType<typeof fact>[]) {
    const { client } = fakeDb({
      ...ISHOWSPEED,
      tableDay: freshTableDay(now),
      streamSessionFact,
    });
    const caller = snapshotRouter.createCaller({
      prisma: client,
      session: null,
      headers: new Headers(),
      user: null,
    } as unknown as Parameters<typeof snapshotRouter.createCaller>[0]);
    const { sessions } = await caller.getRecentStreams({
      creatorProfileId: MAIN_PROFILE,
      pageSize: 50,
    });
    return sessions;
  }

  it("runs a YouTube channel's merged day from its earliest start to its latest measured end", async () => {
    // Two 24/7 streams side by side. On 13 Nov one ends at 12:00 and the
    // other is cut at midnight, which the sighting measures to 23:59.
    const sessions = await listed([
      fact("yt", "2026-11-08T00:00:00Z", "2026-11-13T12:00:00Z", 7920, 100),
      fact("yt", "2026-11-08T06:00:00Z", "2026-11-14T06:00:00Z", 8640, 30),
    ]);
    expect(sessions.map((s) => [s.durationMinutes, s.avgViewers])).toEqual([
      [3240, 30],
      [4319, 130],
      [4319, 130],
      [4319, 130],
      [4319, 130],
    ]);
  });

  it.each([
    ["twitch", [533, 3537]],
    ["kick", [535, 3539]],
  ])("measures the pieces of a cut %s stream", async (platform, minutes) => {
    const sessions = await listed([
      fact(platform, "2026-11-18T13:02:00Z", "2026-11-21T08:57:00Z", 4073),
    ]);
    expect(sessions.map((s) => s.durationMinutes)).toEqual(minutes);
  });

  it("shows a whole Twitch stream's feed airtime as it is", async () => {
    // 719 min elapsed: the airtime is not elapsed - 2 min (717).
    const sessions = await listed([
      fact("twitch", "2026-11-08T10:38:00Z", "2026-11-08T22:37:00Z", 710),
    ]);
    expect(sessions.map((s) => s.durationMinutes)).toEqual([710]);
  });

  const month = completeDayWindow(30, new Date("2026-11-30T00:00:00Z"));
  it.each([
    // Whole, 719 min elapsed: the airtime, not elapsed - 2 min (717).
    ["twitch", "2026-11-08T10:38:00Z", "2026-11-08T22:37:00Z", 700, [700], 700],
    // Whole, explicit zero: 0, not the elapsed 60.
    ["kick", "2026-11-08T10:00:00Z", "2026-11-08T11:00:00Z", 0, [0], 0],
    // Whole, negative: not in the tile's mean, never shown negative.
    ["yt", "2026-11-08T10:00:00Z", "2026-11-08T11:00:00Z", -5, [0], null],
    // Cut at 10 Nov 00:01: 4,321 - 2 min, and a 2 min tail measured 1 min.
    [
      "twitch",
      "2026-11-07T00:00:00Z",
      "2026-11-10T00:04:00Z",
      4323,
      [1, 4319],
      2160,
    ],
  ])(
    "lists a %s stream %s - %s (airtime %s) as the tile measures it",
    async (platform, begin, end, airtime, minutes, tileMinutes) => {
      const stored = fact(platform, begin, end, airtime);
      const sessions = await listed([stored]);
      expect(sessions.map((s) => s.durationMinutes)).toEqual(minutes);
      expect(averageSessionAirtime([stored], month)).toEqual({
        sessions: minutes.length,
        meanSeconds: tileMinutes === null ? null : tileMinutes * 60,
      });
    },
  );
});
