import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import { prisma } from "@twitchmetrics/database";
import { logAudit } from "./audit";
import { notifyUser } from "./claim-notifications";
import { isStarterProfile, takeOwnership } from "./ownership";

/**
 * Manual review: the fallback for a creator who cannot sign in with the
 * channel's own Twitch, Kick or YouTube account. They send evidence, an
 * admin approves or rejects. Approval goes through takeOwnership like every
 * other way of becoming an owner.
 */

export const MAX_PENDING_CLAIMS = 3;
export const MAX_EVIDENCE_URLS = 5;

export type ClaimErrorCode =
  | "rate_limited"
  | "manager_account"
  | "too_many_pending"
  | "profile_not_found"
  | "already_yours"
  | "owned_by_other"
  | "owns_another_profile"
  | "not_pending";

const CLAIM_ERROR_MESSAGES: Record<ClaimErrorCode, string> = {
  rate_limited: "Too many claim attempts. Please try again later.",
  manager_account: "Talent manager accounts cannot claim a creator profile.",
  too_many_pending: `You already have ${MAX_PENDING_CLAIMS} claims waiting for review.`,
  profile_not_found: "Creator profile not found.",
  already_yours: "You already manage this profile.",
  owned_by_other:
    "This profile is managed by another account. Sign in with the channel's own Twitch, Kick or YouTube account and our team will review it.",
  owns_another_profile: "Your account already manages a creator profile.",
  not_pending: "This claim has already been decided.",
};

export class ClaimError extends Error {
  readonly code: ClaimErrorCode;

  constructor(code: ClaimErrorCode) {
    super(CLAIM_ERROR_MESSAGES[code]);
    this.name = "ClaimError";
    this.code = code;
  }
}

const redis =
  process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
    ? new Redis({
        url: process.env.UPSTASH_REDIS_REST_URL,
        token: process.env.UPSTASH_REDIS_REST_TOKEN,
      })
    : null;

const submitLimiter = redis
  ? new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(5, "3600 s"),
      prefix: "ratelimit:claims:ip",
    })
  : null;

async function withinRateLimit(clientIp: string): Promise<boolean> {
  if (!submitLimiter) return true;
  try {
    return (await submitLimiter.limit(clientIp || "unknown")).success;
  } catch {
    // The limiter backend being down must not stop real claims.
    return true;
  }
}

export async function submitManualReview(input: {
  userId: string;
  creatorProfileId: string;
  evidenceUrls: string[];
  notes: string | null;
  clientIp: string;
}): Promise<{ claimRequestId: string }> {
  if (!(await withinRateLimit(input.clientIp))) {
    throw new ClaimError("rate_limited");
  }

  const [user, profile, ownProfile] = await Promise.all([
    prisma.user.findUnique({
      where: { id: input.userId },
      select: { role: true },
    }),
    prisma.creatorProfile.findUnique({
      where: { id: input.creatorProfileId },
      select: {
        id: true,
        userId: true,
        mergedIntoId: true,
        primaryPlatform: true,
      },
    }),
    prisma.creatorProfile.findUnique({
      where: { userId: input.userId },
      select: {
        catalogSource: true,
        platformAccounts: {
          select: { platform: true, discoverySource: true },
        },
      },
    }),
  ]);

  if (!user || user.role === "talent_manager") {
    throw new ClaimError("manager_account");
  }
  if (!profile || profile.mergedIntoId) {
    throw new ClaimError("profile_not_found");
  }
  if (profile.userId === input.userId) throw new ClaimError("already_yours");
  if (profile.userId) throw new ClaimError("owned_by_other");
  if (ownProfile && !isStarterProfile(ownProfile)) {
    throw new ClaimError("owns_another_profile");
  }

  const pending = await prisma.claimRequest.findMany({
    where: { userId: input.userId, status: "pending" },
    select: { id: true, creatorProfileId: true },
  });
  const sameProfile = pending.find(
    (claim) => claim.creatorProfileId === profile.id,
  );
  // Submitting twice (double click, second tab) is the same request.
  if (sameProfile) return { claimRequestId: sameProfile.id };
  if (pending.length >= MAX_PENDING_CLAIMS) {
    throw new ClaimError("too_many_pending");
  }

  const created = await prisma.claimRequest.create({
    data: {
      userId: input.userId,
      creatorProfileId: profile.id,
      method: "manual_review",
      platform: profile.primaryPlatform,
      status: "pending",
      evidenceUrls: input.evidenceUrls.slice(0, MAX_EVIDENCE_URLS),
      claimantNotes: input.notes,
    },
    select: { id: true },
  });

  logAudit({
    userId: input.userId,
    action: "claim.submit",
    targetType: "ClaimRequest",
    targetId: created.id,
    metadata: { creatorProfileId: profile.id },
  });
  return { claimRequestId: created.id };
}

async function pendingClaim(claimRequestId: string) {
  const claim = await prisma.claimRequest.findUnique({
    where: { id: claimRequestId },
    select: {
      id: true,
      status: true,
      userId: true,
      creatorProfileId: true,
      creatorProfile: { select: { displayName: true } },
    },
  });
  if (!claim) throw new ClaimError("profile_not_found");
  if (claim.status !== "pending") throw new ClaimError("not_pending");
  return claim;
}

/** Throws OwnershipError when the claimant cannot become the owner. */
export async function approveClaimRequest(input: {
  claimRequestId: string;
  adminId: string;
  reviewNotes?: string | undefined;
}): Promise<void> {
  const claim = await pendingClaim(input.claimRequestId);

  await takeOwnership({
    userId: claim.userId,
    profileId: claim.creatorProfileId,
    proof: {
      kind: "manual_review",
      claimRequestId: claim.id,
      reviewerId: input.adminId,
    },
  });
  if (input.reviewNotes) {
    await prisma.claimRequest.update({
      where: { id: claim.id },
      data: { reviewNotes: input.reviewNotes },
    });
  }

  logAudit({
    userId: input.adminId,
    action: "claim.approve",
    targetType: "ClaimRequest",
    targetId: claim.id,
    metadata: { reviewNotes: input.reviewNotes ?? null },
  });
  void notifyUser(claim.userId, {
    kind: "claim_approved",
    profileName: claim.creatorProfile.displayName,
  });
}

export async function rejectClaimRequest(input: {
  claimRequestId: string;
  adminId: string;
  reviewNotes: string;
}): Promise<void> {
  const claim = await pendingClaim(input.claimRequestId);
  const now = new Date();

  // Conditional on "still pending": an approval racing this rejection wins.
  const rejected = await prisma.claimRequest.updateMany({
    where: { id: claim.id, status: "pending" },
    data: {
      status: "rejected",
      reviewNotes: input.reviewNotes,
      reviewedBy: input.adminId,
      reviewedAt: now,
      resolvedAt: now,
    },
  });
  if (rejected.count !== 1) throw new ClaimError("not_pending");

  logAudit({
    userId: input.adminId,
    action: "claim.reject",
    targetType: "ClaimRequest",
    targetId: claim.id,
    metadata: { reviewNotes: input.reviewNotes },
  });
  void notifyUser(claim.userId, {
    kind: "claim_rejected",
    profileName: claim.creatorProfile.displayName,
    reason: input.reviewNotes,
  });
}
