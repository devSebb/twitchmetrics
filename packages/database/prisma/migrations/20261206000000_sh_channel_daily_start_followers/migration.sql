-- Twitch followers at the start of the day (start_followers in
-- channels/twitch_helix/profile_game/day), next to "followers" (end_followers).
-- Stream Hatchet BI's New Followers for a channel and day is
-- end_followers - start_followers, 0 when either is null: it matched 14 of 14
-- day values and 6 of 6 30-day totals (QA 2026-12-05). Nullable, no default:
-- a metadata-only change, existing rows and deployed code are unaffected.
-- Filled by workers/streamhatchet-profile-game.ts from now on and for the
-- days already held by workers/sh-start-followers-backfill.ts.
ALTER TABLE "ShChannelDaily" ADD COLUMN IF NOT EXISTS "startFollowers" BIGINT;
