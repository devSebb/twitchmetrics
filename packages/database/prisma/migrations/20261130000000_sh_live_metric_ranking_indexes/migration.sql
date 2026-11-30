-- /creators orders by 30-day average viewers and peak straight from
-- ShLiveMetric (apps/web/src/server/services/creator-ranking.ts). Partial
-- indexes: Prisma's schema cannot describe them, so they live only here.
-- Never let `prisma migrate dev` drop them.
CREATE INDEX "ShLiveMetric_creator_avg30d_idx"
    ON "ShLiveMetric" ("date", "avgViewers30d" DESC)
    WHERE "level" = 'creator' AND "usable30d" AND "airtimeMinutes30d" >= 600;
CREATE INDEX "ShLiveMetric_creator_peak30d_idx"
    ON "ShLiveMetric" ("date", "peakViewers30d" DESC)
    WHERE "level" = 'creator' AND "usable30d";
CREATE INDEX "ShLiveMetric_channel_avg30d_idx"
    ON "ShLiveMetric" ("date", "platform", "avgViewers30d" DESC)
    WHERE "level" = 'channel' AND "airtimeMinutes30d" >= 600;
CREATE INDEX "ShLiveMetric_channel_peak30d_idx"
    ON "ShLiveMetric" ("date", "platform", "peakViewers30d" DESC)
    WHERE "level" = 'channel';
