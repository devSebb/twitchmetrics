-- Profile claiming rebuilt around one ownership rule (PLAN-claiming.md).
-- Additive only: the code deployed before this migration keeps working.

-- Kick: the id Kick's login returns, next to the Stream Hatchet id the
-- catalog and the daily import key on.
ALTER TABLE "PlatformAccount" ADD COLUMN "loginUserId" TEXT;
CREATE INDEX "PlatformAccount_platform_loginUserId_idx" ON "PlatformAccount"("platform", "loginUserId");

-- Manual review: what the claimant wrote for the reviewer.
ALTER TABLE "ClaimRequest" ADD COLUMN "claimantNotes" TEXT;

-- Email + password sign-ups confirm their email.
CREATE TABLE "EmailVerificationToken" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailVerificationToken_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EmailVerificationToken_tokenHash_key" ON "EmailVerificationToken"("tokenHash");
CREATE INDEX "EmailVerificationToken_userId_idx" ON "EmailVerificationToken"("userId");
CREATE INDEX "EmailVerificationToken_expiresAt_idx" ON "EmailVerificationToken"("expiresAt");
ALTER TABLE "EmailVerificationToken" ADD CONSTRAINT "EmailVerificationToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Accounts that exist today predate email confirmation: treat them as
-- confirmed so nobody is locked out by the new gate.
UPDATE "User" SET "emailVerified" = CURRENT_TIMESTAMP WHERE "emailVerified" IS NULL;

-- A verified channel owner met a profile someone else owns; an admin decides.
CREATE TYPE "ConflictStatus" AS ENUM ('open', 'transferred', 'kept');
CREATE TABLE "OwnershipConflict" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "creatorProfileId" UUID NOT NULL,
    "challengerUserId" UUID NOT NULL,
    "ownerUserId" UUID NOT NULL,
    "platform" "Platform" NOT NULL,
    "status" "ConflictStatus" NOT NULL DEFAULT 'open',
    "resolutionNotes" TEXT,
    "resolvedBy" UUID,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnershipConflict_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OwnershipConflict_status_createdAt_idx" ON "OwnershipConflict"("status", "createdAt");
CREATE INDEX "OwnershipConflict_creatorProfileId_idx" ON "OwnershipConflict"("creatorProfileId");
CREATE INDEX "OwnershipConflict_challengerUserId_idx" ON "OwnershipConflict"("challengerUserId");
-- One open conflict per challenger and profile, enforced by the database.
CREATE UNIQUE INDEX "OwnershipConflict_open_unique" ON "OwnershipConflict"("creatorProfileId", "challengerUserId") WHERE "status" = 'open';
ALTER TABLE "OwnershipConflict" ADD CONSTRAINT "OwnershipConflict_creatorProfileId_fkey" FOREIGN KEY ("creatorProfileId") REFERENCES "CreatorProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OwnershipConflict" ADD CONSTRAINT "OwnershipConflict_challengerUserId_fkey" FOREIGN KEY ("challengerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- What each platform connect ended with, for the page the user returns to.
CREATE TABLE "PlatformConnectEvent" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "platform" "Platform" NOT NULL,
    "outcome" TEXT NOT NULL,
    "creatorProfileId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformConnectEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PlatformConnectEvent_userId_createdAt_idx" ON "PlatformConnectEvent"("userId", "createdAt");
ALTER TABLE "PlatformConnectEvent" ADD CONSTRAINT "PlatformConnectEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
