/**
 * The DuckDB SQL that turns a day of Stream Hatchet's profile_game channel
 * file into ShChannelGameDaily (cg.json) and ShChannelDaily (cd.json) rows.
 * Used by workers/streamhatchet-profile-game.ts; kept free of side effects
 * so the SQL can be run on small files in tests.
 *
 * `viewership` is one [epochSeconds, viewers] sample per minute the channel
 * was live on the game that day (442 samples = 442 game_airtime_minutes on
 * Rocket League Esports' YouTube row of 2026-12-13, and the same on 3 more
 * rows of that file, a 3-video day among them, with no repeated minute).
 */

export type ShPlatform = "twitch" | "kick" | "yt";

/**
 * The CSV's viewership as the channel's day has always read it (a cast to
 * BIGINT[][]: text that is no list stops the whole day, loudly), and
 * `viewership_ok`: whether the text is a JSON list of [integer, integer]
 * pairs, or nothing. That is checked on the JSON's own types, as the cast
 * rounds or hides what is wrong ('[[1.5,2]]' becomes [[2,2]], '[["1",2]]'
 * a number, '[[1,2,3]]' passes), and only decides the minute ranges.
 */
function csvWithViewership(csv: string): string {
  return `(
    SELECT * EXCLUDE (viewership, viewership_json),
           CAST(viewership AS BIGINT[][]) AS viewership_list
    FROM (
      SELECT *, COALESCE(viewership IS NULL OR (
          json_type(viewership_json) = 'ARRAY'
          AND COALESCE(list_bool_and(list_transform(TRY_CAST(viewership_json AS JSON[]),
            lambda p: COALESCE(json_type(p) = 'ARRAY' AND json_array_length(p) = 2
              AND json_type(p, '$[0]') IN ('BIGINT', 'UBIGINT')
              AND json_type(p, '$[1]') IN ('BIGINT', 'UBIGINT'), false))), true)
        ), false) AS viewership_ok
      FROM (SELECT *, TRY_CAST(viewership AS JSON) AS viewership_json FROM ${csv})
    )
  )`;
}

/**
 * The channel file as one relation with the same columns on every platform.
 * Twitch is Parquet and typed; the CSVs carry their arrays as JSON text.
 * `viewership_ok` is false when the CSV's text was not a list of pairs.
 */
export function channelSource(platform: ShPlatform, glob: string): string {
  if (platform === "twitch") {
    return `SELECT CAST(user_id AS VARCHAR) AS user_id, game, CAST(game_id AS VARCHAR) AS game_id,
        display_name, username, CAST(NULL AS VARCHAR) AS logo,
        CAST(end_followers AS BIGINT) AS followers,
        CAST(start_followers AS BIGINT) AS start_followers,
        game_airtime_minutes, game_minutes_watched, game_max_viewers,
        viewership, true AS viewership_ok, languages, game_genres
      FROM read_parquet('${glob}')`;
  }
  const types = `types={'user_id':'VARCHAR','game':'VARCHAR','game_id':'VARCHAR','display_name':'VARCHAR','viewership':'VARCHAR','game_genres':'VARCHAR'}`;
  const csv = csvWithViewership(`read_csv('${glob}', header=true, ${types})`);
  const genres = `COALESCE(TRY_CAST(json(game_genres) AS VARCHAR[]), CAST([] AS VARCHAR[]))`;
  if (platform === "yt") {
    return `SELECT user_id, game, game_id, display_name, CAST(NULL AS VARCHAR) AS username,
        CAST(logo AS VARCHAR) AS logo, TRY_CAST(subs AS BIGINT) AS followers,
        CAST(NULL AS BIGINT) AS start_followers,
        CAST(game_airtime_minutes AS BIGINT) AS game_airtime_minutes,
        CAST(game_minutes_watched AS BIGINT) AS game_minutes_watched,
        CAST(game_max_viewers AS BIGINT) AS game_max_viewers,
        viewership_list AS viewership, viewership_ok,
        CAST([] AS VARCHAR[]) AS languages, ${genres} AS game_genres
      FROM ${csv}`;
  }
  return `SELECT user_id, game, game_id, display_name, CAST(NULL AS VARCHAR) AS username,
      CAST(profile_pic AS VARCHAR) AS logo, CAST(NULL AS BIGINT) AS followers,
      CAST(NULL AS BIGINT) AS start_followers,
      CAST(game_airtime_minutes AS BIGINT) AS game_airtime_minutes,
      CAST(game_minutes_watched AS BIGINT) AS game_minutes_watched,
      CAST(game_max_viewers AS BIGINT) AS game_max_viewers,
      viewership_list AS viewership, viewership_ok,
      COALESCE(TRY_CAST(json(CAST(languages AS VARCHAR)) AS VARCHAR[]), CAST([] AS VARCHAR[])) AS languages,
      ${genres} AS game_genres
    FROM ${csv}`;
}

/**
 * From the temp tables `raw` (channelSource) and `acc` (user_id,
 * creator_profile_id of the channels we hold): `held` (our channels' rows,
 * with `samples_ok` and `minute_state` per row), cg.json and cd.json in dir.
 *
 * The game rows' totals and the channel's day (cd.json) read every row as
 * they always have. The checks below decide the minute ranges only: a row's
 * samples are usable (`samples_ok`) when they are a list of [epoch, viewers]
 * pairs with neither null, and are checked on whole minutes and the day's
 * bounds before any arithmetic (a timestamp of -2^63 minus the day's start
 * would overflow and stop the day).
 *
 * Each cg.json row (one channel, one game) carries `minute_state` and, when
 * that is "ok", `minute_intervals`: [startMinute, endMinute) pairs from
 * 00:00 UTC. "ok" needs every source row of the channel and game to be
 * exact on its own (whole-minute samples whose distinct minutes of the day
 * are its game_airtime_minutes; a minute sampled twice, as by simultaneous
 * videos, counts once) and the rows' minutes together to be the stored
 * airtime (the rows' sum). Otherwise the worst row's reason: "malformed",
 * "empty", then "airtime-mismatch".
 */
export function channelDaySql(
  platform: ShPlatform,
  dayStart: number,
  dir: string,
): string {
  const dayEnd = dayStart + 86400;
  return `
    CREATE TEMP TABLE held AS
      SELECT *, CASE
          WHEN NOT samples_ok THEN 'malformed'
          WHEN COALESCE(len(viewership), 0) = 0 THEN 'empty'
          -- the day starts on a whole minute, so a sample on one is too
          WHEN NOT list_bool_and(list_transform(viewership, lambda p: p[1] % 60 = 0))
            THEN 'malformed'
          WHEN len(list_distinct(list_transform(
                 list_filter(viewership, lambda p: p[1] >= ${dayStart} AND p[1] < ${dayEnd}),
                 lambda p: p[1])))
               IS DISTINCT FROM game_airtime_minutes THEN 'airtime-mismatch'
          ELSE 'ok' END AS minute_state
      FROM (
        SELECT raw.*, acc.creator_profile_id,
               viewership_ok AND COALESCE(list_bool_and(list_transform(viewership,
                 lambda p: COALESCE(len(p) = 2 AND p[1] IS NOT NULL AND p[2] IS NOT NULL, false))),
                 true) AS samples_ok
        FROM raw JOIN acc USING (user_id)
      );

    -- each channel's game, with its rows' verdict and the minutes of the day
    -- of its exact rows (sorted, distinct), made into ranges: a range starts
    -- at a minute whose previous one is missing and ends at one whose next
    -- one is
    COPY (
      SELECT * EXCLUDE (rows_state, minutes, starts, ends),
             CASE WHEN rows_state <> 'ok' THEN rows_state
                  WHEN len(minutes) IS DISTINCT FROM airtime THEN 'airtime-mismatch'
                  ELSE 'ok' END AS minute_state,
             CASE WHEN rows_state = 'ok' AND len(minutes) = airtime
                  THEN list_transform(starts, lambda s, i: [s, ends[i] + 1]) END AS minute_intervals
      FROM (
        SELECT *,
               list_filter(minutes, lambda x, i: i = 1 OR minutes[i - 1] <> x - 1) AS starts,
               list_filter(minutes, lambda x, i: i = len(minutes) OR minutes[i + 1] <> x + 1) AS ends
        FROM (
          SELECT user_id, creator_profile_id, any_value(display_name) AS display_name,
                 COALESCE(game, '') AS game, any_value(game_id) AS game_id,
                 sum(game_airtime_minutes) AS airtime, sum(game_minutes_watched) AS mw,
                 max(game_max_viewers) AS peak,
                 CASE WHEN bool_or(minute_state = 'malformed') THEN 'malformed'
                      WHEN bool_or(minute_state = 'empty') THEN 'empty'
                      WHEN bool_or(minute_state = 'airtime-mismatch') THEN 'airtime-mismatch'
                      ELSE 'ok' END AS rows_state,
                 list_sort(list_distinct(flatten(list(list_transform(
                   list_filter(viewership, lambda p: p[1] >= ${dayStart} AND p[1] < ${dayEnd}),
                   lambda p: CAST((p[1] - ${dayStart}) // 60 AS INTEGER)))
                   FILTER (WHERE minute_state = 'ok')))) AS minutes
          FROM held GROUP BY user_id, creator_profile_id, COALESCE(game, '')
        )
      )
    ) TO '${dir}/cg.json' (FORMAT json);

    -- the channel's day: its games joined minute by minute. On YouTube every
    -- game row carries the channel's whole series (all its streams added up)
    -- for the minutes that game was live, so two games live at once repeat
    -- the same value: max, not sum (2026-11-29 file: max equals the file's
    -- own user_avg_viewers x user_airtime_minutes and user_max_viewers on
    -- 15,094 of 15,094 multi-game channels; sum doubled 1,483 of them, e.g.
    -- chloe-sims peak 98,396 vs BI 49.2K).
    CREATE TEMP TABLE m AS
      SELECT user_id, p[1] AS ts, ${platform === "yt" ? "max" : "sum"}(p[2]) AS v
      FROM (SELECT user_id, unnest(viewership) AS p FROM held)
      WHERE p[1] >= ${dayStart} AND p[1] < ${dayEnd}
      GROUP BY 1, 2;
    CREATE TEMP TABLE islands AS
      SELECT user_id, list([mn, mx + 1] ORDER BY mn) AS intervals
      FROM (
        SELECT user_id, min(minute) AS mn, max(minute) AS mx
        FROM (
          SELECT user_id, CAST((ts - ${dayStart}) / 60 AS INTEGER) AS minute,
                 CAST((ts - ${dayStart}) / 60 AS INTEGER)
                   - row_number() OVER (PARTITION BY user_id ORDER BY ts) AS grp
          FROM m
        ) GROUP BY user_id, grp
      ) GROUP BY user_id;
    CREATE TEMP TABLE chan AS
      SELECT user_id, count(*) AS airtime, sum(v) AS mw, max(v) AS peak,
             arg_max(ts, v) AS peak_ts
      FROM m GROUP BY 1;
    CREATE TEMP TABLE meta AS
      SELECT user_id, any_value(creator_profile_id) AS creator_profile_id,
             any_value(display_name) AS display_name, any_value(username) AS username,
             any_value(logo) AS logo, max(followers) AS followers,
             -- Same on every game row of the channel's day (0 of 114,473
             -- multi-game channels differ, 2026-11-30), like end_followers.
             max(start_followers) AS start_followers,
             arg_max(game, game_minutes_watched) AS primary_game,
             list_distinct(list(game) FILTER (WHERE game IS NOT NULL AND game <> '')) AS games,
             list_distinct(flatten(list(languages))) AS languages
      FROM held GROUP BY 1;
    COPY (
      SELECT meta.*, chan.airtime, chan.mw, chan.peak, chan.peak_ts, islands.intervals
      FROM meta JOIN chan USING (user_id) JOIN islands USING (user_id)
    ) TO '${dir}/cd.json' (FORMAT json);`;
}
