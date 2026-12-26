/**
 * TSX_DISABLE_CACHE=1 node_modules/.bin/tsx --tsconfig apps/web/tsconfig.json scripts/qa/round2-replay.ts --dry-run
 * TSX_DISABLE_CACHE=1 node_modules/.bin/tsx --tsconfig apps/web/tsconfig.json --env-file=apps/web/.env.local scripts/qa/round2-replay.ts > .team/logs/T-9-replay.md
 * Add --json for JSON instead of Markdown.
 *
 * Round 2, not a general spreadsheet importer. Read the original locally; no
 * extracted client data on disk. One verified read-only snapshot per profile, no HTTP.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import { formatNumber } from "../../apps/web/src/lib/utils/format";
import { platformFollowerCount } from "../../apps/web/src/lib/platform-follower-count";
import { RANKING_PAGE_DEPTH } from "../../apps/web/src/lib/rankings";

const WORKBOOK = join(
  homedir(),
  "Downloads",
  "2nd Twitch Metrics - GetNoticed Data QA.xlsx",
);
const DAY = 86_400_000;
const QA = new Date("2026-12-17T00:00:00Z");
const LAST = new Date(QA.getTime() - DAY);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const range = (end: Date, days: number) =>
  `${iso(new Date(end.getTime() - (days - 1) * DAY))}–${iso(end)}`;

class ReplayError extends Error {}
type Cell = string | number;
type Sheet = { name: string; cells: Record<string, Cell>; populated: number };
type Unit = "number" | "min" | "text";
type Row = {
  id: string;
  row: number;
  creator: string;
  game: string;
  metric: string;
  window: string;
  unit: Unit;
  sh: Cell;
  round2: Cell;
  now: Cell | null;
  excluded?: "Not comparable" | "not found" | "Unavailable";
  note: string;
};
type Profile = { sheet: Sheet; slug: string; end: Date; rows: Row[] };

// Pin the layout (including sheet order, windows and the unlabeled airtime
// rows) to the audited workbook. Python's standard library handles OOXML
// shared strings and sparse cells; never execute formulas or follow links.
function readWorkbook(): Sheet[] {
  const xml = String.raw`
import hashlib, json, sys, zipfile, xml.etree.ElementTree as ET
with open(sys.argv[1], "rb") as f:
    if hashlib.sha256(f.read()).hexdigest() != "f9cd52b13bb07ed2d3a509356ccfc4ab27d153ab991f06bb881124a54c549963":
        sys.exit(2)
with zipfile.ZipFile(sys.argv[1]) as z:
    strings = ["".join(s.itertext()).strip() for s in ET.fromstring(z.read("xl/sharedStrings.xml"))]
    sheets = []
    for i, sheet in enumerate(ET.fromstring(z.read("xl/workbook.xml")).findall(".//{*}sheet"), 1):
        cells, count = {}, 0
        for _, row in ET.iterparse(z.open(f"xl/worksheets/sheet{i}.xml")):
            if not row.tag.endswith("}row"): continue
            used = False
            for c in row:
                ref, v = c.get("r"), c.findtext("{*}v")
                if not v or c.find("{*}f") is not None: continue
                used = True
                if ref[0] in "ABC":
                    cells[ref] = strings[int(v)] if c.get("t") == "s" else float(v)
            count += used
            row.clear()
        sheets.append(dict(name=sheet.get("name"), cells=cells, populated=count))
    print(json.dumps(sheets))
`;
  try {
    return JSON.parse(
      execFileSync("python3", ["-I", "-c", xml, WORKBOOK], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, NODE_ENV: "production" },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  } catch {
    throw new ReplayError(
      "Cannot parse the audited round-2 XLSX. Check Python 3, Downloads and workbook revision.",
    );
  }
}

function profile(sheet: Sheet, index: number): Profile {
  const c = sheet.cells;
  const slug = new URL(String(c.B4)).pathname.split("/").at(-1)!;
  const gameSheet = index < 2;
  const end = gameSheet ? new Date(Date.UTC(2026, 11, 14 + index)) : LAST;
  const rows: Row[] = [];
  const add = (
    row: number,
    creator: string,
    game: string,
    metric: string,
    window: string,
    unit: Unit = "number",
  ) => {
    const id = `${sheet.name}!${row}`;
    function value(col: string) {
      const cell = c[col + row];
      if (typeof cell === "string" && unit === "text") return cell;
      if (typeof cell !== "number" || unit === "text")
        throw new ReplayError(`Invalid pair: ${id}`);
      return unit === "min" ? Math.round(cell * 1440) : cell;
    }
    rows.push({
      id,
      row,
      creator,
      game,
      metric,
      window,
      unit,
      sh: value("B"),
      round2: value("C"),
      now: null,
      note: "",
    });
  };
  const label = (n: number) => String(c[`A${n}`]);
  const streamDay = (date: string | undefined, block: number) => {
    const day = date?.match(/^(\d{1,2}) Dec(?: 2026)?$/)?.[1];
    const window = `2026-12-${day?.padStart(2, "0")}`;
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(window) ||
      !Number.isFinite(Date.parse(window))
    )
      throw new ReplayError(`Invalid stream date: ${sheet.name}!A${block}`);
    return window;
  };
  const creator = String(c.B3);
  if (gameSheet) {
    const game = new URL(String(c.B5)).searchParams.get("game")!;
    const week = range(end, 7);
    for (const n of [11, 12]) add(n, "", game, label(n), week);
    for (let n = 15; n <= 20; n++)
      add(n, label(n), game, "Most Watched · hours", week);
    for (let n = 22; n <= 31; n++)
      add(n, label(n), game, "Full Ranking · hours", range(end, 30));
    for (const block of [33, 38, 43]) {
      const [name, platform, day] = label(block).split(" · ");
      const window = streamDay(day, block);
      for (let n = block + 1; n <= block + 4; n++) {
        add(
          n,
          `${name} · ${platform}`,
          game,
          `Game stream · ${label(n)}`,
          window,
          n === block + 1 ? "min" : "number",
        );
      }
    }
  } else {
    const first = index === 2;
    const stats = first ? 11 : 18;
    const followers = first ? 17 : 10;
    const games = first ? 24 : 25;
    const count = first ? 6 : 3;
    for (let n = stats; n < stats + 5; n++) {
      add(
        n,
        creator,
        "",
        `Stats · ${label(n)}`,
        range(end, 30),
        n < stats + 2 ? "min" : "number",
      );
    }
    for (let n = followers; n <= (first ? 21 : 15); n++) {
      add(
        n,
        creator,
        "",
        `Followers · ${label(n).split(" ")[0]}`,
        `${iso(QA)} → current`,
      );
    }
    for (let n = games; n < games + count; n++) {
      const game = String(c[`B${n}`]);
      add(n, creator, game, "Popular Games · name", range(end, 30), "text");
      add(
        n + count + 1,
        creator,
        game,
        "Popular Games · airtime",
        range(end, 30),
        "min",
      );
    }
    if (!first) {
      for (const block of [33, 38, 43]) {
        const [date, platform] = label(block).split(" - ");
        const window = streamDay(date, block);
        for (let n = block + 1; n <= block + 4; n++) {
          add(
            n,
            `${creator} · ${platform}`,
            String(c[`B${block + 1}`]),
            `Creator stream · ${label(n)}`,
            window,
            n === block + 1 ? "text" : n === block + 2 ? "min" : "number",
          );
        }
      }
    }
  }
  // Headers, D:E formulas and the unpaired Game Profile 2 A60:A63 repeat
  // are not observations. Require a bijection with every B:C pair below row 8.
  const pairs = Object.keys(c).filter(
    (key) =>
      key.startsWith("B") &&
      Number(key.slice(1)) > 8 &&
      `C${key.slice(1)}` in c,
  );
  if (
    pairs.length !== rows.length ||
    new Set(rows.map((r) => r.row)).size !== rows.length
  )
    throw new ReplayError(`Unmapped or duplicate row: ${sheet.name}`);
  return { sheet, slug, end, rows: rows.sort((a, b) => a.row - b.row) };
}

// Use displayed values for both rounds. Comparing raw service numbers with
// compact workbook values would turn rounding into spurious class changes.
function display(n: number) {
  const text = formatNumber(Math.abs(n));
  const scale = text.endsWith("M") ? 1_000_000 : text.endsWith("K") ? 1000 : 1;
  const value = Math.sign(n) * Math.round(parseFloat(text) * scale);
  if (!Number.isSafeInteger(value) || !/^[\d.]+[KM]?$/.test(text))
    throw new ReplayError("Unexpected compact number");
  return value;
}

function set(row: Row, value: Cell | null | undefined, note = "") {
  if (value == null) {
    row.note = note || "Page returned no reading";
    return;
  }
  row.now =
    typeof value === "number" && row.unit === "number" ? display(value) : value;
  row.note = note;
}

function score(row: Row, value: Cell | null) {
  if (value == null) return "Unavailable";
  if (row.unit === "text") return value === row.sh ? "Match" : "Mismatch";
  const gap = Math.abs(Number(value) - Number(row.sh));
  if (!gap) return "Exact";
  const size = Math.abs(Number(value));
  if (
    row.unit !== "min" &&
    gap <= (size >= 1e6 ? 50_000 : size >= 1e3 ? 50 : 0)
  )
    return "Strict";
  return gap * 100 <= Math.abs(Number(row.sh)) ? "Material" : "Open";
}

function needsCombined(row: Row) {
  return (
    row.metric.startsWith("Stats") &&
    row.metric !== "Stats · Avg Airtime" &&
    row.metric !== "Stats · New Followers"
  );
}

function scored(row: Row) {
  // The workbook's historical comparison remains valid even when today's
  // reading is informational only, or the entity has disappeared.
  const after =
    row.excluded === "Unavailable"
      ? "Unavailable"
      : row.metric.startsWith("Followers")
        ? "Not comparable"
        : (row.excluded ?? score(row, row.now));
  const delta =
    after !== "Not comparable" &&
    typeof row.now === "number" &&
    typeof row.sh === "number"
      ? row.now - row.sh
      : null;
  const percent =
    delta != null && row.sh !== 0
      ? (100 * delta) / Math.abs(Number(row.sh))
      : null;
  return { ...row, delta, percent, before: score(row, row.round2), after };
}

type Result = ReturnType<typeof scored>;
function counts(rows: Result[], key: "before" | "after") {
  const count = (name: string) => rows.filter((r) => r[key] === name).length;
  const exact = count("Exact");
  const strict = exact + count("Strict");
  const material = strict + count("Material");
  const open = count("Open");
  const match = count("Match");
  const mismatch = count("Mismatch");
  return {
    total: rows.length,
    scored: material + open + match + mismatch,
    exact,
    strict,
    material,
    open,
    match,
    mismatch,
    notComparable: count("Not comparable"),
    notFound: count("not found"),
    unavailable: count("Unavailable"),
  };
}

const normalize = (name: string) =>
  name
    .replace(/ \(.*\)$/, "")
    .toLowerCase()
    .replace(/[\s_-]/g, "");
function unique<T>(row: Row, matches: T[], source: string): T | undefined {
  if (matches.length === 1) return matches[0];
  if (!matches.length) row.excluded = "not found";
  row.note = `${matches.length} matches in ${source}; need one`;
}

// Web modules cache their singleton. Resolve its delegates at call time,
// never capturing the first sheet's transaction (or the outer client).
const snapshot = new AsyncLocalStorage<Prisma.TransactionClient>();
function currentTx() {
  const tx = snapshot.getStore();
  if (!tx) throw new ReplayError("No active read-only snapshot");
  return tx;
}

// The two singleton-only reads are creator-streaming-stats.ts:84 and
// rankings.ts:70–128. Bind packages/database/index.ts:3–11 BEFORE loading
// any web modules that use it, pinning their windows to the workbook.
async function services(profiles: Profile[]) {
  const dates = new Map(profiles.map((p) => [p.slug, p.end]));
  const singleton = {
    creatorDailyRollup: {
      findFirst: () =>
        currentTx().creatorDailyRollup.findFirst({
          where: { date: LAST },
          select: { date: true },
        }),
    },
    rankingEntry: {
      findFirst: ({ where }: { where: { gameSlug: string } }) => {
        const windowEnd = dates.get(where.gameSlug);
        if (!windowEnd) throw new ReplayError("Unknown ranking window");
        return currentTx().rankingEntry.findFirst({
          where: { ...where, windowEnd },
          select: { windowEnd: true },
        });
      },
      findMany: (args: Prisma.RankingEntryFindManyArgs) =>
        currentTx().rankingEntry.findMany(args),
    },
  };
  Object.assign(globalThis, { prisma: singleton });
  const { db: bound } = await import("../../apps/web/src/server/db");
  if (!Object.is(bound, singleton))
    throw new ReplayError("Web client not bound to read-only snapshot");
  return {
    series:
      await import("../../apps/web/src/server/services/game-viewer-series"),
    loader: await import("../../apps/web/src/server/services/game-series-load"),
    channelDay:
      await import("../../apps/web/src/server/services/game-channel-day"),
    watched:
      await import("../../apps/web/src/server/services/game-most-watched"),
    recent:
      await import("../../apps/web/src/server/services/game-recent-streams"),
    rankings: await import("../../apps/web/src/server/services/rankings"),
    names:
      await import("../../apps/web/src/server/services/streamhatchet/game-names"),
    popular: await import("../../apps/web/src/server/services/popular-games"),
    visibility:
      await import("../../apps/web/src/server/services/creator-visibility"),
    router: (await import("../../apps/web/src/server/trpc/routers/snapshot"))
      .snapshotRouter,
  };
}
type Services = Awaited<ReturnType<typeof services>>;

// Game rankings except the newest/month-end are purged (build-rankings.ts:
// 933–949). Reconstruct only the displayed watch hours if the published
// window is gone. Same spellings, merges, eligibility and cutoff as that
// worker:93–96,142–145,707–750,807–846. Watch minutes add across channels;
// no need to calculate the separate per-day airtime or movement columns.
async function rankingHours(
  db: PrismaClient,
  s: Services,
  p: Profile,
  gameId: string,
) {
  const published = await s.rankings.getCreatorRanking({
    scope: "all-platforms",
    metric: "most-watched",
    gameSlug: p.slug,
  });
  if (published && iso(published.windowEnd) === iso(p.end)) {
    return {
      source: "published",
      entries: published.rows.map(({ creator, stats }) => ({
        ...creator,
        minutes: stats.minutesWatched,
      })),
    };
  }
  const sources = await s.names.loadGameNameSources(db);
  const index = s.names.indexGamesByName(sources.games, sources.aliases);
  const spellings = await db.$queryRaw<{ name: string }[]>`
    SELECT DISTINCT "gameName" AS name FROM "ShGameDaily"
    WHERE platform IN ('twitch','kick','yt') AND "gameName" <> ''
      AND date BETWEEN ${iso(new Date(p.end.getTime() - 59 * DAY))}::date AND ${iso(p.end)}::date`;
  const names = spellings
    .map((r) => r.name)
    .filter((name) => s.names.gameIdForName(index, name, "twitch") === gameId);
  const youtube = names.filter((name) => !s.names.isYouTubeVideoCategory(name));
  // As in game-channel-day.ts:291–309, give the (platform, date, gameName,
  // minutesWatched DESC) index exact keys. No per-day limit: all channels
  // count. Collapse each source profile's rows before the two profile joins.
  const reads = s.channelDay.gameReads({ all: names, youtube });
  const days = Array.from({ length: 30 }, (_, i) =>
    iso(new Date(p.end.getTime() - i * DAY)),
  );
  const entries = await db.$queryRaw<
    { displayName: string; slug: string; minutes: number }[]
  >`
    WITH totals AS (
      SELECT r."creatorProfileId", SUM(r."minutesWatched") AS watched, SUM(r."airtimeMinutes") AS air
      FROM unnest(${reads.map((r) => r.platform)}::text[], ${reads.map((r) => r.name)}::text[]) AS k(platform, name)
      CROSS JOIN unnest(${days}::text[]) AS d(day)
      JOIN "ShChannelGameDaily" r
        ON r.platform = k.platform AND r.date = d.day::date AND r."gameName" = k.name
      WHERE r."creatorProfileId" IS NOT NULL
      GROUP BY r."creatorProfileId"
    )
    SELECT cp."displayName", cp.slug, SUM(t.watched)::float8 AS minutes
    FROM totals t
    JOIN "CreatorProfile" src ON src.id = t."creatorProfileId"
    JOIN "CreatorProfile" cp ON cp.id = COALESCE(src."mergedIntoId", src.id)
    WHERE cp.listed AND cp."mergedIntoId" IS NULL AND cp.slug <> 'hotspanish-vlogs-5e00bca3'
    GROUP BY cp.id HAVING SUM(t.watched) > 0 AND SUM(t.air) > 0
    ORDER BY minutes DESC, cp.id LIMIT ${RANKING_PAGE_DEPTH}`;
  return { source: "reconstructed (published window absent)", entries };
}

class StepFailure extends Error {
  constructor(
    readonly step: string,
    cause: unknown,
  ) {
    super("Step failed", { cause });
  }
}

async function timed<T>(
  p: Profile,
  step: string,
  run: () => Promise<T>,
): Promise<T> {
  const label = `[round2-replay] ${p.sheet.name} · ${step}`;
  console.error(`${label} started`);
  const start = performance.now();
  try {
    const result = await run();
    console.error(
      `${label} completed in ${Math.round(performance.now() - start)} ms`,
    );
    return result;
  } catch (error) {
    const failure =
      error instanceof StepFailure ? error : new StepFailure(step, error);
    console.error(
      `${label} failed in ${Math.round(performance.now() - start)} ms: ${safeError(failure)}`,
    );
    throw failure;
  }
}

// game/[slug]/page.tsx:173–191, GamePlatformChart.tsx:63–67: full-window
// chart peak, not the header's 24h peak. Slots include both endpoints.
async function replayGame(db: PrismaClient, s: Services, p: Profile) {
  const game = await timed(p, "game lookup", () =>
    db.game.findUnique({
      where: { slug: p.slug },
      select: { id: true, name: true },
    }),
  );
  if (!game) {
    for (const row of p.rows) row.note = "Game slug not found";
    return;
  }
  await timed(p, "series", async () => {
    const until = new Date(p.end.getTime() + DAY - s.series.SLOT_MS);
    const series = await s.loader.loadGameSeries(db, {
      gameId: game.id,
      since: s.series.windowSince(until, 7 * DAY),
      until,
    });
    const summary =
      series.slots.length === 336 ? s.series.summarizeGameSeries(series) : null;
    for (const row of p.rows.filter((r) => r.row < 15)) {
      if (!summary) {
        row.excluded = "Not comparable";
        row.note = `Incomplete reconstructed chart: ${series.slots.length}/336 slots`;
        continue;
      }
      const value =
        row.row === 11 ? summary.peakViewers : summary.avgViewers.total;
      set(
        row,
        value || null,
        value
          ? "reconstructed (336/336 slots)"
          : "No reconstructed 7D chart figure",
      );
    }
  });
  // Both cards share one in-flight channel-day read. Finish both before
  // leaving this transaction, even if only one of the cards fails.
  const cards = await Promise.allSettled([
    timed(p, "most watched", async () => {
      const { channels } = await s.watched.getGameMostWatched(db, game, p.end);
      for (const row of p.rows.filter((r) => r.row >= 15 && r.row <= 20)) {
        const channel = unique(
          row,
          channels.filter(
            (ch) => normalize(ch.name) === normalize(row.creator),
          ),
          "weekly top six",
        );
        if (channel) set(row, channel.hoursWatched, channel.platform);
      }
    }),
    timed(p, "recent streams", async () => {
      const { streams } = await s.recent.getGameRecentStreams(db, game, p.end);
      for (const row of p.rows.filter((r) => r.row > 31)) {
        const [name, platform] = row.creator.split(" · ");
        const stream = unique(
          row,
          streams.filter(
            (r) =>
              r.day === row.window &&
              r.platform === platform!.toLowerCase() &&
              normalize(r.name) === normalize(name!),
          ),
          "daily top five",
        );
        if (stream)
          set(
            row,
            [
              stream.airtimeMinutes,
              stream.averageViewers,
              stream.peakViewers,
              stream.hoursWatched,
            ][(row.row - 34) % 5],
          );
      }
    }),
  ]);
  for (const card of cards) if (card.status === "rejected") throw card.reason;
  await timed(p, "ranking", async () => {
    const ranking = await rankingHours(db, s, p, game.id);
    for (const row of p.rows.filter((r) => r.row >= 22 && r.row <= 31)) {
      const entry = unique(
        row,
        ranking.entries.filter((e) =>
          [e.displayName, e.slug].some(
            (name) => normalize(name) === normalize(row.creator),
          ),
        ),
        ranking.source,
      );
      if (entry)
        set(
          row,
          entry.minutes == null ? null : Math.round(entry.minutes / 60),
          entry.minutes == null ? "No ranking watch time" : ranking.source,
        );
    }
  });
}

// snapshot.ts:227–247,692–725: suppress only the Twitch VOD lookup (both
// procedures support no VODs). The SH channel reads use findMany. For Stats
// alone, constrain live-metrics.ts:57 to this window: a newer file would
// silently move the period. Missing historical rows take the page fallback.
function caller(db: PrismaClient, s: Services, stats: boolean) {
  const prisma = new Proxy(db, {
    get(target, key) {
      if (key === "platformAccount")
        return {
          findFirst: async () => null,
          findMany: target.platformAccount.findMany,
        };
      if (stats && key === "streamHatchetSourceObject")
        return {
          findFirst: () =>
            target.streamHatchetSourceObject.findFirst({
              where: {
                dataset: "live_metrics",
                status: "completed",
                partitionDate: LAST,
              },
              select: { partitionDate: true },
            }),
        };
      return Reflect.get(target, key);
    },
  });
  return s.router.createCaller({
    prisma,
    user: null,
    session: null,
    headers: new Headers(),
  });
}

async function replayCreator(db: PrismaClient, s: Services, p: Profile) {
  const resolved = await timed(p, "creator lookup", () =>
    s.visibility.resolveCreatorSlug(db, p.slug),
  );
  if (!resolved.found) {
    for (const row of p.rows) {
      row.excluded = "not found";
      row.note = "Creator slug not found";
    }
    return;
  }
  const creatorProfileId = resolved.id;
  // public-creator-view.ts:115–125, PlatformBreakdownWidget.tsx:19–29.
  await timed(p, "followers", async () => {
    const profile = await db.creatorProfile.findUniqueOrThrow({
      where: { id: creatorProfileId },
      select: {
        totalFollowers: true,
        platformAccounts: {
          select: {
            platform: true,
            followerCount: true,
            otherChannelsFollowerCount: true,
          },
        },
      },
    });
    for (const row of p.rows.filter((r) => r.metric.startsWith("Followers"))) {
      const platform = row.metric.split(" · ")[1]!.toLowerCase();
      const account = profile.platformAccounts.find(
        (a) => a.platform === platform,
      );
      const value =
        platform === "total"
          ? profile.totalFollowers
          : account && platformFollowerCount(account);
      if (value == null || value <= 0) row.note = "No current follower bar";
      else set(row, Number(value), "Current count only; not archived at QA");
    }
  });

  const games = await timed(p, "popular games (getPopularGames)", () =>
    s.popular.getPopularGames(db, { creatorProfileId, now: QA, limit: 6 }),
  );
  let position = 0;
  for (const row of p.rows.filter((r) => r.metric.startsWith("Popular"))) {
    if (row.unit === "text") {
      set(row, games[position++]?.gameName);
    } else {
      const game = unique(
        row,
        games.filter(
          (g) =>
            s.popular.normalizePopularGameName(g.gameName) ===
            s.popular.normalizePopularGameName(row.game),
        ),
        "Popular Games",
      );
      if (game?.measurement === "observed")
        row.note = "Observations only; no airtime";
      else if (game)
        set(row, game.airtimeMinutes, "Union vs estimator not exposed");
    }
  }

  await timed(p, "stats", async () => {
    const stats = await caller(db, s, true).getStreamingStats({
      creatorProfileId,
      period: "30d",
    });
    const statsValues = [
      stats.airTimeSeconds == null
        ? null
        : Math.floor(stats.airTimeSeconds / 60),
      stats.avgAirTimeSeconds == null
        ? null
        : Math.floor(stats.avgAirTimeSeconds / 60),
      stats.peakViewers,
      stats.avgViewers,
      stats.followersGain,
    ];
    for (const [i, row] of p.rows
      .filter((r) => r.metric.startsWith("Stats"))
      .entries()) {
      if (
        stats.periodStart.slice(0, 10) !== row.window.slice(0, 10) ||
        stats.periodEnd.slice(0, 10) !== iso(LAST)
      ) {
        row.excluded = "Not comparable";
        row.note = "Page cannot serve the workbook period";
      } else if (needsCombined(row) && !stats.peakCombined) {
        row.excluded = "Not comparable";
        row.note =
          "No combined live_metrics for Dec 16; rollup fallback excluded";
      } else if (statsValues[i] == null) row.note = "Stats tile unavailable";
      else
        set(
          row,
          statsValues[i],
          i === 1
            ? "SH sessions"
            : i === 4
              ? "Main Twitch"
              : "Combined live_metrics",
        );
    }
  });

  const streamRows = p.rows.filter((r) =>
    r.metric.startsWith("Creator stream"),
  );
  if (!streamRows.length) return;
  await timed(p, "streams", async () => {
    const recent = caller(db, s, false);
    const readPage = (page: number) =>
      recent.getRecentStreams({ creatorProfileId, page, pageSize: 50 });
    const sessions: Awaited<ReturnType<typeof readPage>>["sessions"] = [];
    for (let page = 1; ; page++) {
      const result = await readPage(page);
      sessions.push(...result.sessions);
      if (!result.sessions.length || sessions.length >= result.total) break;
    }
    for (const row of streamRows) {
      const platform = row.creator.split(" · ")[1]!.toLowerCase();
      const offset = (row.row - 34) % 5;
      // No start time or video id in the workbook. Require a unique session
      // within score v1's 1% of C's duration, not the SH value being tested.
      const duration = Number(
        p.rows.find((r) => r.row === row.row - offset + 1)?.round2,
      );
      const matches = sessions.filter(
        (r) =>
          r.platform === platform &&
          r.startedAt.slice(0, 10) === row.window &&
          Math.abs(r.durationMinutes - duration) * 100 <= duration,
      );
      const stream = matches[0];
      if (!stream || matches.length !== 1) {
        row.excluded = "Not comparable";
        row.note = `${matches.length} sessions match UTC start day, platform and R2 duration (±1%); need one`;
      } else
        set(
          row,
          [
            stream.game,
            stream.durationMinutes,
            stream.avgViewers,
            stream.peakViewers,
          ][offset],
        );
    }
  });
}

async function replayProfiles(
  client: PrismaClient,
  s: Services,
  profiles: Profile[],
) {
  const failures = new Map<Profile, string>();
  // Sort a copy only. The report and its rows stay in workbook order.
  const isGame = (p: Profile) => p.sheet.name.startsWith("Game");
  const order = [...profiles].sort(
    (a, b) => Number(isGame(a)) - Number(isGame(b)),
  );
  for (const p of order) {
    try {
      await timed(p, "profile transaction", () =>
        client.$transaction(
          async (tx) => {
            await timed(p, "read-only setup", async () => {
              await tx.$executeRaw`SET TRANSACTION READ ONLY`;
              const [check] = await tx.$queryRaw<
                { transaction_read_only: string }[]
              >`SHOW transaction_read_only`;
              if (check?.transaction_read_only !== "on")
                throw new ReplayError("Transaction is not read-only");
              await tx.$executeRaw`SET LOCAL statement_timeout = '10min'`;
            });
            // Services declare the full client, but only ever receive this tx.
            await snapshot.run(tx, () =>
              isGame(p)
                ? replayGame(tx as PrismaClient, s, p)
                : replayCreator(tx as PrismaClient, s, p),
            );
          },
          {
            isolationLevel: "RepeatableRead",
            maxWait: 10_000,
            timeout: 30 * 60_000,
          },
        ),
      );
    } catch (error) {
      process.exitCode = 1;
      const note = safeError(error);
      failures.set(p, note);
      // Each completed row has either a reading (including zero) or an
      // explicit reason. Never replace those with a later step's failure.
      for (const row of p.rows) {
        if (row.now !== null || row.note) continue;
        row.excluded = "Unavailable";
        row.note = note;
      }
    }
  }
  return profiles.flatMap((p) =>
    failures.has(p) ? [`${p.sheet.name}: ${failures.get(p)}`] : [],
  );
}

async function replay(profiles: Profile[]) {
  if (!process.env.DATABASE_URL)
    throw new ReplayError("DATABASE_URL is not set; use --env-file");
  process.env.LOG_LEVEL = "silent";
  globalThis.fetch = async () => {
    throw new ReplayError("HTTP disabled");
  };
  const { PrismaClient } = await import("@prisma/client");
  const client = new PrismaClient({ log: [] });
  try {
    return await replayProfiles(client, await services(profiles), profiles);
  } finally {
    await client.$disconnect();
  }
}

function table(headers: string[], rows: (Cell | null)[][]) {
  const line = (cells: (Cell | null)[]) =>
    `| ${cells
      .map((v) =>
        String(v ?? "—")
          .replace(/\|/g, "\\|")
          .replace(/[\r\n]+/g, " "),
      )
      .join(" | ")} |`;
  return rows.length
    ? [line(headers), line(headers.map(() => "---")), ...rows.map(line)].join(
        "\n",
      )
    : "_None_";
}

async function main() {
  const { values } = parseArgs({
    options: { "dry-run": { type: "boolean" }, json: { type: "boolean" } },
  });
  const sheets = readWorkbook();
  const profiles = sheets.slice(1).map(profile);
  const rows = profiles.flatMap((p) => p.rows);
  const inventory = sheets.map(({ name, populated }) => {
    const pairs = profiles.find((p) => p.sheet.name === name)?.rows ?? [];
    const numeric = pairs.filter((r) => r.unit !== "text").length;
    return { name, populated, numeric, text: pairs.length - numeric };
  });
  const baseline = counts(rows.map(scored), "before");
  if (
    baseline.total !== 111 ||
    baseline.exact !== 18 ||
    baseline.strict !== 84 ||
    baseline.material !== 96 ||
    baseline.open !== 3 ||
    baseline.match !== 12
  )
    throw new ReplayError("Workbook does not reproduce the audited baseline");
  if (values["dry-run"]) {
    const currentOnly = counts(rows.map(scored), "after").notComparable;
    const combinedStats = rows.filter(needsCombined).length;
    console.log(
      JSON.stringify(
        {
          inventory,
          baseline,
          replayNotComparable: {
            currentOnly,
            combinedStatsIfPinnedSourceMissing: combinedStats,
            totalIfPinnedSourceMissing: currentOnly + combinedStats,
            note: "Offline only; chart coverage, source availability and stream identity require a replay.",
          },
        },
        null,
        2,
      ),
    );
    return;
  }
  const failures = await replay(profiles);
  const results = rows.map(scored);
  const summary = [
    "Numeric",
    "Text",
    ...new Set(rows.map((r) => r.metric)),
  ].map((metric) => {
    const subset = results.filter((r) =>
      metric === "Numeric"
        ? r.unit !== "text"
        : metric === "Text"
          ? r.unit === "text"
          : r.metric === metric,
    );
    return { metric, ...counts(subset, "after") };
  });
  const changed = results
    .filter(
      (r) =>
        r.before !== r.after &&
        r.after !== "Not comparable" &&
        r.after !== "Unavailable",
    )
    .map(({ id, before, after }) => ({ id, before, after }));
  const unavailable = results
    .filter((r) => r.after === "Unavailable" || r.after === "not found")
    .map(({ id, note }) => ({ id, note }));
  const notes = [
    "Each sheet uses its own read-only snapshot. Completed rows are retained if a later step fails.",
    ...failures,
    "UTC dates inclusive. Δ = now − SH; % relative to SH. Durations in elapsed minutes. Counts expanded from page K/M display.",
    "Score v1: Exact = equal; Strict includes exact and half a display step (±50 for K, ±50,000 for M; equal minutes only); Material includes Strict or ≤1%. Row labels show the tightest class. Text scored separately.",
    "Only scored rows enter pass/fail totals. Current follower counts are informational. Stats airtime, peak and average viewers require combined live_metrics for Dec 16; average airtime and new followers use separate sources.",
    "Charts are reconstructed only with 336/336 slots. Creator streams require a unique UTC start day/platform match within 1% of the round-2 duration (browser timezone unknown; no Twitch VODs).",
    "Rankings compare named creators’ hours, not rank. Reconstructed rows use current worker rules when published windows are gone. Game streams are channel/game days, not individual videos.",
    "Popular Games names by position, airtime by name. Channel membership comes from the newest ShLiveMetric day, not Dec 16 (creator-channel-eligibility.ts:392–395). Minute backfill may be partial: getPopularGames does not expose exact union vs estimator.",
  ];
  if (values.json) {
    console.log(
      JSON.stringify(
        {
          notes,
          inventory,
          baseline,
          summary,
          changed,
          unavailable,
          rows: results,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(
    [
      "# Round 2 replay · score v1",
      ...notes,
      "## By metric (cumulative numeric thresholds)",
      table(
        [
          "Metric",
          "Rows",
          "Scored",
          "Exact",
          "Strict",
          "Material",
          "Open",
          "Match",
          "Mismatch",
          "Not comparable",
          "not found",
          "Unavailable",
        ],
        [{ metric: "Round 2 (all pairs)", ...baseline }, ...summary].map((s) =>
          Object.values(s),
        ),
      ),
      "## Changed classes",
      table(
        ["Row", "Round 2", "Now"],
        changed.map((r) => [r.id, r.before, r.after]),
      ),
      "## Unavailable",
      table(
        ["Row", "Reason"],
        unavailable.map((r) => [r.id, r.note]),
      ),
      "## All comparisons",
      table(
        [
          "Row",
          "Creator/channel",
          "Game",
          "Metric",
          "Unit",
          "Window",
          "SH",
          "Ours R2",
          "Ours now",
          "Δ",
          "%",
          "R2 class",
          "Now class",
          "Note",
        ],
        results.map((r) => [
          r.id,
          r.creator,
          r.game,
          r.metric,
          r.unit,
          r.window,
          r.sh,
          r.round2,
          r.now,
          r.delta,
          r.percent?.toFixed(4) ?? null,
          r.before,
          r.after,
          r.note,
        ]),
      ),
    ].join("\n\n"),
  );
}

function safeError(error: unknown) {
  const step = error instanceof StepFailure ? `${error.step}: ` : "";
  if (error instanceof StepFailure) error = error.cause;
  // tRPC can wrap Prisma errors. Never include database messages, other
  // metadata, stacks, SQL, connection strings or workbook cells.
  const labels: string[] = [];
  for (let depth = 0; depth < 4 && error instanceof Error; depth++) {
    const name =
      error instanceof ReplayError
        ? "ReplayError"
        : /^[A-Za-z][A-Za-z0-9]*Error$/.test(error.name)
          ? error.name
          : "Error";
    const code =
      "code" in error
        ? error.code
        : "errorCode" in error
          ? error.errorCode
          : null;
    labels.push(
      typeof code === "string" && /^P\d{4}$/.test(code)
        ? `${name} ${code}`
        : name,
    );
    if (
      code === "P2010" &&
      "meta" in error &&
      error.meta &&
      typeof error.meta === "object" &&
      "code" in error.meta
    ) {
      const state = error.meta.code;
      if (typeof state === "string" && /^[0-9A-Z]{5}$/.test(state))
        labels.push(`SQLSTATE ${state}`);
    }
    error = error.cause;
  }
  return `${step}Replay failed (${labels.join(" → ") || "unknown error"}; details redacted)`;
}

main().catch((error: unknown) => {
  console.error(
    `[round2-replay] ${error instanceof ReplayError ? error.message : safeError(error)}`,
  );
  process.exitCode = 1;
});
