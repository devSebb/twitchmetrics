-- Stream Hatchet's 7, 30 and 90-day totals per channel, platform and creator
-- (workers/streamhatchet-live-metrics.ts). Holds the newest day only.
CREATE TABLE "ShLiveMetric" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "date" DATE NOT NULL,
    "level" TEXT NOT NULL,
    "contactId" BIGINT NOT NULL,
    "creatorProfileId" UUID NOT NULL,
    "platform" TEXT NOT NULL DEFAULT '',
    "platformUserId" TEXT NOT NULL DEFAULT '',
    "username" TEXT,
    "avgViewers7d" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "peakViewers7d" INTEGER NOT NULL DEFAULT 0,
    "hoursWatched7d" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "airtimeMinutes7d" INTEGER NOT NULL DEFAULT 0,
    "globalAirtimeMinutes7d" INTEGER NOT NULL DEFAULT 0,
    "avgViewers30d" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "peakViewers30d" INTEGER NOT NULL DEFAULT 0,
    "hoursWatched30d" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "airtimeMinutes30d" INTEGER NOT NULL DEFAULT 0,
    "globalAirtimeMinutes30d" INTEGER NOT NULL DEFAULT 0,
    "avgViewers90d" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "peakViewers90d" INTEGER NOT NULL DEFAULT 0,
    "hoursWatched90d" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "airtimeMinutes90d" INTEGER NOT NULL DEFAULT 0,
    "globalAirtimeMinutes90d" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShLiveMetric_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ShLiveMetric_date_level_platform_platformUserId_contactId_key"
    ON "ShLiveMetric"("date", "level", "platform", "platformUserId", "contactId");
CREATE INDEX "ShLiveMetric_creatorProfileId_level_idx"
    ON "ShLiveMetric"("creatorProfileId", "level");
