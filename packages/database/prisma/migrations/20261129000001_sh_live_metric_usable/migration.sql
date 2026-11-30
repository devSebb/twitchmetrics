-- Per window: whether a creator row's contact and our profile are the same
-- creator (workers/streamhatchet-live-metrics.ts, SAME_CREATOR_SHARE).
ALTER TABLE "ShLiveMetric"
    ADD COLUMN "usable7d" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "usable30d" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "usable90d" BOOLEAN NOT NULL DEFAULT false;
