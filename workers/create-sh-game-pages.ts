/**
 * Game pages for Stream Hatchet's biggest games that have none.
 *
 * WHY. Games enter our catalog only from Twitch's top-100 list
 * (import-games.ts), so a game big on Stream Hatchet but never in Twitch's
 * top 100 at import time has no page: on 2026-12-03, 45 of SH's top 300
 * games by hours watched over 30 days (Old School RuneScape #48,
 * BATTLEGROUNDS MOBILE INDIA #53, Lineage, Arena of Valor, eFootball...).
 *
 * WHAT. Takes SH's top --top games by minutes watched over the 30 days
 * ending on the data day (ShGameDaily), keeps those no catalog game resolves
 * to, and creates a Game for each under SH's own name, so the game page
 * finds SH's data by that name. The window, the ranking and the "known
 * game" rule are the ones check-site-parity.ts uses (game-discovery.ts), so
 * the two always name the same games.
 *
 * A page is created only when Twitch has exactly one category of exactly
 * that name, whose id and box art it gets, and nothing says the game is
 * already in the catalog under another name. Skipped and reported instead:
 * an unsafe name and a content category (NON_GAME_CATEGORIES; manual
 * review), neither ever sent to Twitch, a name Twitch has no category of
 * (manual review), a name that is an alias of two catalog games, a name
 * whose override points at a slug the catalog does not have, a name whose
 * Twitch id, slug or IGDB id another game holds (it is that game under
 * another name and needs an override, not a second page), a name two Twitch
 * categories share, and a second gap with the same slug, name, Twitch id or
 * IGDB id in one run.
 * When Twitch cannot be asked (no credentials, no token, a failed request),
 * --write creates nothing and exits 1; a dry run labels those games
 * "identity not validated".
 *
 * The report goes to stdout and to the GitHub job summary. Exits 1 when
 * there is no data day, when --write was aborted, or when a create failed.
 *
 * Usage:
 *   tsx workers/create-sh-game-pages.ts             # dry run
 *   tsx workers/create-sh-game-pages.ts --write     # create the games
 *   tsx workers/create-sh-game-pages.ts --top 500
 */
import { appendFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { classifyVertical } from "../apps/web/src/lib/constants/categories";
import { twitchRateLimitedFetch } from "../apps/web/src/server/adapters/twitch-rate";
import {
  type CreateDecision,
  type GameGap,
  type SkipReason,
  type TwitchCategory,
  type TwitchIdentity,
  type UnresolvedOverride,
  decideCreate,
  displayHours,
  findGameGaps,
  isContentCategory,
  loadDataDay,
  loadTopGames,
  nameProblem,
  safeCell,
  safeErrorMessage,
  TOP_GAMES_LIMIT,
  twitchTokenRequest,
  windowDays,
} from "../apps/web/src/server/services/streamhatchet/game-discovery";
import {
  normalizePopularGameName,
  STREAMHATCHET_GAME_NAME_OVERRIDES,
} from "../apps/web/src/server/services/streamhatchet/game-names";

const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const topIndex = args.indexOf("--top");
const topArg = topIndex >= 0 ? Number(args[topIndex + 1]) : Number.NaN;
const TOP = Number.isInteger(topArg) && topArg > 0 ? topArg : TOP_GAMES_LIMIT;
const TWITCH_TIMEOUT_MS = 15_000;
/**
 * For the Helix lookup, which goes through the shared pacer (twitch-rate.ts).
 * The pacer waits for the bucket's reset, up to 60 s per wait (its
 * MAX_WAIT_MS), before the request and after each 429, over up to 4 attempts
 * (MAX_429_RETRIES = 3). 15 s would abort in the middle of those waits; this
 * covers the pacer's worst case.
 */
const TWITCH_LOOKUP_TIMEOUT_MS = 5 * 60_000;
/** Rows of the report table; the rest are counted. */
const REPORT_ROWS = 100;
/**
 * --force-create "Name,Name": create these even though another game holds
 * their Twitch id, without that id. For a catalog error, not a spelling:
 * "Helldivers 2" (helldivers-2) holds Old School RuneScape's Twitch id 459931
 * (2026-12-04; the real Helldivers 2 is helldivers-2-1).
 */
const forceIndex = args.indexOf("--force-create");
const FORCE = new Set(
  (forceIndex >= 0 ? (args[forceIndex + 1] ?? "") : "")
    .split(",")
    .map(normalizePopularGameName)
    .filter(Boolean),
);

const prisma = new PrismaClient();

function log(msg: string, data?: unknown) {
  console.log(
    `[${new Date().toISOString()}] [create-sh-game-pages] ${msg}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`,
  );
}

function generateSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-\s]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

type Token = { bearer: string } | { reason: string };
let tokenRequest: Promise<Token> | null = null;
let bearer: string | null = null;

/** Values that must never reach a log line, for safeErrorMessage. */
const secrets = () => [
  process.env.TWITCH_CLIENT_SECRET,
  process.env.DATABASE_URL,
  process.env.DIRECT_URL,
  bearer,
];

/** One token request per run, whether it worked or not. */
function twitchToken(): Promise<Token> {
  tokenRequest ??= (async (): Promise<Token> => {
    const clientId = process.env.TWITCH_CLIENT_ID;
    const clientSecret = process.env.TWITCH_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return { reason: "Twitch credentials missing" };
    }
    const { url, init } = twitchTokenRequest(clientId, clientSecret);
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(TWITCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        return { reason: `Twitch token request failed (HTTP ${res.status})` };
      }
      const body = (await res.json()) as { access_token?: unknown } | null;
      if (typeof body?.access_token !== "string" || !body.access_token) {
        return { reason: "Twitch token answer had no token" };
      }
      bearer = body.access_token;
      return { bearer: body.access_token };
    } catch {
      return { reason: "Twitch token request failed (no answer)" };
    }
  })();
  return tokenRequest;
}

/** Twitch's categories for a name, or why Twitch could not be asked. */
async function twitchIdentity(name: string): Promise<TwitchIdentity> {
  const token = await twitchToken();
  if ("reason" in token) {
    return { status: "not_validated", reason: token.reason };
  }
  const url = new URL("https://api.twitch.tv/helix/games");
  url.searchParams.set("name", name);
  try {
    const res = await twitchRateLimitedFetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${token.bearer}`,
        "Client-Id": process.env.TWITCH_CLIENT_ID!,
      },
      signal: AbortSignal.timeout(TWITCH_LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        status: "not_validated",
        reason: `Twitch lookup failed (HTTP ${res.status})`,
      };
    }
    const body = (await res.json()) as { data?: unknown } | null;
    const data = Array.isArray(body?.data) ? body.data : null;
    if (
      !data ||
      !data.every(
        (entry) =>
          typeof entry?.id === "string" &&
          entry.id !== "" &&
          typeof entry?.name === "string",
      )
    ) {
      return {
        status: "not_validated",
        reason: "Twitch lookup answer not understood",
      };
    }
    return {
      status: "validated",
      entries: data.map(
        (entry): TwitchCategory => ({
          id: entry.id,
          name: entry.name,
          box_art_url:
            typeof entry.box_art_url === "string" ? entry.box_art_url : "",
          igdb_id: typeof entry.igdb_id === "string" ? entry.igdb_id : "",
        }),
      ),
    };
  } catch {
    return {
      status: "not_validated",
      reason: "Twitch lookup failed (no answer)",
    };
  }
}

const SKIP_LABEL: Record<SkipReason, string> = {
  invalid_name: "skipped: unsafe name",
  content_category:
    "skipped: content category, manual review, no Twitch lookup",
  alias_conflict: "skipped: name is an alias of two games, manual review",
  no_match: "skipped: no Twitch category of exactly that name",
  broken_override: "skipped: override points at a slug not in the catalog",
  holder: "skipped: Twitch id held by another game",
  ambiguous: "skipped: several Twitch categories of that name",
  slug: "skipped: slug held by another game",
  duplicate: "skipped: same slug or name as an earlier gap",
  igdb: "skipped: IGDB id held by another game",
  identity_not_validated: "identity not validated",
};

const SKIP_LOG: Record<SkipReason, string> = {
  invalid_name: "Unsafe name — not created, Twitch not asked",
  content_category:
    "Content category — needs manual review, not created, Twitch not asked",
  alias_conflict:
    "Name is an alias of two games — needs manual review, not created",
  no_match:
    "No Twitch category of exactly that name — needs manual review, not created",
  broken_override:
    "Override points at a slug not in the catalog — fix the override, not created",
  holder:
    "Same Twitch category as an existing game — needs an override, not a page",
  ambiguous: "Several Twitch categories of that name — not created",
  slug: "Slug held by an existing game — needs an override, not a page",
  duplicate: "Same slug or name as an earlier gap in this run — not created",
  igdb: "IGDB id held by an existing game — needs an override, not a page",
  identity_not_validated: "Identity not validated — not created",
};

const CREATED = "created";
const WOULD_CREATE = "would create";
const FAILED = "failed";
const ABORTED = "not created: run aborted";

type Result = { gap: GameGap; outcome: string; detail: string };

/** The report, safe to render: every name goes through safeCell. */
function renderReport(input: {
  title: string;
  intro: string;
  counts: Map<string, number>;
  results: Result[];
  unresolvedOverrides: UnresolvedOverride[];
}): string {
  const lines = [
    `## ${input.title}`,
    "",
    input.intro,
    "",
    "| Result | Games |",
    "| --- | ---: |",
    ...[...input.counts].map(([label, n]) => `| ${label} | ${n} |`),
  ];
  if (input.results.length > 0) {
    lines.push(
      "",
      "| Rank | Game | Hours | Result | Detail |",
      "| ---: | --- | ---: | --- | --- |",
      ...input.results
        .slice(0, REPORT_ROWS)
        .map(
          (r) =>
            `| ${r.gap.rank} | ${safeCell(r.gap.gameName)} | ${displayHours(r.gap.minutes).toLocaleString("en-US")} | ${r.outcome} | ${safeCell(r.detail)} |`,
        ),
    );
    if (input.results.length > REPORT_ROWS) {
      lines.push("", `And ${input.results.length - REPORT_ROWS} more.`);
    }
  }
  if (input.unresolvedOverrides.length > 0) {
    lines.push(
      "",
      "### Overrides whose slug is not in the catalog",
      "",
      "Their names stay gaps until the slug in `STREAMHATCHET_GAME_NAME_OVERRIDES` is one the catalog has.",
      "",
      ...input.unresolvedOverrides.map(
        (o) => `- ${safeCell(o.name)} -> ${safeCell(o.slug)}`,
      ),
    );
  }
  return lines.join("\n");
}

function publish(report: string) {
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  }
}

async function main() {
  const dataDay = await loadDataDay(prisma);
  if (!dataDay) {
    log(
      "No data day: the game file and the Twitch daily channel file share no recent day — nothing written",
    );
    publish(
      "## Stream Hatchet game pages: no data day\n\nThe game file and the Twitch daily channel file share no recent day. Nothing was checked or written.",
    );
    process.exitCode = 1;
    return;
  }
  const days = windowDays(dataDay);
  const top = await loadTopGames(prisma, days, TOP);

  const [games, mappings] = await Promise.all([
    prisma.game.findMany({
      select: {
        id: true,
        name: true,
        slug: true,
        twitchGameId: true,
        igdbId: true,
      },
    }),
    prisma.platformGameMapping.findMany({
      where: { source: "streamhatchet_discovery" },
      select: { gameId: true, platformGameName: true },
    }),
  ]);
  const { gaps, unresolvedOverrides } = findGameGaps({
    top,
    games,
    mappings,
    overrides: STREAMHATCHET_GAME_NAME_OVERRIDES,
  });
  log("Stream Hatchet games without a page", {
    dataDay,
    checked: top.length,
    missing: gaps.length,
  });
  for (const override of unresolvedOverrides) {
    log("Override whose slug is not in the catalog — its name stays a gap", {
      sh: safeCell(override.name),
      slug: override.slug,
    });
  }
  const brokenOverrideSlugs = new Map(
    unresolvedOverrides.map((override) => [
      normalizePopularGameName(override.name),
      override.slug,
    ]),
  );

  // Every decision is made before the first create, so a run that could not
  // ask Twitch about one game writes nothing at all.
  const plans: { gap: GameGap; slug: string; decision: CreateDecision }[] = [];
  const batchSlugs = new Set<string>();
  const batchNames = new Set<string>();
  const batchTwitchIds = new Set<string>();
  const batchIgdbIds = new Set<number>();
  for (const gap of gaps) {
    const slug = generateSlug(gap.gameName);
    const key = normalizePopularGameName(gap.gameName);
    const decision = decideCreate({
      gameName: gap.gameName,
      slug,
      // An unsafe name and a content category (Kick's "Reaction" is not the
      // Twitch game that happens to share the name) are never sent to
      // Twitch: decideCreate skips them as invalid_name and content_category
      // before it reads the identity, and creates nothing without one.
      identity:
        nameProblem(gap.gameName) || isContentCategory(gap.gameName)
          ? null
          : await twitchIdentity(gap.gameName),
      force: FORCE.has(key),
      aliasConflict: gap.aliasConflict,
      catalog: games,
      brokenOverrideSlug: brokenOverrideSlugs.get(key) ?? null,
      batchSlugs,
      batchNames,
      batchTwitchIds,
      batchIgdbIds,
    });
    plans.push({ gap, slug, decision });
    if (slug) batchSlugs.add(slug);
    batchNames.add(key);
    if (decision.action === "create") {
      if (decision.twitch) batchTwitchIds.add(decision.twitch.id);
      if (decision.igdbId !== null) batchIgdbIds.add(decision.igdbId);
    }
  }

  const unvalidated = plans.flatMap(({ decision }) =>
    decision.action === "skip" && decision.reason === "identity_not_validated"
      ? [decision.detail]
      : [],
  );
  const aborted = WRITE && unvalidated.length > 0;
  if (aborted) {
    log("Twitch identity not validated — aborting, nothing created", {
      games: unvalidated.length,
      reason: unvalidated[0],
    });
    process.exitCode = 1;
  }

  const results: Result[] = [];
  for (const { gap, slug, decision } of plans) {
    const at = { rank: gap.rank, sh: safeCell(gap.gameName) };
    if (decision.action === "skip") {
      log(SKIP_LOG[decision.reason], {
        ...at,
        detail: decision.detail,
        ...(decision.holder ? { existing: decision.holder } : {}),
      });
      results.push({
        gap,
        outcome: SKIP_LABEL[decision.reason],
        detail: decision.detail,
      });
      continue;
    }
    const detail = `slug ${slug}; ${decision.detail}`;
    if (aborted) {
      results.push({ gap, outcome: ABORTED, detail });
      continue;
    }
    if (decision.holder) {
      log("Twitch id held by another game — creating without it", {
        ...at,
        holder: decision.holder,
      });
    }
    const row = {
      name: gap.gameName,
      slug,
      twitchGameId: decision.twitch?.id ?? null,
      igdbId: decision.igdbId,
      vertical: classifyVertical({
        name: gap.gameName,
        igdbId: decision.igdbId,
      }),
      coverImageUrl: decision.twitch?.box_art_url
        ? decision.twitch.box_art_url
            .replace("{width}", "272")
            .replace("{height}", "380")
        : null,
      searchText: gap.gameName.toLowerCase(),
    };
    log(WRITE ? "Creating" : "Would create", {
      rank: gap.rank,
      hours: displayHours(gap.minutes),
      ...row,
      name: safeCell(row.name),
      searchText: safeCell(row.searchText),
    });
    if (!WRITE) {
      results.push({ gap, outcome: WOULD_CREATE, detail });
      continue;
    }
    try {
      await prisma.game.create({ data: row });
      results.push({ gap, outcome: CREATED, detail });
    } catch (error) {
      const reason = safeErrorMessage(error, secrets());
      log("Create failed", { ...at, reason });
      results.push({ gap, outcome: FAILED, detail: reason });
    }
  }

  const counts = new Map<string, number>(
    [CREATED, WOULD_CREATE, FAILED, ...Object.values(SKIP_LABEL)].map(
      (label) => [label, 0],
    ),
  );
  for (const { outcome } of results) {
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  }
  if ((counts.get(FAILED) ?? 0) > 0) process.exitCode = 1;

  publish(
    renderReport({
      title: `Stream Hatchet game pages, data day ${dataDay} (${aborted ? "write aborted, nothing created" : WRITE ? "write" : "dry run"})`,
      intro: `Stream Hatchet's top ${TOP} games by minutes watched, ${days[days.length - 1]} to ${days[0]}: ${top.length} checked, ${gaps.length} without a page.`,
      counts,
      results,
      unresolvedOverrides,
    }),
  );
  log(
    aborted
      ? "Aborted — nothing created"
      : WRITE
        ? "Done"
        : "Dry run — pass --write to create",
    {
      ...Object.fromEntries(counts),
      unresolvedOverrides: unresolvedOverrides.length,
    },
  );
}

main()
  .catch((error) => {
    console.error(
      `[create-sh-game-pages] failed: ${safeErrorMessage(error, secrets())}`,
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect().catch(() => undefined));
