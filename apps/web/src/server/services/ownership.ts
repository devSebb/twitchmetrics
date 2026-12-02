import { prisma, Prisma, type Platform } from "@twitchmetrics/database";
import { inngest } from "@/inngest/client";
import { logAudit } from "./audit";

/**
 * The only code that sets or removes the owner of a creator profile.
 *
 * Every path that makes someone an owner — platform sign-in, manual review,
 * an admin transfer — ends here, so the rules hold everywhere:
 *
 *   - a talent manager account never owns a profile;
 *   - a creator account owns at most one profile;
 *   - a tracked profile is never deleted, hidden or renamed by a claim;
 *   - the empty starter profile every creator account begins with is folded
 *     into the profile they claim.
 */

/** Platforms whose login proves ownership of a profile. */
export const STREAMING_PLATFORMS = [
  "twitch",
  "youtube",
  "kick",
] as const satisfies readonly Platform[];

export function isStreamingPlatform(platform: Platform): boolean {
  return (STREAMING_PLATFORMS as readonly Platform[]).includes(platform);
}

export type OwnershipProof =
  | { kind: "platform_login"; platform: Platform }
  | { kind: "manual_review"; claimRequestId: string; reviewerId: string }
  | { kind: "admin_transfer"; adminId: string };

export type OwnershipErrorCode =
  | "user_not_found"
  | "account_suspended"
  | "manager_account"
  | "profile_not_found"
  | "profile_merged"
  | "owned_by_other"
  | "owns_another_profile";

const OWNERSHIP_ERROR_MESSAGES: Record<OwnershipErrorCode, string> = {
  user_not_found: "Account not found.",
  account_suspended: "This account is suspended.",
  manager_account: "Talent manager accounts cannot own a creator profile.",
  profile_not_found: "Creator profile not found.",
  profile_merged: "This profile has been merged into another one.",
  owned_by_other: "This profile is already managed by another account.",
  owns_another_profile: "This account already manages a creator profile.",
};

export class OwnershipError extends Error {
  readonly code: OwnershipErrorCode;

  constructor(code: OwnershipErrorCode) {
    super(OWNERSHIP_ERROR_MESSAGES[code]);
    this.name = "OwnershipError";
    this.code = code;
  }
}

type Db = Prisma.TransactionClient;

const STARTER_CATALOG_SOURCE = "user_claim";

type StarterShape = {
  catalogSource: string | null;
  platformAccounts: { platform: Platform; discoverySource: string | null }[];
};

/**
 * A starter profile is the empty profile created for a creator account, with
 * no streaming channel on it. It carries no public history, so it can be
 * folded into the tracked profile its owner claims.
 */
export function isStarterProfile(profile: StarterShape): boolean {
  return (
    profile.catalogSource === STARTER_CATALOG_SOURCE &&
    !profile.platformAccounts.some(
      (account) =>
        account.discoverySource === null &&
        isStreamingPlatform(account.platform),
    )
  );
}

/** Creates the starter profile for a creator account that has none. */
export async function ensureStarterProfile(
  db: Db,
  input: { userId: string; displayName: string },
): Promise<void> {
  const existing = await db.creatorProfile.findUnique({
    where: { userId: input.userId },
    select: { id: true },
  });
  if (existing) return;

  const slug = `user-${input.userId}`;
  const ownership = {
    userId: input.userId,
    state: "claimed" as const,
    claimedAt: new Date(),
    listed: false,
  };

  // An earlier starter of this account may survive as a retired stub under
  // the same slug (it was folded into a profile they claimed and later
  // lost). Bring it back instead of colliding on the slug.
  const retired = await db.creatorProfile.findUnique({
    where: { slug },
    select: { id: true, userId: true },
  });
  if (retired) {
    await db.creatorProfile.update({
      where: { id: retired.id },
      data: { ...ownership, mergedIntoId: null },
    });
    return;
  }

  await db.creatorProfile.create({
    data: {
      ...ownership,
      slug,
      displayName: input.displayName,
      primaryPlatform: "twitch",
      catalogSource: STARTER_CATALOG_SOURCE,
    },
  });
}

/**
 * Moves manager invitations and access from one profile to another. A
 * manager already present on the target keeps that row.
 */
export async function moveManagerAccess(
  db: Db,
  fromProfileId: string,
  toProfileId: string,
): Promise<void> {
  const [moving, existing] = await Promise.all([
    db.talentManagerAccess.findMany({
      where: { creatorProfileId: fromProfileId },
      select: { id: true, managerId: true },
    }),
    db.talentManagerAccess.findMany({
      where: { creatorProfileId: toProfileId },
      select: { managerId: true },
    }),
  ]);
  const managersOnTarget = new Set(existing.map((row) => row.managerId));
  for (const access of moving) {
    if (managersOnTarget.has(access.managerId)) {
      await db.talentManagerAccess.delete({ where: { id: access.id } });
    } else {
      await db.talentManagerAccess.update({
        where: { id: access.id },
        data: { creatorProfileId: toProfileId },
      });
    }
  }
}

/**
 * Moves what the owner added to their starter profile onto the profile they
 * are claiming, then retires the starter as a redirect stub.
 */
async function absorbStarterProfile(
  db: Db,
  starterId: string,
  targetId: string,
): Promise<void> {
  const [starterAccounts, targetAccounts] = await Promise.all([
    db.platformAccount.findMany({
      where: { creatorProfileId: starterId },
      select: { id: true, platform: true },
    }),
    db.platformAccount.findMany({
      where: { creatorProfileId: targetId },
      select: { id: true, platform: true, discoverySource: true },
    }),
  ]);
  const targetByPlatform = new Map(
    targetAccounts.map((account) => [account.platform, account]),
  );

  for (const account of starterAccounts) {
    const onTarget = targetByPlatform.get(account.platform);
    if (onTarget && onTarget.discoverySource === null) {
      // The tracked profile already has a real account on this platform.
      await db.platformAccount.delete({ where: { id: account.id } });
      continue;
    }
    if (onTarget) {
      // An auto-discovered link gives way to the account the owner connected.
      await db.platformAccount.delete({ where: { id: onTarget.id } });
    }
    await db.platformAccount.update({
      where: { id: account.id },
      data: { creatorProfileId: targetId },
    });
  }

  await db.brandPartnership.updateMany({
    where: { creatorProfileId: starterId },
    data: { creatorProfileId: targetId },
  });

  await moveManagerAccess(db, starterId, targetId);

  await db.creatorProfile.update({
    where: { id: starterId },
    data: {
      userId: null,
      state: "unclaimed",
      claimedAt: null,
      listed: false,
      mergedIntoId: targetId,
    },
  });
}

export type TakeOwnershipInput = {
  userId: string;
  profileId: string;
  proof: OwnershipProof;
};

export type TakeOwnershipResult = {
  status: "owned" | "already_owner";
};

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

async function takeOwnershipTx(
  db: Db,
  input: TakeOwnershipInput,
): Promise<TakeOwnershipResult> {
  const user = await db.user.findUnique({
    where: { id: input.userId },
    select: { role: true, suspended: true },
  });
  if (!user) throw new OwnershipError("user_not_found");
  if (user.suspended) throw new OwnershipError("account_suspended");
  if (user.role === "talent_manager") {
    throw new OwnershipError("manager_account");
  }

  // Lock the profile row first. Two people claiming the same profile then
  // queue up here instead of deadlocking further down, and the second one
  // sees the first one's result.
  await db.$queryRaw`SELECT 1 FROM "CreatorProfile" WHERE "id" = ${input.profileId}::uuid FOR UPDATE`;

  const profile = await db.creatorProfile.findUnique({
    where: { id: input.profileId },
    select: { id: true, userId: true, mergedIntoId: true },
  });
  if (!profile) throw new OwnershipError("profile_not_found");
  if (profile.mergedIntoId) throw new OwnershipError("profile_merged");
  if (profile.userId === input.userId) return { status: "already_owner" };
  if (profile.userId) throw new OwnershipError("owned_by_other");

  const current = await db.creatorProfile.findUnique({
    where: { userId: input.userId },
    select: {
      id: true,
      catalogSource: true,
      platformAccounts: {
        select: { platform: true, discoverySource: true },
      },
    },
  });
  if (current) {
    if (!isStarterProfile(current)) {
      throw new OwnershipError("owns_another_profile");
    }
    await absorbStarterProfile(db, current.id, profile.id);
  }

  const now = new Date();
  // Conditional on "still unowned": two people claiming at the same moment
  // cannot both win.
  const claimed = await db.creatorProfile.updateMany({
    where: { id: profile.id, userId: null, mergedIntoId: null },
    data: {
      userId: input.userId,
      state: "claimed",
      claimedAt: now,
      listed: true,
      snapshotTier: "tier1",
    },
  });
  if (claimed.count !== 1) throw new OwnershipError("owned_by_other");

  // Settle every open claim request on the profile.
  if (input.proof.kind === "manual_review") {
    await db.claimRequest.updateMany({
      where: { id: input.proof.claimRequestId },
      data: {
        status: "approved",
        reviewedBy: input.proof.reviewerId,
        reviewedAt: now,
        resolvedAt: now,
      },
    });
  }
  await db.claimRequest.updateMany({
    where: {
      creatorProfileId: profile.id,
      userId: input.userId,
      status: "pending",
    },
    data: { status: "approved", resolvedAt: now },
  });
  await db.claimRequest.updateMany({
    where: { creatorProfileId: profile.id, status: "pending" },
    data: {
      status: "rejected",
      resolvedAt: now,
      reviewNotes: "Another claim on this profile was confirmed.",
    },
  });

  return { status: "owned" };
}

async function releaseOwnershipTx(
  db: Db,
  profileId: string,
): Promise<string | null> {
  const profile = await db.creatorProfile.findUnique({
    where: { id: profileId },
    select: { userId: true },
  });
  if (!profile) throw new OwnershipError("profile_not_found");
  if (!profile.userId) return null;

  await db.creatorProfile.update({
    where: { id: profileId },
    data: { userId: null, state: "unclaimed", claimedAt: null },
  });
  // The next owner must not inherit the previous owner's tokens or the
  // manager access the previous owner granted.
  await db.platformAccount.updateMany({
    where: { creatorProfileId: profileId },
    data: {
      accessToken: null,
      refreshToken: null,
      tokenExpiresAt: null,
      oauthScopes: [],
      isOAuthConnected: false,
      lastOAuthRefresh: null,
    },
  });
  await db.talentManagerAccess.updateMany({
    where: { creatorProfileId: profileId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  return profile.userId;
}

function actorOf(input: TakeOwnershipInput): string {
  switch (input.proof.kind) {
    case "manual_review":
      return input.proof.reviewerId;
    case "admin_transfer":
      return input.proof.adminId;
    case "platform_login":
      return input.userId;
  }
}

function afterOwnershipTaken(input: TakeOwnershipInput): void {
  logAudit({
    userId: actorOf(input),
    action: "ownership.take",
    targetType: "CreatorProfile",
    targetId: input.profileId,
    metadata: { ownerUserId: input.userId, proof: input.proof },
  });
  // Post-claim enrichment is a background job: never fail the claim on it.
  void inngest
    .send({
      name: "claim/approved",
      data: { creatorProfileId: input.profileId, userId: input.userId },
    })
    .catch(() => undefined);
}

/**
 * Makes `userId` the owner of `profileId`. Safe to call twice: a repeat call
 * by the same user returns `already_owner`. Throws OwnershipError otherwise.
 */
export async function takeOwnership(
  input: TakeOwnershipInput,
): Promise<TakeOwnershipResult> {
  let result: TakeOwnershipResult;
  try {
    result = await prisma.$transaction((tx) => takeOwnershipTx(tx, input));
  } catch (error) {
    // The unique owner column is the last line of defence against one
    // account ending up with two profiles through concurrent requests.
    if (isUniqueViolation(error)) {
      throw new OwnershipError("owns_another_profile");
    }
    throw error;
  }
  if (result.status === "owned") afterOwnershipTaken(input);
  return result;
}

/**
 * Removes the owner of a profile. The profile itself, its accounts and its
 * history stay. Returns the previous owner's user id, or null if unowned.
 */
export async function releaseOwnership(input: {
  profileId: string;
  actorId: string;
  reason: string;
}): Promise<string | null> {
  const previousOwnerId = await prisma.$transaction(async (tx) => {
    const ownerId = await releaseOwnershipTx(tx, input.profileId);
    if (ownerId) await restoreStarterProfile(tx, ownerId);
    return ownerId;
  });
  if (previousOwnerId) {
    logAudit({
      userId: input.actorId,
      action: "ownership.release",
      targetType: "CreatorProfile",
      targetId: input.profileId,
      metadata: { previousOwnerId, reason: input.reason },
    });
  }
  return previousOwnerId;
}

/** A creator account always has a profile to work in. */
async function restoreStarterProfile(db: Db, userId: string): Promise<void> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { role: true, name: true },
  });
  if (!user || user.role === "talent_manager") return;
  await ensureStarterProfile(db, {
    userId,
    displayName: user.name ?? "My Creator Profile",
  });
}

/**
 * Admin action: moves a profile from its current owner to `toUserId` in one
 * transaction. The previous owner keeps their account and gets a starter
 * profile back.
 */
export async function transferOwnership(input: {
  profileId: string;
  toUserId: string;
  adminId: string;
}): Promise<void> {
  const take: TakeOwnershipInput = {
    userId: input.toUserId,
    profileId: input.profileId,
    proof: { kind: "admin_transfer", adminId: input.adminId },
  };

  const previousOwnerId = await prisma.$transaction(async (tx) => {
    const ownerId = await releaseOwnershipTx(tx, input.profileId);
    await takeOwnershipTx(tx, take);
    // After the take, so the previous owner's new starter profile cannot
    // collide with anything the transfer touched.
    if (ownerId && ownerId !== input.toUserId) {
      await restoreStarterProfile(tx, ownerId);
    }
    return ownerId;
  });

  logAudit({
    userId: input.adminId,
    action: "ownership.transfer",
    targetType: "CreatorProfile",
    targetId: input.profileId,
    metadata: { previousOwnerId, newOwnerId: input.toUserId },
  });
  afterOwnershipTaken(take);
}

/**
 * Account deletion: the account stops owning anything. A starter profile is
 * removed with the account; a real profile is released and stays claimable.
 */
export async function detachProfileFromUser(
  db: Db,
  userId: string,
): Promise<void> {
  const profile = await db.creatorProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      catalogSource: true,
      platformAccounts: {
        select: { platform: true, discoverySource: true },
      },
    },
  });
  if (!profile) return;

  if (isStarterProfile(profile) && (await isRemovable(db, profile.id))) {
    await db.platformAccount.deleteMany({
      where: { creatorProfileId: profile.id },
    });
    await db.creatorProfile.delete({ where: { id: profile.id } });
    return;
  }
  await releaseOwnershipTx(db, profile.id);
}

/** Rows without a cascade rule would block deleting the profile. */
async function isRemovable(db: Db, profileId: string): Promise<boolean> {
  const [claims, access, mergedIn] = await Promise.all([
    db.claimRequest.count({ where: { creatorProfileId: profileId } }),
    db.talentManagerAccess.count({ where: { creatorProfileId: profileId } }),
    db.creatorProfile.count({ where: { mergedIntoId: profileId } }),
  ]);
  return claims === 0 && access === 0 && mergedIn === 0;
}
