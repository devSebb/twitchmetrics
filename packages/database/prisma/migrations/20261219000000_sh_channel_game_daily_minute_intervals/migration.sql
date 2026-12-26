-- When a channel had a game on a day, to the minute: [startMinute, endMinute)
-- pairs from 00:00 UTC, built from the profile_game file's viewership samples
-- (one per live minute) by workers/streamhatchet-profile-game.ts. Popular
-- Games uses them to count a game once across a creator's channels (a
-- simulcast's minutes once) instead of estimating the overlap. Nullable, no
-- default: a metadata-only change, existing rows and deployed code are
-- unaffected. Days already held stay null until imported again (--force).
--
-- The ALTER needs a brief exclusive lock: give up after 5 s rather than
-- queue every reader of the table behind a long-running query. Set for the
-- session and reset at the end, which holds however the file is run: Prisma
-- 6 sends it as one query that Postgres runs as one implicit transaction (a
-- failure rolls the setting back with it), and a runner that sends the
-- statements one by one gets the default back after the ALTER.
SET lock_timeout = '5s';
ALTER TABLE "ShChannelGameDaily" ADD COLUMN IF NOT EXISTS "minuteIntervals" JSONB;
RESET lock_timeout;
