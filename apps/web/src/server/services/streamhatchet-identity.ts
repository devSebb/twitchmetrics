import type { Platform, Prisma } from "@twitchmetrics/database";

// Maps a creator's internal platform accounts onto StreamHatchet's platform
// codes + channel ids. Shared by the snapshot router (widget data) and the
// profile layout's data-availability checks so both agree on what exists.

export type StreamHatchetAccount = {
  platform: Platform;
  platformUserId: string;
  platformUsername: string;
};

export type StreamHatchetPlatform = "kick" | "twitch" | "yt" | "ytg";

export const STREAMHATCHET_SUPPORTED_PLATFORMS: Platform[] = [
  "kick",
  "twitch",
  "youtube",
];

export function streamHatchetPlatforms(
  platform: Platform,
): StreamHatchetPlatform[] {
  switch (platform) {
    case "kick":
      return ["kick"];
    case "twitch":
      return ["twitch"];
    case "youtube":
      return ["yt", "ytg"];
    default:
      return [];
  }
}

export function internalPlatformForStreamHatchet(
  platform: string,
): Platform | null {
  switch (platform) {
    case "kick":
      return "kick";
    case "twitch":
      return "twitch";
    case "yt":
    case "ytg":
      return "youtube";
    default:
      return null;
  }
}

/**
 * The creator's streaming channels: the profile's own accounts and those
 * still held by profiles merged into it. A merge leaves a second channel on
 * the same platform on the merged profile (identity/merge.ts), while its
 * stream history moves to the surviving one, so reading the surviving
 * profile's accounts alone drops that channel from every chart and list
 * (caseoh247 under caseoh, 2026-11-30: the Viewer Count chart missed it,
 * the tiles counted it).
 */
export async function getStreamHatchetAccounts(
  prisma: {
    platformAccount: {
      findMany: (args: {
        where: {
          creatorProfile: {
            OR: [{ id: string }, { mergedIntoId: string }];
          };
          platform: { in: Platform[] };
        };
        select: {
          platform: true;
          platformUserId: true;
          platformUsername: true;
        };
      }) => Promise<StreamHatchetAccount[]>;
    };
  },
  creatorProfileId: string,
): Promise<StreamHatchetAccount[]> {
  return prisma.platformAccount.findMany({
    where: {
      // Both conditions sit on the profile, so the database finds the
      // profiles by index first and then their accounts. Written as "this
      // profile's accounts OR accounts of a merged profile" it read both
      // whole tables on every profile view (about 2 s, 2026-12-02).
      creatorProfile: {
        OR: [{ id: creatorProfileId }, { mergedIntoId: creatorProfileId }],
      },
      platform: { in: STREAMHATCHET_SUPPORTED_PLATFORMS },
    },
    select: {
      platform: true,
      platformUserId: true,
      platformUsername: true,
    },
  });
}

export function streamHatchetIdentityWhere(
  accounts: StreamHatchetAccount[],
): Prisma.StreamSessionFactWhereInput[] {
  return accounts.flatMap((account) => {
    const platforms = streamHatchetPlatforms(account.platform);
    if (platforms.length === 0) return [];

    const identity: Prisma.StreamSessionFactWhereInput[] = [
      { platformUserId: account.platformUserId },
    ];

    return platforms.map((platform) => ({ platform, OR: identity }));
  });
}

export function streamHatchetRollupIdentityWhere(
  accounts: StreamHatchetAccount[],
): Prisma.ChannelDailyRollupWhereInput[] {
  return accounts.flatMap((account) => {
    const platforms = streamHatchetPlatforms(account.platform);
    if (platforms.length === 0) return [];

    const identity: Prisma.ChannelDailyRollupWhereInput[] = [
      { platformUserId: account.platformUserId },
    ];

    return platforms.map((platform) => ({ platform, OR: identity }));
  });
}
