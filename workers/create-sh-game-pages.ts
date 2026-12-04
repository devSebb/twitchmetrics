/**
 * Game pages for Stream Hatchet's biggest games that have none.
 *
 * WHY. Games enter our catalog only from Twitch's top-100 list
 * (import-games.ts), so a game big on Stream Hatchet but never in Twitch's
 * top 100 at import time has no page: on 2026-12-03, 45 of SH's top 300
 * games by hours watched over 30 days (Old School RuneScape #48,
 * BATTLEGROUNDS MOBILE INDIA #53, Lineage, Arena of Valor, eFootball...).
 *
 * WHAT. Takes SH's top --top games by hours watched over the last 30 days
 * (ShGameDaily), keeps those no catalog game resolves to (same rules as the
 * site: catalog name, SH discovery mapping, the hand-made overrides; YouTube
 * video categories are not games), and creates a Game for each under SH's
 * own name, so the game page finds SH's data by that name. Twitch's id and
 * box art are added when Twitch has a category of exactly that name; a name
 * whose Twitch id another game already holds is only reported (it is that
 * game under another name and needs an override, not a second page).
 *
 * Usage:
 *   tsx workers/create-sh-game-pages.ts             # dry run
 *   tsx workers/create-sh-game-pages.ts --write     # create the games
 *   tsx workers/create-sh-game-pages.ts --top 500
 */
import { PrismaClient } from "@prisma/client";
import {
  classifyVertical,
  NON_GAME_CATEGORIES,
} from "../apps/web/src/lib/constants/categories";
import {
  STREAMHATCHET_GAME_NAME_OVERRIDES,
  YOUTUBE_VIDEO_CATEGORIES,
} from "../apps/web/src/server/services/streamhatchet/game-names";

const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const topIndex = args.indexOf("--top");
const TOP = topIndex >= 0 ? Number(args[topIndex + 1]) || 300 : 300;
const DAY_MS = 24 * 60 * 60 * 1000;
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
    .map((name) =>
      name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase(),
    )
    .filter(Boolean),
);

const prisma = new PrismaClient();

function log(msg: string, data?: unknown) {
  console.log(
    `[${new Date().toISOString()}] [create-sh-game-pages] ${msg}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`,
  );
}

const normalize = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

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

async function uniqueSlug(base: string): Promise<string> {
  let slug = base || "game";
  for (
    let suffix = 2;
    await prisma.game.findUnique({ where: { slug } });
    suffix++
  ) {
    slug = `${base}-${suffix}`;
  }
  return slug;
}

let token: string | null = null;
async function twitchToken(): Promise<string | null> {
  if (token) return token;
  const clientId = process.env.TWITCH_CLIENT_ID;
  const clientSecret = process.env.TWITCH_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  const res = await fetch(
    `https://id.twitch.tv/oauth2/token?${new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "client_credentials",
    })}`,
    { method: "POST" },
  );
  if (!res.ok) return null;
  token = ((await res.json()) as { access_token: string }).access_token;
  return token;
}

type TwitchGame = {
  id: string;
  name: string;
  box_art_url: string;
  igdb_id: string;
};

async function twitchGameByName(name: string): Promise<TwitchGame | null> {
  const bearer = await twitchToken();
  if (!bearer) return null;
  const url = new URL("https://api.twitch.tv/helix/games");
  url.searchParams.set("name", name);
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Client-Id": process.env.TWITCH_CLIENT_ID!,
    },
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { data: TwitchGame[] };
  return body.data.find((g) => normalize(g.name) === normalize(name)) ?? null;
}

async function main() {
  const end = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS);
  const days: Date[] = [];
  for (let i = 0; i < 30; i++) days.push(new Date(end.getTime() - i * DAY_MS));

  const top = await prisma.$queryRaw<{ gameName: string; hours: number }[]>`
    SELECT "gameName", (sum("minutesWatched") / 60)::float8 AS hours
    FROM "ShGameDaily"
    WHERE date = ANY(${days}::date[]) AND "gameName" <> ''
    GROUP BY "gameName" ORDER BY 2 DESC LIMIT ${TOP}`;

  const [games, mappings] = await Promise.all([
    prisma.game.findMany({ select: { name: true, slug: true } }),
    prisma.platformGameMapping.findMany({
      where: { source: "streamhatchet_discovery" },
      select: { platformGameName: true },
    }),
  ]);
  const known = new Set([
    ...games.map((g) => normalize(g.name)),
    ...mappings.map((m) => normalize(m.platformGameName)),
    ...Object.keys(STREAMHATCHET_GAME_NAME_OVERRIDES).map(normalize),
  ]);
  const categories = new Set([...YOUTUBE_VIDEO_CATEGORIES].map(normalize));

  const missing = top
    .map((g, i) => ({ ...g, rank: i + 1 }))
    .filter(
      (g) =>
        !known.has(normalize(g.gameName)) &&
        !categories.has(normalize(g.gameName)),
    );
  log("Stream Hatchet games without a page", {
    checked: top.length,
    missing: missing.length,
  });

  let created = 0;
  for (const g of missing) {
    // Content categories (Kick's "Reaction") are not the Twitch game that
    // happens to share the name.
    const twitch = NON_GAME_CATEGORIES[g.gameName]
      ? null
      : await twitchGameByName(g.gameName);
    const holder = twitch
      ? await prisma.game.findUnique({
          where: { twitchGameId: twitch.id },
          select: { name: true, slug: true },
        })
      : null;
    if (holder && FORCE.has(normalize(g.gameName))) {
      log("Twitch id held by another game — creating without it", {
        rank: g.rank,
        sh: g.gameName,
        holder,
      });
    } else if (holder) {
      log(
        "Same Twitch category as an existing game — needs an override, not a page",
        {
          rank: g.rank,
          sh: g.gameName,
          existing: holder,
        },
      );
      continue;
    }
    const useTwitch = twitch && !holder ? twitch : null;
    const igdbId = useTwitch?.igdb_id
      ? Number.parseInt(useTwitch.igdb_id, 10)
      : null;
    const finalIgdbId =
      igdbId &&
      Number.isFinite(igdbId) &&
      !(await prisma.game.findFirst({
        where: { igdbId },
        select: { id: true },
      }))
        ? igdbId
        : null;
    const slug = await uniqueSlug(generateSlug(g.gameName));
    const row = {
      name: g.gameName,
      slug,
      twitchGameId: useTwitch?.id ?? null,
      igdbId: finalIgdbId,
      vertical: classifyVertical({ name: g.gameName, igdbId: finalIgdbId }),
      coverImageUrl: useTwitch?.box_art_url
        ? useTwitch.box_art_url
            .replace("{width}", "272")
            .replace("{height}", "380")
        : null,
      searchText: g.gameName.toLowerCase(),
    };
    log(WRITE ? "Creating" : "Would create", {
      rank: g.rank,
      hours: Math.round(g.hours),
      ...row,
    });
    if (WRITE) {
      await prisma.game.create({ data: row });
      created += 1;
    }
  }
  log(WRITE ? "Done" : "Dry run — pass --write to create", { created });
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
