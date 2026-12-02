/**
 * Launch check for the old twitchmetrics.net URLs: every example from the
 * SEO plan's redirect map, with the answer it must give. Each old URL must
 * reach its page in ONE redirect, the page must answer 200, and retired
 * pages must answer 410 (unknown ones 404), never 200.
 *
 * verify-legacy-redirects.ts measures coverage over thousands of real old
 * URLs; this one fails on any single wrong answer.
 *
 * Usage:
 *   npx tsx scripts/check-legacy-examples.ts [--base http://localhost:3000]
 *     [--host twitchmetrics.net]   ask as a visitor on the old domain
 *     [--site https://getnoticed.gg]   origin old-domain redirects must name
 *     [--auth user:pass]           site password, when the gate is on
 *
 * Without --host the old paths are checked on the site itself (redirects
 * stay on that host). With --host, every answer must point at --site.
 * After launch: --base https://twitchmetrics.net --site https://getnoticed.gg
 * (no --host needed: the request really is on the old domain; pass
 * --old-domain to say so).
 */

const args = process.argv.slice(2);
function argValue(flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

const BASE = (argValue("--base") ?? "http://localhost:3000").replace(/\/$/, "");
const HOST = argValue("--host");
const AUTH = argValue("--auth");
const OLD_DOMAIN = Boolean(HOST) || args.includes("--old-domain");
const SITE = (argValue("--site") ?? "https://getnoticed.gg").replace(/\/$/, "");

type Expectation =
  /** One 301 to this path (and query), which then answers 200. */
  | { to: string | RegExp }
  /** Answered directly with this status. */
  | { status: 404 | 410 }
  /** A page of the new site: served as is there, moved 1:1 from the old domain. */
  | { same: true };

const CREATOR = /^\/creator\/[a-z0-9-]+$/;

const CASES: [path: string, expect: Expectation][] = [
  // Channels
  ["/c/220476955-ishowspeed", { to: "/creator/ishowspeed" }],
  ["/c/26301881-sodapoppin/clips", { to: "/creator/sodapoppin/clips" }],
  ["/c/102579304-jhartellis/videos", { to: CREATOR }],
  ["/c/100007011-lstoast/streams", { to: CREATOR }],
  ["/c/220476955-ishowspeed/emotes", { to: "/creator/ishowspeed" }],
  ["/c/26301881-sodapoppin/subscribers", { to: "/creator/sodapoppin" }],
  ["/c/220476955-ishowspeed/stream_time_values", { status: 410 }],
  ["/c/220476955-ishowspeed/stream_history_values", { status: 410 }],
  ["/c/163299585-blastpremier?ref=blog.skinape.com", { to: CREATOR }],
  // Games
  ["/g/27471-minecraft", { to: "/game/minecraft" }],
  ["/g/27471-minecraft/clips", { to: "/game/minecraft" }],
  ["/g/488552-overwatch", { to: "/game/overwatch-2" }],
  // Twitch rankings
  ["/channels/viewership", { to: "/rankings/twitch/most-watched" }],
  ["/channels/peak", { to: "/rankings/twitch/peak-viewers" }],
  ["/channels/growth", { to: "/rankings/twitch/fastest-growing" }],
  ["/channels/follower", { to: "/rankings/twitch/most-followed" }],
  ["/channels/popularity", { to: "/rankings/twitch/average-viewers" }],
  [
    "/channels/viewership?game=League+of+Legends",
    { to: "/rankings/game/league-of-legends" },
  ],
  [
    "/channels/follower?game=League+of+Legends",
    { to: "/creators?platform=twitch&game=league-of-legends" },
  ],
  [
    "/channels/peak?game=League+of+Legends",
    { to: "/creators?platform=twitch&sort=peak&game=league-of-legends" },
  ],
  [
    "/channels/growth?game=League+of+Legends",
    { to: "/creators?platform=twitch&sort=trending&game=league-of-legends" },
  ],
  [
    "/channels/popularity?game=League+of+Legends",
    { to: "/creators?platform=twitch&sort=viewership&game=league-of-legends" },
  ],
  ["/channels/follower?lang=de", { to: "/rankings/twitch/most-followed" }],
  ["/channels/viewership?page=3", { to: "/rankings/twitch/most-watched" }],
  // Kick rankings
  ["/kick_channels/viewership", { to: "/rankings/kick/most-watched" }],
  [
    "/kick_channels/viewership?lang=Spanish",
    { to: "/rankings/kick/most-watched" },
  ],
  ["/kick_channels/peak", { to: "/rankings/kick/peak-viewers" }],
  ["/kick_channels/popularity", { to: "/rankings/kick/average-viewers" }],
  // YouTube rankings
  [
    "/youtube_channels/viewership?country=ES",
    { to: "/rankings/youtube/most-watched" },
  ],
  ["/youtube_channels/subscriber", { to: "/rankings/youtube/most-followed" }],
  ["/youtube_channels/peak", { to: "/rankings/youtube/peak-viewers" }],
  ["/youtube_channels/popularity", { to: "/rankings/youtube/average-viewers" }],
  // Game rankings and overviews
  ["/games/viewership", { to: "/rankings/categories/most-watched" }],
  ["/games/peak", { to: "/rankings/categories/most-watched" }],
  ["/games/popularity", { to: "/rankings/categories/most-watched" }],
  ["/games/played", { to: "/rankings/categories/most-streamed" }],
  ["/overviews/twitch", { to: "/rankings/twitch/most-watched" }],
  ["/overviews/kick", { to: "/rankings/kick/most-watched" }],
  // Emotes and other retired pages
  ["/e/25-Kappa", { status: 410 }],
  ["/emotes", { status: 410 }],
  ["/emotes/subscriber", { status: 410 }],
  ["/subscribers?game=Fortnite", { status: 410 }],
  // Other pages
  ["/", { same: true }],
  ["/terms", { same: true }],
  ["/privacy", { same: true }],
  ["/faq", { to: "/about" }],
  ["/auth/signin", { to: "/login" }],
  ["/auth/sign_up", { to: "/register" }],
  ["/auth/password/new", { to: "/forgot-password" }],
  ["/search?q=ibai", { same: true }],
  ["/search/channel?q=ibai", { to: "/search?q=ibai" }],
  ["/search/game?q=minecraft", { to: "/search?q=minecraft" }],
  ["/pro", { to: "/" }],
  ["/request-a-demo?utm_source=twitchmetrics", { to: "/contact" }],
  ["/key-campaigns/", { to: "/contact" }],
  ["/reporting-for-campaigns/", { to: "/contact" }],
  ["/influencer-marketing-feature/", { to: "/contact" }],
  ["/analytics-and-data-feeds/", { to: "/contact" }],
  ["/api/", { to: "/contact" }],
  // Talent manager pages are off on production, on for staging.
  ["/creator-management/", { to: /^\/(contact|solutions\/talent-managers)$/ }],
];

/** Pages of the new site that must not exist. Checked on the site itself. */
const MISSING: string[] = [
  "/game/zz-no-such-game-zz",
  "/creator/zz-no-such-creator-zz",
  "/creator/zz-no-such-creator-zz/clips",
  "/creator/zz-no-such-creator-zz/media-kit",
];

const headers: Record<string, string> = {
  ...(AUTH
    ? { Authorization: `Basic ${Buffer.from(AUTH).toString("base64")}` }
    : {}),
  ...(HOST ? { "x-forwarded-host": HOST } : {}),
};

async function get(url: string, asOldDomain: boolean) {
  const { "x-forwarded-host": _host, ...plain } = headers;
  return fetch(url, {
    redirect: "manual",
    headers: asOldDomain ? headers : plain,
  });
}

/** Returns null when the answer is right, otherwise what was wrong. */
async function check(
  path: string,
  expect: Expectation,
): Promise<string | null> {
  const first = await get(`${BASE}${path}`, true);

  if ("status" in expect) {
    return first.status === expect.status
      ? null
      : `expected ${expect.status}, got ${first.status}`;
  }

  if ("same" in expect && !OLD_DOMAIN) {
    return first.status === 200 ? null : `expected 200, got ${first.status}`;
  }

  if (first.status !== 301) return `expected 301, got ${first.status}`;
  const location = first.headers.get("location");
  if (!location) return "301 without a Location";
  const target = new URL(location, BASE);
  const targetPath = `${target.pathname}${target.search}`;

  const wanted = "same" in expect ? path : expect.to;
  const pathOk =
    typeof wanted === "string"
      ? targetPath === wanted
      : wanted.test(targetPath);
  if (!pathOk) return `went to ${targetPath}, expected ${String(wanted)}`;

  if (OLD_DOMAIN && target.origin !== SITE) {
    return `went to ${target.origin}, expected ${SITE}`;
  }

  // The page it lands on, asked for on the server under test.
  const landed = await get(`${BASE}${targetPath}`, false);
  if (landed.status !== 200) {
    return `${targetPath} answered ${landed.status} (second hop or missing page)`;
  }
  return null;
}

async function main() {
  console.log(
    `Checking ${CASES.length} old URLs on ${BASE}` +
      (OLD_DOMAIN ? ` as the old domain (must point at ${SITE})` : ""),
  );

  const failures: string[] = [];
  for (const [path, expect] of CASES) {
    const problem = await check(path, expect).catch(
      (err: unknown) => `request failed: ${String(err)}`,
    );
    if (problem) failures.push(`${path}\n    ${problem}`);
  }

  if (!OLD_DOMAIN) {
    for (const path of MISSING) {
      const res = await get(`${BASE}${path}`, false).catch(() => null);
      if (res?.status !== 404) {
        failures.push(
          `${path}\n    expected 404, got ${res?.status ?? "no answer"}`,
        );
      }
    }
  }

  const total = CASES.length + (OLD_DOMAIN ? 0 : MISSING.length);
  console.log(`\n${total - failures.length}/${total} correct`);
  if (failures.length) {
    console.log("\nWrong:");
    for (const failure of failures) console.log(`  ${failure}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
