import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { channelDaySql, channelSource } from "./profile-game-channels";

/**
 * The importer's SQL (workers/streamhatchet-profile-game.ts) run on small
 * channel files through the DuckDB CLI, as the worker runs it. Skipped where
 * the CLI is not installed.
 */
const hasDuckdb = spawnSync("duckdb", ["--version"]).status === 0;

/** 2026-12-13T00:00:00Z in epoch seconds. */
const DAY = Date.parse("2026-12-13T00:00:00Z") / 1000;

/** [epoch, viewers] for each minute of the day given, 10 viewers each. */
const samples = (...minutes: number[]) =>
  minutes.map((m) => [DAY + m * 60, 10]);
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);

type Line = Record<string, unknown>;

function run(sql: string): void {
  // stderr is kept in the error (its message), not printed.
  execFileSync("duckdb", ["-noheader", "-list", "-c", sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function readJsonLines(path: string): Line[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Line);
}

/** A CSV field: quoted, quotes doubled. Null is an empty field. */
const field = (value: string | number | null) =>
  value === null ? "" : `"${String(value).replace(/"/g, '""')}"`;

describe.skipIf(!hasDuckdb)("profile_game channel SQL (DuckDB)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "profile-game-sql-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs a YouTube day of [channel, game, airtime, viewership text]. */
  function youtubeDay(
    name: string,
    rows: [string, string, number, string | null][],
  ): { cg: Line[]; cd: Line[] } {
    const out = join(dir, name);
    mkdirSync(out);
    const csv = [
      "user_id,game,game_id,display_name,logo,subs,game_airtime_minutes,game_minutes_watched,game_max_viewers,viewership,game_genres",
      ...rows.map(([user, game, airtime, viewership]) =>
        [user, game, "1", user, "", "100", airtime, airtime * 10, 10]
          .map(field)
          .concat(field(viewership), field("[]"))
          .join(","),
      ),
    ].join("\n");
    writeFileSync(join(out, "yt.csv"), csv);
    const users = [...new Set(rows.map(([user]) => user))];
    run(
      `CREATE TEMP TABLE acc AS SELECT * FROM (VALUES ${users
        .map((u) => `('${u}', 'profile-${u}')`)
        .join(", ")}) v(user_id, creator_profile_id);
      CREATE TEMP TABLE raw AS ${channelSource("yt", join(out, "yt.csv"))};
      ${channelDaySql("yt", DAY, out)}`,
    );
    return {
      cg: readJsonLines(join(out, "cg.json")),
      cd: readJsonLines(join(out, "cd.json")),
    };
  }

  const cgRow = (cg: Line[], user: string, game: string) =>
    cg.find((r) => r.user_id === user && r.game === game);

  it("Rocket League Esports (YouTube) 2026-12-13: 442 samples are 442 minutes, 14:54 to 22:15 UTC", () => {
    // The file's row: a sample every minute from 1797173640 to 1797200100,
    // game_airtime_minutes 442 (.team/logs/T-1-run1.txt).
    const esports: number[][] = [];
    for (let t = 1797173640; t <= 1797200100; t += 60) esports.push([t, 10]);
    const { cg, cd } = youtubeDay("esports", [
      ["esports", "Rocket League", 442, JSON.stringify(esports)],
    ]);
    expect(cgRow(cg, "esports", "Rocket League")).toMatchObject({
      airtime: 442,
      minute_state: "ok",
      minute_intervals: [[894, 1336]],
    });
    expect(cd).toEqual([
      expect.objectContaining({
        user_id: "esports",
        airtime: 442,
        mw: 4420,
        intervals: [[894, 1336]],
      }),
    ]);
  });

  it("text the channel's day cannot read stops the whole day, loudly, as it always has", () => {
    const t = DAY + 600;
    for (const [name, text] of [
      ["no-pairs", `[${t}, ${t + 60}]`],
      ["object", `{"a":1}`],
      ["broken", `[[${t},5]`],
      ["too-big", `[[99999999999999999999,5]]`],
      ["not-json", "not json"],
    ]) {
      expect(
        () =>
          youtubeDay(`stops-${name}`, [
            ["ok", "Rocket League", 2, JSON.stringify(samples(0, 1))],
            ["ok", "Broken", 1, text!],
          ]),
        name,
      ).toThrow(/Conversion Error/);
      expect(existsSync(join(dir, `stops-${name}`, "cg.json")), name).toBe(
        false,
      );
    }
  });

  it("text the channel's day reads but that is not [epoch, viewers] pairs on whole minutes: no minute ranges, nothing rounded or coerced, the rest of the day as before", () => {
    const t = DAY + 600;
    const cases: [string, string][] = [
      ["a short pair", `[[${t},5],[${t + 60}]]`],
      ["a long pair", `[[${t},5,1]]`],
      ["a fraction", `[[${t}.5,5]]`],
      ["a number as text", `[["${t}",5]]`],
      ["null viewers", `[[${t},null]]`],
      ["a null pair", `[[${t},5],null]`],
      ["not on a minute", `[[${t + 1},5]]`],
    ];
    const { cg } = youtubeDay("malformed", [
      ["valid", "Rocket League", 2, JSON.stringify(samples(0, 1))],
      ...cases.map(([game, text]): [string, string, number, string] => [
        "m",
        game,
        1,
        text,
      ]),
    ]);
    expect(cg).toHaveLength(cases.length + 1);
    for (const [game] of cases) {
      expect(cgRow(cg, "m", game), game).toMatchObject({
        minute_state: "malformed",
        minute_intervals: null,
      });
    }
    expect(cgRow(cg, "valid", "Rocket League")).toMatchObject({
      minute_state: "ok",
      minute_intervals: [[0, 2]],
    });
  });

  it("a timestamp of -2^63 (the signed limit) does not stop the day: its row gets no minute ranges, its sibling does, and the channel's day is as before", () => {
    const { cg, cd } = youtubeDay("signed-limit", [
      ["s", "Valid", 5, JSON.stringify(samples(...range(0, 5)))],
      ["s", "Signed limit", 1, `[[-9223372036854775808,5],[${DAY + 600},7]]`],
    ]);
    expect(cgRow(cg, "s", "Valid")).toMatchObject({
      minute_state: "ok",
      minute_intervals: [[0, 5]],
    });
    expect(cgRow(cg, "s", "Signed limit")).toMatchObject({
      airtime: 1,
      minute_state: "malformed",
      minute_intervals: null,
    });
    // As before this change: the sample inside the day counts (minute 10,
    // 7 viewers), the one outside it does not.
    expect(cd).toEqual([
      expect.objectContaining({
        airtime: 6,
        mw: 57,
        peak: 10,
        intervals: [
          [0, 5],
          [10, 11],
        ],
      }),
    ]);
  });

  it("no samples is empty", () => {
    const { cg } = youtubeDay("empty", [
      ["e", "Null", 3, null],
      ["e", "Empty list", 3, "[]"],
    ]);
    expect(cg.map((r) => r.minute_state)).toEqual(["empty", "empty"]);
  });

  it("each source row must match its own airtime: errors that cancel out in the sum are caught", () => {
    const { cg } = youtubeDay("compensating", [
      // 5 samples for 3 minutes, and a row of 2 minutes with none: 5 = 5.
      ["c", "Rocket League", 3, JSON.stringify(samples(...range(0, 5)))],
      ["c", "Rocket League", 2, null],
      // 4 samples for 3 minutes and 1 for 2: 5 = 5.
      ["c", "Rocket League 2", 3, JSON.stringify(samples(...range(0, 4)))],
      ["c", "Rocket League 2", 2, JSON.stringify(samples(10))],
    ]);
    expect(cgRow(cg, "c", "Rocket League")).toMatchObject({
      airtime: 5,
      minute_state: "empty",
      minute_intervals: null,
    });
    expect(cgRow(cg, "c", "Rocket League 2")).toMatchObject({
      airtime: 5,
      minute_state: "airtime-mismatch",
      minute_intervals: null,
    });
  });

  it("a minute sampled twice (simultaneous videos) counts once; rows of one game join, with their gaps", () => {
    const twice = range(0, 10).flatMap((m) => samples(m, m));
    const { cg } = youtubeDay("duplicates", [
      ["d", "Rocket League", 10, JSON.stringify(twice)],
      ["d", "Rocket League", 10, JSON.stringify(samples(...range(100, 110)))],
      ["d", "Rocket League", 5, JSON.stringify(samples(...range(200, 205)))],
    ]);
    expect(cgRow(cg, "d", "Rocket League")).toMatchObject({
      airtime: 25,
      minute_state: "ok",
      minute_intervals: [
        [0, 10],
        [100, 110],
        [200, 205],
      ],
    });
  });

  it("rows of one game that share minutes are not the stored airtime: airtime-mismatch", () => {
    const { cg } = youtubeDay("overlap", [
      ["o", "Rocket League", 10, JSON.stringify(samples(...range(0, 10)))],
      ["o", "Rocket League", 10, JSON.stringify(samples(...range(5, 15)))],
    ]);
    expect(cgRow(cg, "o", "Rocket League")).toMatchObject({
      airtime: 20,
      minute_state: "airtime-mismatch",
      minute_intervals: null,
    });
  });

  it("a sample outside the day is not one of its minutes, as for the channel's day", () => {
    const { cg } = youtubeDay("edge", [
      [
        "x",
        "Rocket League",
        3,
        JSON.stringify([[DAY - 60, 10], ...samples(0, 1, 1439)]),
      ],
    ]);
    expect(cgRow(cg, "x", "Rocket League")).toMatchObject({
      minute_state: "ok",
      minute_intervals: [
        [0, 2],
        [1439, 1440],
      ],
    });
  });

  it("Twitch (Parquet): a pair missing its viewers gets no minute ranges; the channel's day is as before", () => {
    const out = join(dir, "twitch");
    mkdirSync(out);
    const list = (pairs: (number | null)[][]) =>
      `[${pairs.map((p) => `[${p.join(", ")}]`).join(", ")}]::BIGINT[][]`;
    const row = (game: string, airtime: number, viewership: string) =>
      `('tw', '${game}', '1', 'tw', 'tw', 100, 90, ${airtime}, ${airtime * 10}, 10, ${viewership}, ['en'], ['Sports'])`;
    run(
      `COPY (SELECT * FROM (VALUES
          ${row("Good", 3, list(samples(0, 1, 2)))},
          ${row("Broken", 2, list([[DAY + 60, 50], [DAY + 120]]))}
        ) v(user_id, game, game_id, display_name, username, end_followers,
            start_followers, game_airtime_minutes, game_minutes_watched,
            game_max_viewers, viewership, languages, game_genres))
        TO '${out}/twitch.parquet' (FORMAT parquet);
      CREATE TEMP TABLE acc AS SELECT 'tw' AS user_id, 'profile-tw' AS creator_profile_id;
      CREATE TEMP TABLE raw AS ${channelSource("twitch", `${out}/twitch.parquet`)};
      ${channelDaySql("twitch", DAY, out)}`,
    );
    const cg = readJsonLines(join(out, "cg.json"));
    expect(cgRow(cg, "tw", "Good")).toMatchObject({
      minute_state: "ok",
      minute_intervals: [[0, 3]],
    });
    expect(cgRow(cg, "tw", "Broken")).toMatchObject({
      minute_state: "malformed",
      minute_intervals: null,
    });
    // As before this change: Twitch adds a channel's games minute by
    // minute, so minute 1 carries 10 + 50 viewers; the pair without viewers
    // adds none to minute 2.
    expect(readJsonLines(join(out, "cd.json"))).toEqual([
      expect.objectContaining({
        airtime: 3,
        mw: 80,
        peak: 60,
        intervals: [[0, 3]],
      }),
    ]);
  });
});
