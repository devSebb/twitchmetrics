/**
 * One-off repair of YouTube ShChannelDaily rows written before 2026-12-06.
 *
 * In Stream Hatchet's YouTube profile_game file every game row of a channel
 * carries the channel's whole per-minute series (all its streams added up)
 * for the minutes that game was live. streamhatchet-profile-game.ts added the
 * rows minute by minute, so a channel with two games live at the same time
 * got that time counted twice: chloe-sims 2026-11-29 (two concurrent
 * streams, "People" and "Sports") stored 4,714,650 minutes watched and a
 * 98,396 peak; the file's own user_* columns and BI say 2,372,049 and 49,198.
 * On 2026-11-29 1,483 of 15,094 multi-game channels were off (+30 % hours on
 * them); 7,730 stored channel-days in the week to 2026-12-05.
 *
 * The importer now takes the minute's max on YouTube. This rereads each day's
 * file and fixes minutes watched, average, peak and peak time on the rows that
 * still hold the added-up figures (guarded on the stored minutes watched and
 * airtime, so a row imported again since is left alone). Nothing else changes.
 *
 * Dry run by default. Backups of every row it changes go to --backup-dir.
 *
 * Usage:
 *   npx tsx --env-file=apps/web/.env.local workers/repair-yt-channel-daily.ts \
 *     --start-date 2026-09-06 --end-date 2026-12-05 [--write]
 *
 * Flags:
 *   --date D | --start-date A --end-date B   days to repair (newest first)
 *   --write              update the rows (otherwise dry run)
 *   --backup-dir DIR     where the old rows go (required with --write)
 *   --profile P          AWS CLI profile (default streamhatchet-readonly)
 *   --work-dir DIR       scratch directory (default /tmp/sh-yt-daily-repair)
 */

import { Prisma, PrismaClient } from "@prisma/client";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";

const prisma = new PrismaClient();
const args = process.argv.slice(2);
const BUCKET = "streamhatchet-aggregations";
const BATCH = 500;

function argValue(name: string): string | undefined {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
}

function log(message: string, data?: Record<string, unknown>) {
  console.log(
    `[${new Date().toISOString()}] [repair-yt-daily] ${message}${
      data ? ` ${JSON.stringify(data)}` : ""
    }`,
  );
}

const write = args.includes("--write");
const awsProfile = argValue("--profile") ?? "streamhatchet-readonly";
const workDir = argValue("--work-dir") ?? "/tmp/sh-yt-daily-repair";
const backupDir = argValue("--backup-dir");

function parseDay(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new Error(`expected YYYY-MM-DD, got "${value}"`);
  return new Date(`${value}T00:00:00Z`);
}

function resolveDates(): string[] {
  const single = argValue("--date");
  if (single) return [parseDay(single).toISOString().slice(0, 10)];
  const start = argValue("--start-date");
  const end = argValue("--end-date");
  if (!start || !end) throw new Error("--date or --start-date/--end-date");
  const dates: string[] = [];
  for (
    const d = parseDay(end);
    d >= parseDay(start);
    d.setUTCDate(d.getUTCDate() - 1)
  )
    dates.push(d.toISOString().slice(0, 10));
  return dates;
}

type Fixed = {
  user_id: string;
  airtime: number;
  mw: number;
  peak: number;
  peak_ts: number;
  old_mw: number;
};

/** The day's channels whose added-up series differs from the max one. */
function readDay(date: string, dir: string): Fixed[] {
  const [y, m, d] = date.split("-");
  const glob = `s3://${BUCKET}/channels/yt/profile_game/day/year=${y}/month=${m}/day=${d}/*`;
  const dayStart = Date.parse(`${date}T00:00:00Z`) / 1000;
  const out = `${dir}/fixed.json`;
  execFileSync(
    "duckdb",
    [
      "-noheader",
      "-list",
      "-c",
      `
      INSTALL httpfs; LOAD httpfs; SET s3_region='us-east-1';
      CREATE SECRET (TYPE s3, PROVIDER credential_chain${
        awsProfile ? `, PROFILE '${awsProfile}'` : ""
      });
      SET preserve_insertion_order=false;
      SET temp_directory='${dir}/duck-tmp';
      CREATE TEMP TABLE raw AS
        SELECT user_id, CAST(viewership AS BIGINT[][]) AS v
        FROM read_csv('${glob}', header=true,
          types={'user_id':'VARCHAR','game':'VARCHAR','game_id':'VARCHAR','display_name':'VARCHAR','viewership':'VARCHAR','game_genres':'VARCHAR'});
      CREATE TEMP TABLE multi AS SELECT user_id FROM raw GROUP BY 1 HAVING count(*) > 1;
      CREATE TEMP TABLE mm AS
        SELECT user_id, p[1] AS ts, sum(p[2]) AS s, max(p[2]) AS v
        FROM (SELECT user_id, unnest(v) AS p FROM raw SEMI JOIN multi USING (user_id))
        WHERE p[1] >= ${dayStart} AND p[1] < ${dayStart + 86400}
        GROUP BY 1, 2;
      COPY (
        SELECT user_id, count(*) AS airtime, sum(v) AS mw, max(v) AS peak,
               arg_max(ts, v) AS peak_ts, sum(s) AS old_mw
        FROM mm GROUP BY 1 HAVING sum(s) <> sum(v)
      ) TO '${out}' (FORMAT json);
    `,
    ],
    {
      encoding: "utf8",
      env: awsProfile
        ? { ...process.env, AWS_PROFILE: awsProfile }
        : process.env,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (!existsSync(out)) return [];
  return readFileSync(out, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const r = JSON.parse(l) as Record<string, unknown>;
      return {
        user_id: String(r.user_id),
        airtime: Number(r.airtime),
        mw: Number(r.mw),
        peak: Number(r.peak),
        peak_ts: Number(r.peak_ts),
        old_mw: Number(r.old_mw),
      };
    });
}

type Stored = {
  id: string;
  platformUserId: string;
  airtimeMinutes: number;
  minutesWatched: bigint;
  averageViewers: number | null;
  peakViewers: number | null;
  peakViewersAt: Date | null;
};

async function repairDay(date: string) {
  const dir = `${workDir}/${date}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  const fixed = readDay(date, dir);
  const day = parseDay(date);
  const byUser = new Map(fixed.map((f) => [f.user_id, f]));
  const stored: Stored[] = [];
  const ids = [...byUser.keys()];
  for (let i = 0; i < ids.length; i += 5000) {
    stored.push(
      ...(await prisma.shChannelDaily.findMany({
        where: {
          platform: "yt",
          date: day,
          platformUserId: { in: ids.slice(i, i + 5000) },
        },
        select: {
          id: true,
          platformUserId: true,
          airtimeMinutes: true,
          minutesWatched: true,
          averageViewers: true,
          peakViewers: true,
          peakViewersAt: true,
        },
      })),
    );
  }
  // Still the added-up figures from the old import: same airtime, same sum.
  const todo = stored.filter((s) => {
    const f = byUser.get(s.platformUserId)!;
    return (
      s.airtimeMinutes === f.airtime && Number(s.minutesWatched) === f.old_mw
    );
  });
  const extraHours =
    todo.reduce(
      (n, s) =>
        n +
        byUser.get(s.platformUserId)!.old_mw -
        byUser.get(s.platformUserId)!.mw,
      0,
    ) / 60;
  let updated = 0;
  if (write && todo.length > 0) {
    appendFileSync(
      `${backupDir}/ShChannelDaily-yt.jsonl`,
      todo
        .map((s) =>
          JSON.stringify({
            date,
            ...s,
            minutesWatched: s.minutesWatched.toString(),
          }),
        )
        .join("\n") + "\n",
    );
    for (let i = 0; i < todo.length; i += BATCH) {
      const rows = todo.slice(i, i + BATCH).map((s) => {
        const f = byUser.get(s.platformUserId)!;
        return Prisma.sql`(${s.id}::uuid, ${BigInt(f.mw)}::bigint, ${f.mw / f.airtime}::float8, ${f.peak}::int, ${f.peak_ts}::float8, ${BigInt(f.old_mw)}::bigint)`;
      });
      updated += await prisma.$executeRaw`
        UPDATE "ShChannelDaily" AS d SET
          "minutesWatched" = v.mw,
          "averageViewers" = v.avg,
          "peakViewers" = v.peak,
          "peakViewersAt" = to_timestamp(v.peak_ts) AT TIME ZONE 'UTC',
          "updatedAt" = now()
        FROM (VALUES ${Prisma.join(rows)}) AS v(id, mw, avg, peak, peak_ts, old_mw)
        WHERE d.id = v.id AND d."minutesWatched" = v.old_mw`;
    }
  }
  log("Day", {
    date,
    seconds: Math.round((Date.now() - started) / 1000),
    fileChannelsOff: fixed.length,
    heldRows: stored.length,
    rowsToFix: todo.length,
    extraHours: Math.round(extraHours),
    updated,
  });
  rmSync(dir, { recursive: true, force: true });
}

async function main() {
  if (write && !backupDir) throw new Error("--write needs --backup-dir");
  if (backupDir) mkdirSync(backupDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const dates = resolveDates();
  log("Starting", {
    write,
    days: dates.length,
    from: dates.at(-1),
    to: dates[0],
  });
  for (const date of dates) {
    for (let attempt = 1; ; attempt++) {
      try {
        await repairDay(date);
        break;
      } catch (err) {
        const message = (
          err instanceof Error ? err.message : String(err)
        ).slice(0, 500);
        if (attempt >= 4) {
          log("Day failed, moving on", { date, error: message });
          break;
        }
        log("Day failed, retrying", { date, attempt, error: message });
        await new Promise((r) => setTimeout(r, 15_000 * attempt));
      }
    }
  }
  await prisma.$disconnect();
}

main().catch(async (err) => {
  log("Fatal", { error: err instanceof Error ? err.message : String(err) });
  await prisma.$disconnect();
  process.exit(1);
});
