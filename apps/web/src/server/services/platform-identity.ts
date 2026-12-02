import type { Platform } from "@twitchmetrics/database";
import { fetchKickChannelByUserToken } from "@/server/adapters/kick";
import { fetchUserDetailsByIds } from "@/server/adapters/twitch";
import { getYouTubeChannelId } from "./youtube-channel";

/**
 * Who a platform login says the person is: the channel id the platform
 * vouches for, plus the display details we copy onto the account row.
 */

/** What Auth.js hands over after a platform login. */
export type PlatformLogin = {
  provider: string;
  providerAccountId: string;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
  scope: string | null;
  /** The provider's profile payload. Absent when replaying a stored login. */
  profile?: unknown;
};

export type LoginIdentity = {
  platform: Platform;
  /** The id the platform's login returns for this channel. */
  loginUserId: string;
  /** Kick only: the channel's URL name, lower case. */
  channelName: string | null;
  username: string | null;
  displayName: string | null;
  profileUrl: string | null;
  avatarUrl: string | null;
};

export const PROVIDER_PLATFORM: Readonly<Record<string, Platform>> = {
  twitch: "twitch",
  google: "youtube",
  twitter: "x",
  instagram: "instagram",
  tiktok: "tiktok",
  kick: "kick",
};

/** The login provider for each platform (the inverse of PROVIDER_PLATFORM). */
export const PLATFORM_PROVIDER: Readonly<Record<Platform, string>> = {
  twitch: "twitch",
  youtube: "google",
  x: "twitter",
  instagram: "instagram",
  tiktok: "tiktok",
  kick: "kick",
};

function stringField(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object") return null;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" && field.length > 0 ? field : null;
}

async function twitchIdentity(login: PlatformLogin): Promise<LoginIdentity> {
  const loginUserId =
    stringField(login.profile, "sub") ?? login.providerAccountId;
  let username =
    stringField(login.profile, "preferred_username") ??
    stringField(login.profile, "login") ??
    stringField(login.profile, "username");
  let displayName =
    stringField(login.profile, "name") ??
    stringField(login.profile, "display_name");
  let avatarUrl = stringField(login.profile, "picture");

  if (!username) {
    // Replaying a stored login: the profile payload is gone, ask Twitch.
    const [detail] = await fetchUserDetailsByIds([loginUserId]).catch(() => []);
    if (detail) {
      username = detail.login;
      displayName = detail.displayName;
      avatarUrl = detail.avatarUrl;
    }
  }

  return {
    platform: "twitch",
    loginUserId,
    channelName: null,
    username,
    displayName: displayName ?? username,
    profileUrl: username ? `https://twitch.tv/${username}` : null,
    avatarUrl,
  };
}

async function youtubeIdentity(
  login: PlatformLogin,
): Promise<LoginIdentity | null> {
  // A Google account is not a channel: only the channel id proves anything.
  if (!login.accessToken) return null;
  const channelId = await getYouTubeChannelId(login.accessToken);
  if (!channelId) return null;
  return {
    platform: "youtube",
    loginUserId: channelId,
    channelName: null,
    username: null,
    displayName: null,
    profileUrl: `https://www.youtube.com/channel/${channelId}`,
    avatarUrl: null,
  };
}

async function kickIdentity(
  login: PlatformLogin,
): Promise<LoginIdentity | null> {
  if (!login.providerAccountId) return null;
  const channel = login.accessToken
    ? await fetchKickChannelByUserToken(login.accessToken).catch(() => null)
    : null;
  const channelName = channel?.slug ? channel.slug.toLowerCase() : null;
  const username = stringField(login.profile, "name") ?? channelName;

  return {
    platform: "kick",
    loginUserId: login.providerAccountId,
    channelName,
    username,
    displayName: username,
    profileUrl: channelName ? `https://kick.com/${channelName}` : null,
    avatarUrl:
      stringField(login.profile, "profile_picture") ??
      channel?.profile_picture ??
      null,
  };
}

function xIdentity(login: PlatformLogin): LoginIdentity {
  const data =
    login.profile && typeof login.profile === "object"
      ? (login.profile as { data?: unknown }).data
      : null;
  const username = stringField(data, "username");
  return {
    platform: "x",
    loginUserId: stringField(data, "id") ?? login.providerAccountId,
    channelName: null,
    username,
    displayName: stringField(data, "name") ?? username,
    profileUrl: username ? `https://x.com/${username}` : null,
    avatarUrl: stringField(data, "profile_image_url"),
  };
}

function tiktokIdentity(login: PlatformLogin): LoginIdentity {
  const username = stringField(login.profile, "username");
  return {
    platform: "tiktok",
    loginUserId: login.providerAccountId,
    channelName: null,
    username,
    displayName: stringField(login.profile, "display_name") ?? username,
    profileUrl:
      stringField(login.profile, "profile_deep_link") ??
      (username ? `https://www.tiktok.com/@${username}` : null),
    avatarUrl: stringField(login.profile, "avatar_url"),
  };
}

/**
 * Returns null when the login does not identify a channel (unknown provider,
 * a Google account without a YouTube channel, a login with no id).
 */
export async function resolveLoginIdentity(
  login: PlatformLogin,
): Promise<LoginIdentity | null> {
  const platform = PROVIDER_PLATFORM[login.provider];
  if (!platform) return null;

  switch (platform) {
    case "twitch":
      return login.providerAccountId ? twitchIdentity(login) : null;
    case "youtube":
      return youtubeIdentity(login);
    case "kick":
      return kickIdentity(login);
    case "x":
      return xIdentity(login);
    case "tiktok":
      return login.providerAccountId ? tiktokIdentity(login) : null;
    case "instagram":
      return login.providerAccountId
        ? {
            platform,
            loginUserId: login.providerAccountId,
            channelName: null,
            username: null,
            displayName: null,
            profileUrl: null,
            avatarUrl: null,
          }
        : null;
  }
}
