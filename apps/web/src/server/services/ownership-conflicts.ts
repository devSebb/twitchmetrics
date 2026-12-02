import { prisma, Prisma, type Platform } from "@twitchmetrics/database";
import { logAudit } from "./audit";
import { notifyUser } from "./claim-notifications";
import { transferOwnership } from "./ownership";

/**
 * A verified channel owner met a profile that another account already owns.
 * Nothing changes on the profile until an admin transfers it or keeps the
 * current owner.
 */

export class ConflictStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictStateError";
  }
}

/** Idempotent: one open conflict per challenger and profile. */
export async function openOwnershipConflict(input: {
  profileId: string;
  challengerUserId: string;
  ownerUserId: string;
  platform: Platform;
}): Promise<void> {
  const existing = await prisma.ownershipConflict.findFirst({
    where: {
      creatorProfileId: input.profileId,
      challengerUserId: input.challengerUserId,
      status: "open",
    },
    select: { id: true },
  });
  if (existing) return;

  let conflictId: string;
  try {
    const created = await prisma.ownershipConflict.create({
      data: {
        creatorProfileId: input.profileId,
        challengerUserId: input.challengerUserId,
        ownerUserId: input.ownerUserId,
        platform: input.platform,
      },
      select: { id: true, creatorProfile: { select: { displayName: true } } },
    });
    conflictId = created.id;
    void notifyUser(input.challengerUserId, {
      kind: "conflict_opened",
      profileName: created.creatorProfile.displayName,
    });
  } catch (error) {
    // A concurrent login opened it first (partial unique index).
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return;
    }
    throw error;
  }

  logAudit({
    userId: input.challengerUserId,
    action: "ownership.conflict_opened",
    targetType: "CreatorProfile",
    targetId: input.profileId,
    metadata: {
      conflictId,
      ownerUserId: input.ownerUserId,
      platform: input.platform,
    },
  });
}

export async function resolveOwnershipConflict(input: {
  conflictId: string;
  action: "transfer" | "keep";
  adminId: string;
  notes?: string | undefined;
}): Promise<void> {
  const conflict = await prisma.ownershipConflict.findUnique({
    where: { id: input.conflictId },
    select: {
      id: true,
      status: true,
      creatorProfileId: true,
      challengerUserId: true,
      creatorProfile: { select: { displayName: true, userId: true } },
    },
  });
  if (!conflict) throw new ConflictStateError("Conflict not found.");
  if (conflict.status !== "open") {
    throw new ConflictStateError("This conflict is already resolved.");
  }

  const currentOwnerId = conflict.creatorProfile.userId;
  const profileName = conflict.creatorProfile.displayName;

  if (input.action === "transfer") {
    await transferOwnership({
      profileId: conflict.creatorProfileId,
      toUserId: conflict.challengerUserId,
      adminId: input.adminId,
    });
  }

  // Conditional on "still open" so two admins cannot both resolve it.
  const resolved = await prisma.ownershipConflict.updateMany({
    where: { id: conflict.id, status: "open" },
    data: {
      status: input.action === "transfer" ? "transferred" : "kept",
      resolutionNotes: input.notes ?? null,
      resolvedBy: input.adminId,
      resolvedAt: new Date(),
    },
  });
  if (resolved.count !== 1) return;

  logAudit({
    userId: input.adminId,
    action: `ownership.conflict_${input.action}`,
    targetType: "CreatorProfile",
    targetId: conflict.creatorProfileId,
    metadata: {
      conflictId: conflict.id,
      challengerUserId: conflict.challengerUserId,
      previousOwnerId: currentOwnerId,
    },
  });

  const challengerNotice =
    input.action === "transfer"
      ? ("conflict_transferred_to_you" as const)
      : ("conflict_kept_challenger" as const);
  void notifyUser(conflict.challengerUserId, {
    kind: challengerNotice,
    profileName,
  });
  if (currentOwnerId && currentOwnerId !== conflict.challengerUserId) {
    void notifyUser(currentOwnerId, {
      kind:
        input.action === "transfer"
          ? "conflict_transferred_away"
          : "conflict_kept_owner",
      profileName,
    });
  }
}
