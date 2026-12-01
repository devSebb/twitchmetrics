-- Creator clips get their own sync (workers/clip-sync.ts) instead of riding
-- on the tier snapshots. Additive only.

-- Twitch's game id (gameName is only set for games we track) and Twitch's
-- "featured by the broadcaster" flag.
ALTER TABLE "CreatorClip"
    ADD COLUMN "twitchGameId" TEXT,
    ADD COLUMN "isFeatured" BOOLEAN NOT NULL DEFAULT false;

-- One row per creator the sync has visited: its queue and what it found.
CREATE TABLE "CreatorClipSync" (
    "creatorProfileId" UUID NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL,
    "nextSyncAt" TIMESTAMP(3) NOT NULL,
    "clipCount" INTEGER NOT NULL DEFAULT 0,
    "topViewCount" INTEGER NOT NULL DEFAULT 0,
    "newestClipAt" TIMESTAMP(3),
    "hasClipsPage" BOOLEAN NOT NULL DEFAULT false,
    "lastError" TEXT,

    CONSTRAINT "CreatorClipSync_pkey" PRIMARY KEY ("creatorProfileId")
);

CREATE INDEX "CreatorClipSync_nextSyncAt_idx" ON "CreatorClipSync"("nextSyncAt");
CREATE INDEX "CreatorClipSync_hasClipsPage_idx" ON "CreatorClipSync"("hasClipsPage");

ALTER TABLE "CreatorClipSync"
    ADD CONSTRAINT "CreatorClipSync_creatorProfileId_fkey"
    FOREIGN KEY ("creatorProfileId") REFERENCES "CreatorProfile"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- Creators that already have clips start in the queue, due now, with what is
-- stored today. hasClipsPage: 12 clips and a 500-view best clip
-- (packages/core/src/clip-sync.ts).
INSERT INTO "CreatorClipSync"
    ("creatorProfileId", "syncedAt", "nextSyncAt", "clipCount", "topViewCount", "newestClipAt", "hasClipsPage")
SELECT
    "creatorProfileId",
    max("syncedAt"),
    CURRENT_TIMESTAMP,
    count(*)::int,
    max("viewCount"),
    max("createdAt"),
    count(*) >= 12 AND max("viewCount") >= 500
FROM "CreatorClip"
GROUP BY "creatorProfileId";
