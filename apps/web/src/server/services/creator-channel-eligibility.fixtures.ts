/**
 * Test fixtures for creator-channel-eligibility.ts and its readers: the
 * cases of QA 2026-12-13 and 12-14 as in-memory rows, and a fake Prisma
 * client that filters them as the database would. No database.
 *
 * Channel ids are the handles, for reading. Follower counts are the QA
 * figures where one was recorded (IShowSpeed 6,728,469; Asmongold's other
 * channels 250,136, asmongold247 251,570, @asmongold 3,523,287; caedrel247
 * 93,345); the rest are made up.
 */
import type { Platform, PrismaClient } from "@twitchmetrics/database";
import {
  channelKey,
  type ContactChannelRow,
  type ContactCreatorRow,
} from "./creator-channel-eligibility";

/** The profile the page is for. A UUID: the tRPC inputs check the format. */
export const MAIN_PROFILE = "11111111-1111-4111-8111-111111111111";

const DAY_MS = 24 * 60 * 60 * 1000;

export type FixtureChannel = {
  creatorProfileId: string;
  platform: Platform;
  platformUserId: string;
  platformUsername: string;
  followerCount: bigint | null;
  otherChannelsFollowerCount: bigint | null;
  lastSyncedAt: Date | null;
};

/** An account of the profile itself, or of a merged copy with `mergedOn`. */
export function channel(
  platformUserId: string,
  fields: Partial<FixtureChannel> & { mergedOn?: string } = {},
): FixtureChannel {
  const { mergedOn, ...rest } = fields;
  return {
    creatorProfileId: mergedOn ?? MAIN_PROFILE,
    platform: "twitch",
    platformUserId,
    platformUsername: platformUserId,
    followerCount: null,
    otherChannelsFollowerCount: null,
    lastSyncedAt: null,
    ...rest,
  };
}

export const creatorRow = (
  contactId: bigint,
  usable = true,
): ContactCreatorRow => ({
  contactId,
  usable7d: usable,
  usable30d: usable,
  usable90d: usable,
});

export const channelRow = (
  contactId: bigint,
  platform: string,
  platformUserId: string,
): ContactChannelRow => ({ contactId, platform, platformUserId });

/** A channel by the daily file's platform code (twitch, kick, yt). */
export type ActiveChannel = { platform: string; platformUserId: string };

export type CreatorCase = {
  channels: FixtureChannel[];
  creatorRows: ContactCreatorRow[];
  channelRows: ContactChannelRow[];
  /** Channels with a day in the daily channel file in the file's 90 days. */
  active?: ActiveChannel[];
};

/** A case's active channels as classifyCreatorChannels takes them. */
export const activeKeys = (c: Pick<CreatorCase, "active">) =>
  new Set(
    (c.active ?? []).map((a) => channelKey(a.platform, a.platformUserId)),
  );

/**
 * IShowSpeed (2026-12-14): the merged copy holds Kassan247, which streams
 * (in the daily file on 08-31 and 12-02..13) and is not under the contact.
 * The header's other channels are NULL, as the import writes "none".
 */
export const ISHOWSPEED: CreatorCase = {
  channels: [
    channel("ishowspeed", {
      followerCount: 6_728_469n,
      otherChannelsFollowerCount: null,
    }),
    channel("kassan247", { mergedOn: "copy-kassan247", followerCount: 53n }),
  ],
  creatorRows: [creatorRow(7001n)],
  channelRows: [channelRow(7001n, "twitch", "ishowspeed")],
  active: [{ platform: "twitch", platformUserId: "kassan247" }],
};

/**
 * LofiGirl's shape: a merged copy's Twitch channel that the file lists
 * under another contact. The header's other channels are NULL.
 */
export const LOFIGIRL: CreatorCase = {
  channels: [
    channel("lofigirl", {
      followerCount: 1_650_000n,
      otherChannelsFollowerCount: null,
    }),
    channel("lofi-extra", { mergedOn: "copy-extra", followerCount: 20_000n }),
  ],
  creatorRows: [creatorRow(7005n)],
  channelRows: [
    channelRow(7005n, "twitch", "lofigirl"),
    channelRow(8800n, "twitch", "lofi-extra"),
  ],
};

/**
 * Asmongold: the header is zackrawrr; asmongold247 is the contact's other
 * channel and holds more followers (251,570) than the header's other
 * channels total (250,136, an older export). The retired @asmongold sits on
 * a merged copy too, has not streamed and is under no contact.
 */
export const ASMONGOLD: CreatorCase = {
  channels: [
    channel("zackrawrr", {
      followerCount: 2_554_990n,
      otherChannelsFollowerCount: 250_136n,
    }),
    channel("asmongold247", {
      mergedOn: "copy-asmongold247",
      followerCount: 251_570n,
    }),
    channel("asmongold", {
      mergedOn: "copy-asmongold",
      followerCount: 3_523_287n,
    }),
  ],
  creatorRows: [creatorRow(7002n)],
  channelRows: [
    channelRow(7002n, "twitch", "zackrawrr"),
    channelRow(7002n, "twitch", "asmongold247"),
  ],
};

/** Caedrel: caedrel and caedrel247 are both the contact's. */
export const CAEDREL: CreatorCase = {
  channels: [
    channel("caedrel", {
      followerCount: 1_811_500n,
      otherChannelsFollowerCount: 93_345n,
    }),
    channel("caedrel247", {
      mergedOn: "copy-caedrel247",
      followerCount: 93_345n,
    }),
  ],
  creatorRows: [creatorRow(7003n)],
  channelRows: [
    channelRow(7003n, "twitch", "caedrel"),
    channelRow(7003n, "twitch", "caedrel247"),
  ],
};

/**
 * A real second YouTube channel that has not streamed: the header's other
 * channels hold 1,000 followers, the matched UC-clips 400 of them, so 600
 * are left for UC-second, which the 90-day file does not list.
 */
export const DORMANT_YOUTUBE_SECONDARY: CreatorCase = {
  channels: [
    channel("UC-main", {
      platform: "youtube",
      followerCount: 2_280_000n,
      otherChannelsFollowerCount: 1_000n,
    }),
    channel("UC-clips", {
      platform: "youtube",
      mergedOn: "copy-clips",
      followerCount: 400n,
    }),
    channel("UC-second", {
      platform: "youtube",
      mergedOn: "copy-second",
      followerCount: 600n,
    }),
  ],
  creatorRows: [creatorRow(7004n)],
  channelRows: [
    channelRow(7004n, "yt", "UC-main"),
    channelRow(7004n, "yt", "UC-clips"),
  ],
};

/** The day the 7/30/90-day file holds when it is up to date at `now`. */
export function freshTableDay(now: Date): Date {
  return new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS - DAY_MS);
}

/** A day the import stopped on: too old to read. */
export function staleTableDay(now: Date): Date {
  return new Date(freshTableDay(now).getTime() - 5 * DAY_MS);
}

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

const OPERATORS = ["in", "not", "gte", "gt", "lte", "lt", "equals", "mode"];

function comparable(value: unknown): number | bigint | string {
  if (value instanceof Date) return value.getTime();
  return value as number | bigint | string;
}

function same(a: unknown, b: unknown): boolean {
  return a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : a === b;
}

function matchesValue(value: unknown, condition: unknown): boolean {
  if (
    condition === null ||
    typeof condition !== "object" ||
    condition instanceof Date
  ) {
    return same(value, condition);
  }
  const filter = condition as Record<string, unknown>;
  // A relation filter: the related row is nested in the fixture row.
  if (!Object.keys(filter).some((key) => OPERATORS.includes(key))) {
    return matchesWhere((value ?? {}) as Row, filter);
  }
  return Object.entries(filter).every(([operator, operand]) => {
    switch (operator) {
      case "in":
        return (operand as unknown[]).some((item) => same(value, item));
      case "not":
        // `not: null` and `not: Prisma.DbNull`: the column is set.
        return operand === null ||
          (typeof operand === "object" && !(operand instanceof Date))
          ? value != null
          : !same(value, operand);
      case "equals":
        return (
          typeof value === "string" &&
          typeof operand === "string" &&
          value.toLowerCase() === operand.toLowerCase()
        );
      case "gte":
        return value != null && comparable(value) >= comparable(operand);
      case "gt":
        return value != null && comparable(value) > comparable(operand);
      case "lte":
        return value != null && comparable(value) <= comparable(operand);
      case "lt":
        return value != null && comparable(value) < comparable(operand);
      default:
        return true;
    }
  });
}

/** Whether `row` passes a Prisma `where` (the subset these services use). */
export function matchesWhere(row: Row, where: Where | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    if (condition === undefined) return true;
    if (key === "OR") {
      return (condition as Where[]).some((part) => matchesWhere(row, part));
    }
    if (key === "AND") {
      return [condition as Where | Where[]]
        .flat()
        .every((part) => matchesWhere(row, part));
    }
    if (key === "NOT") {
      return ![condition as Where | Where[]]
        .flat()
        .some((part) => matchesWhere(row, part));
    }
    return matchesValue(row[key], condition);
  });
}

type FindArgs = {
  where?: Where;
  orderBy?: Record<string, "asc" | "desc">;
  take?: number;
};

function fakeTable(rows: Row[]) {
  const findMany = async (args: FindArgs = {}) => {
    const found = rows.filter((row) => matchesWhere(row, args.where));
    const [order] = Object.entries(args.orderBy ?? {});
    if (order) {
      const [key, direction] = order;
      found.sort((a, b) => {
        const left = comparable(a[key]);
        const right = comparable(b[key]);
        const result = left < right ? -1 : left > right ? 1 : 0;
        return direction === "desc" ? -result : result;
      });
    }
    return args.take === undefined ? found : found.slice(0, args.take);
  };
  return {
    findMany,
    findFirst: async (args: FindArgs = {}) => (await findMany(args))[0] ?? null,
  };
}

export type FakeDbData = Pick<CreatorCase, "channels"> &
  Partial<Pick<CreatorCase, "creatorRows" | "channelRows" | "active">> & {
    /**
     * The newest imported day of the 7/30/90-day file, which the contact
     * rows above are for, and the day `active` channels were live on. Null
     * or absent: never imported.
     */
    tableDay?: Date | null;
    metricSnapshot?: Row[];
    shChannelDaily?: Row[];
    shChannelGameDaily?: Row[];
    channelGameDailyRollup?: Row[];
    channelDailyRollup?: Row[];
    streamSessionFact?: Row[];
  };

/**
 * A Prisma client over in-memory rows, with the tables the profile's
 * follower, games, sessions and viewer readers use. The game catalog is
 * empty.
 */
export function fakeDb(data: FakeDbData) {
  const tableDay = data.tableDay ?? null;
  const db = {
    platformAccount: fakeTable(
      data.channels.map((c) => ({
        ...c,
        creatorProfile: {
          id: c.creatorProfileId,
          mergedIntoId:
            c.creatorProfileId === MAIN_PROFILE ? null : MAIN_PROFILE,
        },
      })),
    ),
    streamHatchetSourceObject: fakeTable(
      tableDay
        ? [
            {
              dataset: "live_metrics",
              status: "completed",
              partitionDate: tableDay,
            },
          ]
        : [],
    ),
    shLiveMetric: fakeTable([
      ...(data.creatorRows ?? []).map((row) => ({
        ...row,
        date: tableDay,
        level: "creator",
        creatorProfileId: MAIN_PROFILE,
        platform: "",
        platformUserId: "",
      })),
      ...(data.channelRows ?? []).map((row) => ({
        ...row,
        date: tableDay,
        level: "channel",
      })),
    ]),
    metricSnapshot: fakeTable(data.metricSnapshot ?? []),
    shChannelDaily: fakeTable([
      ...(data.shChannelDaily ?? []),
      // A day of the daily file for each active channel, on the file's day.
      ...(tableDay ? (data.active ?? []) : []).map((row) => ({
        ...row,
        date: tableDay,
      })),
    ]),
    shChannelGameDaily: fakeTable(data.shChannelGameDaily ?? []),
    channelGameDailyRollup: fakeTable(data.channelGameDailyRollup ?? []),
    channelDailyRollup: fakeTable(data.channelDailyRollup ?? []),
    streamSessionFact: fakeTable(data.streamSessionFact ?? []),
    game: fakeTable([]),
    platformGameMapping: fakeTable([]),
  };
  return { db, client: db as unknown as PrismaClient };
}
