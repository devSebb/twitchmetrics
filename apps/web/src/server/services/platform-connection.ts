import { prisma, Prisma, type Platform } from "@twitchmetrics/database";
import { encryptToken } from "@/lib/encryption";
import { inngest } from "@/inngest/client";
import { ClaimLockedError, mergeProfiles } from "./identity/merge";
import {
  OwnershipError,
  ensureStarterProfile,
  isStarterProfile,
  isStreamingPlatform,
  moveManagerAccess,
  takeOwnership,
} from "./ownership";
import { openOwnershipConflict } from "./ownership-conflicts";
import {
  PROVIDER_PLATFORM,
  resolveLoginIdentity,
  type LoginIdentity,
  type PlatformLogin,
} from "./platform-identity";

/**
 * What happens when someone signs in with, or connects, a platform account.
 *
 * The login proves they control one channel. From there:
 *
 *   - the channel is on their own profile          → connect it
 *   - it is on an unowned tracked profile          → that profile becomes theirs
 *     (or is merged into the profile they already own)
 *   - it is on a profile someone else owns         → an admin decides
 *   - we do not track it                           → add it to their profile
 *
 * Only Twitch, Kick and YouTube channels can make someone an owner. Talent
 * manager accounts never own a profile, and nothing is claimed before a new
 * account has finished onboarding.
 */

export type ConnectOutcome =
  /** The channel is on the user's profile and is now connected. */
  | "connected"
  /** The user became the owner of the tracked profile. */
  | "claimed"
  /** The tracked profile was merged into the profile the user owns. */
  | "merged"
  /** We did not track the channel; it was added to the user's profile. */
  | "created"
  /** The profile belongs to another account; an admin will decide. */
  | "conflict"
  /** Matched by channel name on a large profile; an admin confirms it. */
  | "pending_review"
  /** The account is linked to a profile the user cannot take over. */
  | "linked_elsewhere"
  /** The user's profile already has a different channel on this platform. */
  | "platform_taken"
  /** Talent manager account: the login is only a login. */
  | "login_only"
  /** Onboarding is not finished; the login is replayed when it is. */
  | "deferred"
  /** The login has no channel (e.g. a Google account without YouTube). */
  | "no_channel"
  | "failed";

export type ConnectResult = {
  outcome: ConnectOutcome;
  platform: Platform;
  creatorProfileId: string | null;
};

/** Profiles above this size need more than a channel-name match. */
export const HIGH_VALUE_FOLLOWERS = 100_000;

export function parseOAuthScopes(scope: string | null): string[] {
  if (!scope) return [];
  return scope
    .split(/[,\s]+/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

/* ------------------------------------------------------------------ */
/*  Kick ids                                                           */
/* ------------------------------------------------------------------ */

/**
 * The catalog keys Kick channels on Stream Hatchet's ids, in two shapes:
 * `<kick user id>sh`, and a bare number that is Kick's *channel* id. Kick's
 * login returns the *user* id, so a bare number can never be compared with
 * it — two different channels can share one number across the two id spaces.
 */
const kickCatalogKey = (kickUserId: string) => `${kickUserId}sh`;

/** The platformUserId we store for a channel we start tracking ourselves. */
function accountKeyFor(identity: LoginIdentity): string {
  return identity.platform === "kick"
    ? kickCatalogKey(identity.loginUserId)
    : identity.loginUserId;
}

/* ------------------------------------------------------------------ */
/*  Finding the tracked account behind a login                         */
/* ------------------------------------------------------------------ */

const TRACKED_ACCOUNT_SELECT = {
  id: true,
  creatorProfileId: true,
  platform: true,
  platformUserId: true,
  loginUserId: true,
  discoverySource: true,
  creatorProfile: {
    select: {
      id: true,
      userId: true,
      mergedIntoId: true,
      totalFollowers: true,
    },
  },
} satisfies Prisma.PlatformAccountSelect;

type TrackedAccount = Prisma.PlatformAccountGetPayload<{
  select: typeof TRACKED_ACCOUNT_SELECT;
}>;

type Match = {
  account: TrackedAccount;
  /** `id`: the platform's id matched. `name`: only the channel name did. */
  strength: "id" | "name";
};

async function findById(
  identity: LoginIdentity,
): Promise<TrackedAccount | null> {
  const { platform, loginUserId } = identity;
  const rows = await prisma.platformAccount.findMany({
    where: {
      platform,
      OR: [{ loginUserId }, { platformUserId: accountKeyFor(identity) }],
    },
    select: TRACKED_ACCOUNT_SELECT,
    take: 2,
  });
  // A row this login was attached to before wins over a second catalog row
  // for the same channel.
  return rows.find((row) => row.loginUserId === loginUserId) ?? rows[0] ?? null;
}

/** Kick only: the channel's name, as Kick reports it for the logged-in user. */
async function findKickByName(
  identity: LoginIdentity,
): Promise<TrackedAccount | null> {
  const names = new Set<string>();
  if (identity.channelName) names.add(identity.channelName);
  if (identity.username) {
    names.add(identity.username);
    names.add(identity.username.toLowerCase());
  }
  if (names.size === 0) return null;

  // Only rows whose Kick user id is unknown can be matched by name. A row
  // that records one (`<id>sh`, or a login attached earlier) belongs to that
  // user id and nobody else, whatever the channel is called today.
  const tracked = {
    platform: "kick" as const,
    discoverySource: null,
    loginUserId: null,
    NOT: { platformUserId: { endsWith: "sh" } },
    creatorProfile: { mergedIntoId: null },
  };
  const byFollowers = {
    followerCount: { sort: "desc", nulls: "last" },
  } as const;

  // Exact spellings first: they use the platformUsername index.
  const exact = await prisma.platformAccount.findFirst({
    where: { ...tracked, platformUsername: { in: [...names] } },
    select: TRACKED_ACCOUNT_SELECT,
    orderBy: byFollowers,
  });
  if (exact || !identity.channelName) return exact;

  return prisma.platformAccount.findFirst({
    where: {
      ...tracked,
      platformUsername: { equals: identity.channelName, mode: "insensitive" },
    },
    select: TRACKED_ACCOUNT_SELECT,
    orderBy: byFollowers,
  });
}

async function findTrackedAccount(
  identity: LoginIdentity,
): Promise<Match | null> {
  const byId = await findById(identity);
  if (byId) return { account: byId, strength: "id" };
  if (identity.platform !== "kick") return null;

  const byName = await findKickByName(identity);
  return byName ? { account: byName, strength: "name" } : null;
}

type ProfileRef = {
  id: string;
  userId: string | null;
  totalFollowers: bigint;
};

/** An account can sit on a merged-away stub: act on the profile it points to. */
async function canonicalProfile(account: TrackedAccount): Promise<ProfileRef> {
  let profile: ProfileRef & { mergedIntoId: string | null } =
    account.creatorProfile;
  for (let hop = 0; hop < 5 && profile.mergedIntoId; hop += 1) {
    const next = await prisma.creatorProfile.findUnique({
      where: { id: profile.mergedIntoId },
      select: {
        id: true,
        userId: true,
        mergedIntoId: true,
        totalFollowers: true,
      },
    });
    if (!next) break;
    profile = next;
  }
  return profile;
}

/* ------------------------------------------------------------------ */
/*  Writing the connection                                             */
/* ------------------------------------------------------------------ */

type TokenData = {
  accessToken: string | null;
  refreshToken: string | null;
  tokenExpiresAt: Date | null;
  oauthScopes: string[];
};

async function tokenDataFor(login: PlatformLogin): Promise<TokenData> {
  return {
    accessToken: login.accessToken
      ? await encryptToken(login.accessToken)
      : null,
    refreshToken: login.refreshToken
      ? await encryptToken(login.refreshToken)
      : null,
    tokenExpiresAt: login.expiresAt ? new Date(login.expiresAt * 1000) : null,
    oauthScopes: parseOAuthScopes(login.scope),
  };
}

function connectionFields(identity: LoginIdentity, tokens: TokenData) {
  // Kick snapshots look tracked channels up by the stored username, so an
  // existing Kick row keeps the spelling the catalog gave it.
  const username = identity.platform === "kick" ? null : identity.username;
  return {
    ...tokens,
    isOAuthConnected: true,
    lastOAuthRefresh: new Date(),
    // Connecting makes an auto-discovered link a real, tracked account.
    discoverySource: null,
    ...(username ? { platformUsername: username } : {}),
    ...(identity.displayName
      ? { platformDisplayName: identity.displayName }
      : {}),
    ...(identity.profileUrl ? { platformUrl: identity.profileUrl } : {}),
    ...(identity.avatarUrl ? { platformAvatarUrl: identity.avatarUrl } : {}),
  };
}

async function attachLogin(
  account: { id: string; platformUserId: string },
  identity: LoginIdentity,
  tokens: TokenData,
  moveToProfileId?: string,
): Promise<void> {
  await prisma.platformAccount.update({
    where: { id: account.id },
    data: {
      ...connectionFields(identity, tokens),
      ...(account.platformUserId === identity.loginUserId
        ? {}
        : { loginUserId: identity.loginUserId }),
      ...(moveToProfileId ? { creatorProfileId: moveToProfileId } : {}),
    },
  });
}

const OWN_PROFILE_SELECT = {
  id: true,
  catalogSource: true,
  platformAccounts: {
    select: { id: true, platform: true, discoverySource: true },
  },
} satisfies Prisma.CreatorProfileSelect;

type OwnProfile = Prisma.CreatorProfileGetPayload<{
  select: typeof OWN_PROFILE_SELECT;
}>;

async function ownProfileOf(userId: string): Promise<OwnProfile> {
  const find = () =>
    prisma.creatorProfile.findUnique({
      where: { userId },
      select: OWN_PROFILE_SELECT,
    });
  const existing = await find();
  if (existing) return existing;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true },
  });
  await prisma.$transaction((tx) =>
    ensureStarterProfile(tx, {
      userId,
      displayName: user?.name ?? "My Creator Profile",
    }),
  );
  const created = await find();
  if (!created) throw new Error("Could not create a profile for this account");
  return created;
}

/**
 * Frees the platform slot on the user's profile for an incoming account.
 * Returns false when a real, different channel already holds it.
 */
async function freePlatformSlot(
  own: OwnProfile,
  platform: Platform,
  incomingAccountId?: string,
): Promise<boolean> {
  const holder = own.platformAccounts.find(
    (account) =>
      account.platform === platform && account.id !== incomingAccountId,
  );
  if (!holder) return true;
  if (holder.discoverySource === null) return false;
  // An auto-discovered link gives way to the account the owner signs in with.
  await prisma.platformAccount.delete({ where: { id: holder.id } });
  return true;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/* ------------------------------------------------------------------ */
/*  The four situations                                                */
/* ------------------------------------------------------------------ */

type Context = {
  userId: string;
  identity: LoginIdentity;
  tokens: TokenData;
};

type Decision = {
  outcome: ConnectOutcome;
  creatorProfileId: string | null;
  /** Set when an account ended up connected, to start its first snapshot. */
  connectedAccount?: { id: string; platformUserId: string };
};

/** The channel is not in our catalog: start tracking it on their profile. */
async function addUntrackedChannel(ctx: Context): Promise<Decision> {
  const { identity, tokens, userId } = ctx;
  const own = await ownProfileOf(userId);
  if (!(await freePlatformSlot(own, identity.platform))) {
    return { outcome: "platform_taken", creatorProfileId: own.id };
  }

  const streaming = isStreamingPlatform(identity.platform);
  const firstChannel = streaming && isStarterProfile(own);
  const platformUserId = accountKeyFor(identity);

  const created = await prisma.$transaction(async (tx) => {
    if (streaming) {
      await tx.creatorProfile.update({
        where: { id: own.id },
        data: {
          listed: true,
          ...(firstChannel ? { primaryPlatform: identity.platform } : {}),
        },
      });
    }
    return tx.platformAccount.create({
      data: {
        creatorProfileId: own.id,
        platform: identity.platform,
        platformUserId,
        ...(platformUserId === identity.loginUserId
          ? {}
          : { loginUserId: identity.loginUserId }),
        ...connectionFields(identity, tokens),
        // Kick: the URL name, which is what Kick lookups go by.
        platformUsername:
          identity.channelName ?? identity.username ?? identity.loginUserId,
      },
      select: { id: true, platformUserId: true },
    });
  });

  return {
    outcome: "created",
    creatorProfileId: own.id,
    connectedAccount: created,
  };
}

/**
 * A social account (X, TikTok, Instagram) or an auto-discovered link never
 * decides who owns a profile. The account itself follows its verified owner.
 */
async function connectSocialAccount(
  ctx: Context,
  match: Match,
  profile: ProfileRef,
): Promise<Decision> {
  const { identity, tokens, userId } = ctx;
  const own = await ownProfileOf(userId);

  if (profile.id === own.id) {
    await attachLogin(match.account, identity, tokens);
    return {
      outcome: "connected",
      creatorProfileId: own.id,
      connectedAccount: match.account,
    };
  }
  if (profile.userId) {
    return { outcome: "linked_elsewhere", creatorProfileId: null };
  }
  if (!(await freePlatformSlot(own, identity.platform, match.account.id))) {
    return { outcome: "platform_taken", creatorProfileId: own.id };
  }
  await attachLogin(match.account, identity, tokens, own.id);
  return {
    outcome: "connected",
    creatorProfileId: own.id,
    connectedAccount: match.account,
  };
}

/** Kick, large profile, channel name is the only thing that matched. */
async function requestNameMatchReview(
  ctx: Context,
  profile: ProfileRef,
): Promise<Decision> {
  const { identity, userId } = ctx;
  const pending = await prisma.claimRequest.findFirst({
    where: { creatorProfileId: profile.id, userId, status: "pending" },
    select: { id: true },
  });
  if (!pending) {
    await prisma.claimRequest.create({
      data: {
        creatorProfileId: profile.id,
        userId,
        method: "manual_review",
        platform: identity.platform,
        status: "pending",
        claimantNotes:
          `Signed in with Kick as "${identity.username ?? identity.channelName}" ` +
          `(Kick user id ${identity.loginUserId}). The catalog holds this channel ` +
          "under a Stream Hatchet id, so only the channel name could be compared.",
      },
    });
  }
  return { outcome: "pending_review", creatorProfileId: profile.id };
}

/** The channel is on an unowned tracked profile. */
async function claimTrackedProfile(
  ctx: Context,
  match: Match,
  profile: ProfileRef,
): Promise<Decision> {
  const { identity, tokens, userId } = ctx;
  const own = await ownProfileOf(userId);

  if (isStarterProfile(own)) {
    await takeOwnership({
      userId,
      profileId: profile.id,
      proof: { kind: "platform_login", platform: identity.platform },
    });
    await attachLogin(match.account, identity, tokens);
    return {
      outcome: "claimed",
      creatorProfileId: profile.id,
      connectedAccount: match.account,
    };
  }

  // They already own a real profile: the tracked one joins it.
  if (!(await freePlatformSlot(own, identity.platform, match.account.id))) {
    return { outcome: "platform_taken", creatorProfileId: own.id };
  }
  await mergeProfiles({
    canonicalId: own.id,
    otherId: profile.id,
    signal: "oauth",
    confidence: 1,
    decidedBy: userId,
    evidence: {
      platform: identity.platform,
      loginUserId: identity.loginUserId,
      match: match.strength,
    },
  });
  // Manager invitations sent to the tracked profile follow it.
  await prisma.$transaction((tx) => moveManagerAccess(tx, profile.id, own.id));
  await attachLogin(match.account, identity, tokens, own.id);
  return {
    outcome: "merged",
    creatorProfileId: own.id,
    connectedAccount: match.account,
  };
}

async function decide(ctx: Context, isRetry = false): Promise<Decision> {
  const { identity, tokens, userId } = ctx;
  const match = await findTrackedAccount(identity);
  if (!match) return addUntrackedChannel(ctx);

  const profile = await canonicalProfile(match.account);
  const provesOwnership =
    isStreamingPlatform(identity.platform) &&
    match.account.discoverySource === null;
  if (!provesOwnership) return connectSocialAccount(ctx, match, profile);

  if (profile.userId === userId) {
    await attachLogin(match.account, identity, tokens);
    return {
      outcome: "connected",
      creatorProfileId: profile.id,
      connectedAccount: match.account,
    };
  }

  const nameOnly = match.strength === "name";
  const highValue = profile.totalFollowers > BigInt(HIGH_VALUE_FOLLOWERS);

  if (profile.userId) {
    // A bare name match is not proof enough to challenge an owner.
    if (nameOnly)
      return { outcome: "linked_elsewhere", creatorProfileId: null };
    await openOwnershipConflict({
      profileId: profile.id,
      challengerUserId: userId,
      ownerUserId: profile.userId,
      platform: identity.platform,
    });
    return { outcome: "conflict", creatorProfileId: profile.id };
  }

  if (nameOnly && highValue) return requestNameMatchReview(ctx, profile);

  try {
    return await claimTrackedProfile(ctx, match, profile);
  } catch (error) {
    // Someone else became the owner between the lookup and the claim: look
    // again, once, and it resolves as a conflict.
    const lostRace =
      error instanceof ClaimLockedError ||
      (error instanceof OwnershipError && error.code === "owned_by_other");
    if (lostRace && !isRetry) return decide(ctx, true);
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/*  Entry points                                                       */
/* ------------------------------------------------------------------ */

async function recordOutcome(
  userId: string,
  result: ConnectResult,
): Promise<void> {
  await prisma.platformConnectEvent
    .create({
      data: {
        userId,
        platform: result.platform,
        outcome: result.outcome,
        creatorProfileId: result.creatorProfileId,
      },
    })
    .catch((error: unknown) => {
      console.error("[platform-connection] outcome not recorded", { error });
    });
}

/**
 * Handles one platform login for `userId`. Never throws: every ending is a
 * ConnectOutcome, recorded so the page the user returns to can explain it.
 * Returns null for a provider that is not a platform.
 */
export async function connectPlatform(
  input: PlatformLogin & { userId: string },
): Promise<ConnectResult | null> {
  const platform = PROVIDER_PLATFORM[input.provider];
  if (!platform) return null;

  const { userId } = input;
  let result: ConnectResult;
  let connectedAccount: Decision["connectedAccount"];

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, hasCompletedOnboarding: true, suspended: true },
    });
    if (!user || user.suspended) {
      result = { outcome: "failed", platform, creatorProfileId: null };
    } else if (user.role === "talent_manager") {
      result = { outcome: "login_only", platform, creatorProfileId: null };
    } else if (!user.hasCompletedOnboarding) {
      result = { outcome: "deferred", platform, creatorProfileId: null };
    } else {
      const identity = await resolveLoginIdentity(input);
      if (!identity?.loginUserId) {
        result = { outcome: "no_channel", platform, creatorProfileId: null };
      } else {
        const tokens = await tokenDataFor(input);
        const decision = await decide({ userId, identity, tokens });
        connectedAccount = decision.connectedAccount;
        result = {
          outcome: decision.outcome,
          platform,
          creatorProfileId: decision.creatorProfileId,
        };
      }
    }
  } catch (error) {
    console.error("[platform-connection] connect failed", {
      userId,
      platform,
      // Two logins racing for the same row end here; the retry succeeds.
      uniqueViolation: isUniqueViolation(error),
      error,
    });
    result = { outcome: "failed", platform, creatorProfileId: null };
  }

  // Only real attempts are worth a message; these two are silent by design.
  if (result.outcome !== "deferred" && result.outcome !== "login_only") {
    await recordOutcome(userId, result);
  }

  if (connectedAccount && result.creatorProfileId) {
    // First snapshot so the dashboard is not empty. Background, best effort.
    void inngest
      .send({
        name: "creator/platform.connected",
        data: {
          creatorProfileId: result.creatorProfileId,
          platform,
          platformUserId: connectedAccount.platformUserId,
          platformAccountId: connectedAccount.id,
        },
      })
      .catch(() => undefined);
  }

  return result;
}

/** Ownership-proving logins first, so a claim lands before social accounts. */
const REPLAY_ORDER = [
  "twitch",
  "kick",
  "google",
  "twitter",
  "tiktok",
  "instagram",
];

/**
 * Replays the platform logins stored for an account. Run when onboarding
 * finishes, because nothing is claimed while the role is still unknown.
 */
export async function connectStoredLogins(
  userId: string,
): Promise<ConnectResult[]> {
  const logins = await prisma.account.findMany({
    where: { userId, provider: { in: REPLAY_ORDER } },
    select: {
      provider: true,
      providerAccountId: true,
      access_token: true,
      refresh_token: true,
      expires_at: true,
      scope: true,
    },
  });
  logins.sort(
    (a, b) =>
      REPLAY_ORDER.indexOf(a.provider) - REPLAY_ORDER.indexOf(b.provider),
  );

  const results: ConnectResult[] = [];
  for (const login of logins) {
    const result = await connectPlatform({
      userId,
      provider: login.provider,
      providerAccountId: login.providerAccountId,
      accessToken: login.access_token,
      refreshToken: login.refresh_token,
      expiresAt: login.expires_at,
      scope: login.scope,
    });
    if (result) results.push(result);
  }
  return results;
}

/**
 * Keeps the stored copy of a login's tokens current. Auth.js writes them
 * once, when the login is first linked; replaying a stale copy would fail.
 */
export async function refreshStoredLogin(login: PlatformLogin): Promise<void> {
  if (!login.accessToken) return;
  await prisma.account.updateMany({
    where: {
      provider: login.provider,
      providerAccountId: login.providerAccountId,
    },
    data: {
      access_token: login.accessToken,
      ...(login.refreshToken ? { refresh_token: login.refreshToken } : {}),
      expires_at: login.expiresAt,
      scope: login.scope,
    },
  });
}
