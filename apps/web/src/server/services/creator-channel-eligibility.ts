import type { Platform, PrismaClient } from "@twitchmetrics/database";
import { createLogger } from "@/lib/logger";
import {
  STREAMHATCHET_SUPPORTED_PLATFORMS,
  internalPlatformForStreamHatchet,
  streamHatchetPlatforms,
  type StreamHatchetAccount,
} from "@/server/services/streamhatchet-identity";
import { getFreshLiveMetricsDate } from "@/server/services/streamhatchet/live-metrics";

const log = createLogger("creator-channel-eligibility");

/**
 * Which of a creator's channels count on the profile page, decided when the
 * page is read. Nothing is written.
 *
 * WHY (QA 2026-12-13 and 12-14): a profile's charts read its own accounts
 * and those left on profiles merged into it, and a merge moves the copy's
 * streams to the surviving profile (identity/merge.ts). Where the copy was
 * not the creator's channel, or is one the creator retired, its figures were
 * added: IShowSpeed's Popular Games held 13,720 minutes of "Always On" from
 * Kassan247, and its Follower Growth read 12,035,167 on 08-30 (the main
 * channel's 6.1M plus that copy's 5.9M) and 6,113,518 the day after;
 * Asmongold's Follower Growth added the retired @asmongold (3.5M) to
 * zackrawrr and asmongold247, which the header shows.
 *
 * WHAT: Stream Hatchet's contact says which channels are one creator's. The
 * profile's contact is the one of its creator row in the 7/30/90-day file
 * (ShLiveMetric, the row the page's tiles show), and the contact's channels
 * are that file's channel rows: every channel of the contact that was live
 * in the file's 90 days. With it, per Twitch, YouTube and Kick channel:
 *  - the profile's own account (the header's channel) always counts;
 *  - a merged copy's account with a channel row under the contact counts;
 *  - any other merged copy's account gets ONE reason, the first that holds:
 *    1. "other_contact": the file has its channel row under another
 *       contact. It is another creator's channel.
 *    2. "active_elsewhere": it was live in the file's 90 days (a day in
 *       ShChannelDaily) and still has no row under the contact, which lists
 *       every channel of the contact live in those days.
 *    3. "other_zero": the header account's otherChannelsFollowerCount is 0,
 *       the contact has no other channel on the platform.
 *    4. "other_matched": that count is above 0 and the merged channels under
 *       the contact hold at least as many followers, so no room is left for
 *       this one. One matched channel is not enough by itself.
 *    5. "dormant_uncertain": none of these. The count is unknown (NULL is
 *       what the header import writes for "no other channel" too, so NULL
 *       says nothing), or room is left, or a matched channel's followers
 *       are unknown. It may be a real channel that has not streamed.
 *
 * Streams (Popular Games, Recent Streams, Viewer Count) leave out reasons 1
 * and 2 only: a channel that has not been live keeps its old streams, also
 * where the follower figures say it is not the contact's.
 * Followers (Follower Growth) leave out reasons 1 to 4, and only where the
 * header's own channel has a row under the contact: otherwise the contact
 * and the page may not describe the same channels, and every channel stays.
 * otherChannelsFollowerCount is a total of channels, never a channel: it is
 * compared, and not added to any series here.
 *
 * Without exactly one contact for the profile in a fresh file, with no
 * merged copy holding a channel, or when a lookup fails (logged), nothing
 * is decided and every reader keeps the channels it had.
 */

export type CreatorChannel = {
  creatorProfileId: string;
  platform: Platform;
  platformUserId: string;
  /**
   * The two counts tell reasons 3 and 4 from 5, which only the followers
   * need: the stream readers leave them out, and their unmatched channels
   * without a reason 1 or 2 read "dormant_uncertain".
   */
  followerCount?: bigint | null;
  otherChannelsFollowerCount?: bigint | null;
};

/** A creator row of the 7/30/90-day file on the profile. */
export type ContactCreatorRow = {
  contactId: bigint;
  usable7d: boolean;
  usable30d: boolean;
  usable90d: boolean;
};

/** A channel row of the 7/30/90-day file. */
export type ContactChannelRow = {
  contactId: bigint;
  /** Stream Hatchet's code: twitch, kick, yt (ytg on other tables). */
  platform: string;
  platformUserId: string;
};

/** Why a merged copy's channel is not taken as the contact's (see above). */
export type UnmatchedReason =
  | "other_contact"
  | "active_elsewhere"
  | "other_zero"
  | "other_matched"
  | "dormant_uncertain";

export type ChannelDecision = {
  platform: Platform;
  platformUserId: string;
  /**
   * "header": the profile's own account. "secondary": a merged copy's, under
   * the contact. "unmatched": a merged copy's, not under the contact.
   */
  role: "header" | "secondary" | "unmatched";
  /** Header only: the channel has a row under the contact. */
  confirmed?: boolean;
  /** Unmatched only. */
  reason?: UnmatchedReason;
  /** Counts in Popular Games, Recent Streams and Viewer Count. */
  streams: boolean;
  /** Counts in Follower Growth. */
  followers: boolean;
};

export type ChannelEligibility = {
  /** False: nothing was decided, readers keep every channel. */
  authoritative: boolean;
  decisions: ChannelDecision[];
  /** channelKey of the channels whose streams do not count. */
  excludedFromStreams: ReadonlySet<string>;
  /** channelKey of the channels whose followers do not count. */
  excludedFromFollowers: ReadonlySet<string>;
};

export const NOT_AUTHORITATIVE: ChannelEligibility = {
  authoritative: false,
  decisions: [],
  excludedFromStreams: new Set(),
  excludedFromFollowers: new Set(),
};

/**
 * One key per channel, from our platform or Stream Hatchet's code for it
 * (yt and ytg are one YouTube channel).
 */
export function channelKey(platform: string, platformUserId: string): string {
  return `${internalPlatformForStreamHatchet(platform) ?? platform}:${platformUserId}`;
}

type ContactChannels = {
  /** Channels with a row under the profile's contact. */
  own: Set<string>;
  /** Channels with a row under another contact. */
  others: Set<string>;
};

/** The profile's one contact and the channel rows by it; null without one. */
function contactChannels(
  creatorRows: ContactCreatorRow[],
  channelRows: ContactChannelRow[],
): ContactChannels | null {
  const contactIds = new Set(
    creatorRows
      .filter((row) => row.usable7d || row.usable30d || row.usable90d)
      .map((row) => row.contactId),
  );
  if (contactIds.size !== 1) return null;
  const [contactId] = contactIds;
  const own = new Set<string>();
  const others = new Set<string>();
  for (const row of channelRows) {
    const list = row.contactId === contactId ? own : others;
    list.add(channelKey(row.platform, row.platformUserId));
  }
  return { own, others };
}

const keyOf = (channel: CreatorChannel) =>
  channelKey(channel.platform, channel.platformUserId);

/**
 * The merged copies' channels whose reason depends on whether they were
 * live: those with no channel row at all in the file. Empty without a
 * single contact.
 */
export function channelsNeedingActivity(
  mainProfileId: string,
  channels: CreatorChannel[],
  creatorRows: ContactCreatorRow[],
  channelRows: ContactChannelRow[],
): CreatorChannel[] {
  const contact = contactChannels(creatorRows, channelRows);
  if (!contact) return [];
  return channels.filter(
    (channel) =>
      channel.creatorProfileId !== mainProfileId &&
      STREAMHATCHET_SUPPORTED_PLATFORMS.includes(channel.platform) &&
      !contact.own.has(keyOf(channel)) &&
      !contact.others.has(keyOf(channel)),
  );
}

/**
 * The decision per channel, from the rows of one day of the 7/30/90-day
 * file (the profile's creator rows and the channel rows of its channels)
 * and `activeKeys`, the channelKey of the channels live in the file's 90
 * days. Not authoritative unless the creator rows name exactly one contact.
 */
export function classifyCreatorChannels(
  mainProfileId: string,
  channels: CreatorChannel[],
  creatorRows: ContactCreatorRow[],
  channelRows: ContactChannelRow[],
  activeKeys: ReadonlySet<string> = new Set(),
): ChannelEligibility {
  const contact = contactChannels(creatorRows, channelRows);
  if (!contact) return NOT_AUTHORITATIVE;

  const decisions: ChannelDecision[] = [];
  for (const platform of STREAMHATCHET_SUPPORTED_PLATFORMS) {
    const onPlatform = channels.filter((c) => c.platform === platform);
    const header = onPlatform.find((c) => c.creatorProfileId === mainProfileId);
    const merged = onPlatform.filter(
      (c) => c.creatorProfileId !== mainProfileId,
    );
    const confirmed = !!header && contact.own.has(keyOf(header));
    const other = header?.otherChannelsFollowerCount ?? null;
    // An unknown count adds nothing: the sum can only be too low, which
    // keeps a channel.
    const matchedFollowers = merged
      .filter((c) => contact.own.has(keyOf(c)))
      .reduce((sum, c) => sum + (c.followerCount ?? 0n), 0n);

    if (header) {
      decisions.push({
        platform,
        platformUserId: header.platformUserId,
        role: "header",
        confirmed,
        streams: true,
        followers: true,
      });
    }
    for (const channel of merged) {
      const key = keyOf(channel);
      if (contact.own.has(key)) {
        decisions.push({
          platform,
          platformUserId: channel.platformUserId,
          role: "secondary",
          streams: true,
          followers: true,
        });
        continue;
      }
      const reason: UnmatchedReason = contact.others.has(key)
        ? "other_contact"
        : activeKeys.has(key)
          ? "active_elsewhere"
          : other === 0n
            ? "other_zero"
            : other !== null && other > 0n && matchedFollowers >= other
              ? "other_matched"
              : "dormant_uncertain";
      decisions.push({
        platform,
        platformUserId: channel.platformUserId,
        role: "unmatched",
        reason,
        streams: reason !== "other_contact" && reason !== "active_elsewhere",
        followers: !confirmed || reason === "dormant_uncertain",
      });
    }
  }

  const keysWhere = (left: (d: ChannelDecision) => boolean) =>
    new Set(
      decisions
        .filter(left)
        .map((d) => channelKey(d.platform, d.platformUserId)),
    );
  return {
    authoritative: true,
    decisions,
    excludedFromStreams: keysWhere((d) => !d.streams),
    excludedFromFollowers: keysWhere((d) => !d.followers),
  };
}

/**
 * `rows` without those of the channels whose streams do not count, whatever
 * profile they are filed under: a merge files the copy's rows under the
 * surviving profile. Rows of a channel the creator holds no account for stay
 * (Stream Hatchet's session file has another id than our account for some
 * Kick channels, and those streams are matched to the creator by name).
 */
export function eligibleStreamRows<
  T extends { platform: string; platformUserId: string },
>(eligibility: ChannelEligibility, rows: T[]): T[] {
  const excluded = eligibility.excludedFromStreams;
  if (excluded.size === 0) return rows;
  return rows.filter(
    (row) => !excluded.has(channelKey(row.platform, row.platformUserId)),
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** The longest window of the 7/30/90-day file. */
const ACTIVITY_DAYS = 90;

/** Platform codes in Stream Hatchet's daily channel file (ShChannelDaily). */
const DAILY_FILE_PLATFORM: Partial<Record<Platform, string>> = {
  kick: "kick",
  twitch: "twitch",
  youtube: "yt",
};

/**
 * Which of `candidates` have a day in the daily channel file within the 90
 * days ending on `lastDay`, as channelKey. One lookup per platform.
 */
async function loadActiveChannels(
  prisma: PrismaClient,
  candidates: CreatorChannel[],
  lastDay: Date,
): Promise<Set<string>> {
  const days = Array.from(
    { length: ACTIVITY_DAYS },
    (_, i) => new Date(lastDay.getTime() - i * DAY_MS),
  );
  const idsByPlatform = new Map<string, string[]>();
  for (const channel of candidates) {
    const platform = DAILY_FILE_PLATFORM[channel.platform];
    if (!platform) continue;
    const ids = idsByPlatform.get(platform) ?? [];
    ids.push(channel.platformUserId);
    idsByPlatform.set(platform, ids);
  }
  const active = new Set<string>();
  await Promise.all(
    [...idsByPlatform].map(async ([platform, ids]) => {
      // Every day named, never a range: the file's index is (platform,
      // date, channel), and a range reads each day's whole platform.
      const rows = await prisma.shChannelDaily.findMany({
        where: { platform, date: { in: days }, platformUserId: { in: ids } },
        select: { platformUserId: true },
      });
      for (const row of rows) {
        active.add(channelKey(platform, row.platformUserId));
      }
    }),
  );
  return active;
}

/** What may be logged of a failure: its code or class, never its text. */
function errorLabel(error: unknown): string {
  if (error && typeof error === "object") {
    const { code, name } = error as { code?: unknown; name?: unknown };
    if (typeof code === "string") return code;
    if (typeof name === "string") return name;
  }
  return "unknown";
}

/**
 * classifyCreatorChannels for `channels` (the creator's accounts, merged
 * copies' included), from the newest day of the 7/30/90-day file. No lookup
 * for a creator without a merged copy's channel on Twitch, YouTube or Kick.
 * Otherwise, all by index:
 *  1. the file's day (kept for five minutes by getLiveMetricsDate), fresh
 *     by getFreshLiveMetricsDate's rule measured against yesterday (UTC),
 *     the newest day the page's stats can end on (getLastCompleteStatsDay
 *     is never later), so an import that has stopped is not read here;
 *  2. the profile's creator rows and its channels' channel rows;
 *  3. only for merged channels with no channel row at all: their days in
 *     the daily channel file over the 90 days the file covers, the ones
 *     ending on its day (yesterday when the import is up to date; a day the
 *     file does not cover yet proves nothing about its contacts).
 *
 * A lookup that fails is logged by step and error code or class, and every
 * channel is kept.
 */
export async function loadChannelEligibility(
  prisma: PrismaClient,
  creatorProfileId: string,
  channels: CreatorChannel[],
  now: Date = new Date(),
): Promise<ChannelEligibility> {
  const tracked = channels.filter(
    (c) => streamHatchetPlatforms(c.platform).length > 0,
  );
  if (!tracked.some((c) => c.creatorProfileId !== creatorProfileId)) {
    return NOT_AUTHORITATIVE;
  }
  let step = "file_day";
  try {
    const yesterday = new Date(
      Math.floor(now.getTime() / DAY_MS) * DAY_MS - DAY_MS,
    );
    const date = await getFreshLiveMetricsDate(prisma, yesterday);
    if (!date) return NOT_AUTHORITATIVE;

    step = "contact_rows";
    const [creatorRows, channelRows] = await Promise.all([
      prisma.shLiveMetric.findMany({
        where: { creatorProfileId, level: "creator", date },
        select: {
          contactId: true,
          usable7d: true,
          usable30d: true,
          usable90d: true,
        },
      }),
      // By the channels, not by the contact: the table's index is (date,
      // level, platform, channel, contact). The contact is compared after,
      // which also shows a channel filed under another contact.
      prisma.shLiveMetric.findMany({
        where: {
          date,
          level: "channel",
          platform: {
            in: [
              ...new Set(
                tracked.flatMap((c) => streamHatchetPlatforms(c.platform)),
              ),
            ],
          },
          platformUserId: { in: tracked.map((c) => c.platformUserId) },
        },
        select: { contactId: true, platform: true, platformUserId: true },
      }),
    ]);

    step = "channel_activity";
    const candidates = channelsNeedingActivity(
      creatorProfileId,
      channels,
      creatorRows,
      channelRows,
    );
    const active =
      candidates.length > 0
        ? await loadActiveChannels(prisma, candidates, date)
        : new Set<string>();
    return classifyCreatorChannels(
      creatorProfileId,
      channels,
      creatorRows,
      channelRows,
      active,
    );
  } catch (error) {
    log.warn(
      { step, error: errorLabel(error) },
      "Channel eligibility lookup failed, every channel is kept",
    );
    return NOT_AUTHORITATIVE;
  }
}

/**
 * getStreamHatchetAccounts (streamhatchet-identity.ts: the same accounts, by
 * the same lookup) split by loadChannelEligibility: `accounts` are the
 * channels whose streams count, `excluded` the merged copies' channels that
 * are another contact's or live outside the creator's contact. Nothing is
 * excluded when the contact is not authoritative.
 */
export async function getEligibleStreamHatchetAccounts(
  prisma: PrismaClient,
  creatorProfileId: string,
  now: Date = new Date(),
): Promise<{
  accounts: StreamHatchetAccount[];
  excluded: StreamHatchetAccount[];
}> {
  const rows = await prisma.platformAccount.findMany({
    where: {
      creatorProfile: {
        OR: [{ id: creatorProfileId }, { mergedIntoId: creatorProfileId }],
      },
      platform: { in: STREAMHATCHET_SUPPORTED_PLATFORMS },
    },
    select: {
      creatorProfileId: true,
      platform: true,
      platformUserId: true,
      platformUsername: true,
    },
  });
  const { excludedFromStreams } = await loadChannelEligibility(
    prisma,
    creatorProfileId,
    rows,
    now,
  );
  const accounts: StreamHatchetAccount[] = [];
  const excluded: StreamHatchetAccount[] = [];
  for (const { platform, platformUserId, platformUsername } of rows) {
    const list = excludedFromStreams.has(channelKey(platform, platformUserId))
      ? excluded
      : accounts;
    list.push({ platform, platformUserId, platformUsername });
  }
  return { accounts, excluded };
}
