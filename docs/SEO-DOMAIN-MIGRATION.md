# Domain move: twitchmetrics.net → getnoticed.gg

How old twitchmetrics.net URLs reach the new site, where the rules live, and
how to check them. Written 2026-12-01.

Background: the SEO plan by Albert Alemany (Confluence, ENG space, page
3825270788). Google sent twitchmetrics.net 1.98M clicks in the 12 months to
November 2026. Part 1 of that plan (host, one-hop redirects, redirect fixes,
real 404s) is what this page documents.

## 1. The rules

1. The site's address comes from `NEXT_PUBLIC_SITE_URL` only. Canonical URLs,
   `og:url`, the sitemap and robots.txt all read `SITE_URL`
   (`apps/web/src/lib/constants/seo.ts`). Never write a host in code.
2. An old URL reaches its final page in **one** redirect (301).
3. A page that does not exist answers 404; a retired page type answers 410.
   Never 200, never a redirect to the home page.
4. Old query strings (`?lang=`, `?country=`, `?page=`, `?ref=`, `utm_*`) are
   dropped. Only `?game=` on `/channels/*` and `?q=` on the old search are
   used.

## 2. Where things live

| What                                                                  | File                                                                  |
| --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Old paths that need no database, old-domain list, `/channels` mapping | `apps/web/src/lib/legacy-urls.ts` (tests beside it)                   |
| Redirect, 404 and 410 answers                                         | `apps/web/src/lib/legacy-responses.ts`                                |
| First step of every request                                           | `legacyResponse()` in `apps/web/src/middleware.ts`                    |
| `/c/<id>-<login>`, `/g/<id>-<slug>`, `/channels/<list>`               | `apps/web/src/app/(legacy)/` route handlers                           |
| Database lookups, live ingestion of unknown channels                  | `apps/web/src/server/services/legacy-redirects.ts`                    |
| Launch check (fixed examples)                                         | `scripts/check-legacy-examples.ts`                                    |
| Coverage replay (7,921 real old paths)                                | `scripts/verify-legacy-redirects.ts`, `scripts/legacy-url-sample.txt` |

## 3. How a request is answered

The middleware runs this before the password gate:

| Request                                   | Answer                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| Old path with a fixed target (any host)   | 301 to the target                                                                |
| Emotes, `/e/*`, `/subscribers` (any host) | 410                                                                              |
| Old domain, `/c/`, `/g/`, `/channels/`    | Passed to the route handler, which looks the page up and answers 301, 404 or 410 |
| Old domain, anything else                 | 301 to the same path on the site                                                 |
| The site, path ending in `/`              | 308 to the path without it                                                       |
| The site, anything else                   | Normal request                                                                   |

Redirects name `SITE_URL` only when the request arrived on an old domain. On
preview, staging and local they stay on the same host, so they can be tested
before the real domain is switched.

### Why it is built this way

- Redirects in `next.config.ts` run **before** the middleware. Kept there,
  an old-domain visitor would get two hops. So `next.config.ts` lists none.
- Next's own trailing-slash redirect also runs before the middleware, so it
  is switched off (`skipTrailingSlashRedirect`) and the middleware does it.
- A page with a `loading.tsx` starts sending before it knows whether the
  page exists, and then answers 200 for a missing page. The creator and game
  pages therefore have no `loading.tsx`. Do not add one back.

## 4. Redirect map

Fixed targets (`legacy-urls.ts`):

| Old                                                                                                                                                | New                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `/games/viewership`, `/peak`, `/popularity`                                                                                                        | `/rankings/categories/most-watched`                                            |
| `/games/played`                                                                                                                                    | `/rankings/categories/most-streamed`                                           |
| `/overviews/twitch`, `/overviews/kick`                                                                                                             | `/rankings/<platform>/most-watched`                                            |
| `/kick_channels/{viewership,peak,popularity}`                                                                                                      | `/rankings/kick/{most-watched,peak-viewers,average-viewers}`                   |
| `/youtube_channels/{viewership,subscriber,peak,popularity}`                                                                                        | `/rankings/youtube/{most-watched,most-followed,peak-viewers,average-viewers}`  |
| `/search/channel?q=`, `/search/game?q=`                                                                                                            | `/search?q=`                                                                   |
| `/auth/signin`, `/auth/sign_up`, `/auth/password/*`, `/faq`                                                                                        | `/login`, `/register`, `/forgot-password`, `/about`                            |
| `/pro`                                                                                                                                             | `/`                                                                            |
| `/creator-management/`                                                                                                                             | `/solutions/talent-managers` when talent managers are on, otherwise `/contact` |
| `/request-a-demo`, `/key-campaigns/`, `/reporting-for-campaigns/`, `/influencer-marketing-feature/`, `/analytics-and-data-feeds/`, `/api/` (exact) | `/contact`                                                                     |
| `/emotes`, `/emotes/*`, `/e/*`, `/subscribers`                                                                                                     | 410                                                                            |

Looked up in the database (`app/(legacy)/`):

| Old                                                                             | New                                                                                                                                                                               |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/c/<id>-<login>` and its `/streams`, `/videos`, `/emotes`, `/subscribers` tabs | `/creator/<slug>`                                                                                                                                                                 |
| `/c/<id>-<login>/clips`                                                         | `/creator/<slug>/clips` when the creator has a clips page, otherwise `/creator/<slug>`                                                                                            |
| `/c/<id>-<login>/*_values`                                                      | 410                                                                                                                                                                               |
| `/g/<id>-<slug>` and `/clips`                                                   | `/game/<slug>`                                                                                                                                                                    |
| `/g/488552-overwatch`                                                           | `/game/overwatch-2` (retired id, see `LEGACY_GAME_ID_SLUG`)                                                                                                                       |
| `/channels/{viewership,follower,growth,peak}`                                   | `/rankings/twitch/{most-watched,most-followed,fastest-growing,peak-viewers}`                                                                                                      |
| `/channels/popularity`                                                          | `/rankings/twitch/average-viewers` (the old "Most Popular" was average viewers)                                                                                                   |
| `/channels/viewership?game=X`                                                   | `/rankings/game/<slug>` when published, otherwise `/creators?platform=twitch&sort=viewership&game=<slug>`                                                                         |
| `/channels/<other>?game=X`                                                      | `/creators?platform=twitch&game=<slug>` with the matching sort (`follower` default, `peak`, `growth` → `trending`, `popularity` → `viewership`: there is no average-viewers sort) |

## 5. Settings

| Setting                | Value                                 | Note                                                                                                               |
| ---------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `NEXT_PUBLIC_SITE_URL` | `https://getnoticed.gg` on production | Compiled into the build: changing it needs a redeploy. Empty counts as unset (default getnoticed.gg).              |
| `LEGACY_HOSTS`         | unset                                 | Defaults to `twitchmetrics.net,www.twitchmetrics.net`. Add a staging alias to test old-domain behaviour on Vercel. |
| `SITE_PASSWORD`        | unset on production at launch         | While set, Google gets 401 on everything.                                                                          |

## 6. How to check

```bash
# Unit tests for the map
cd apps/web && npx vitest run src/lib/legacy-urls.test.ts

# Real status codes need a production build; the dev server answers 200 for
# missing pages. Use a spare port.
cd apps/web && pnpm build && npx next start -p 3457

# Old URLs on the site itself (also checks 404 for missing pages)
npx tsx scripts/check-legacy-examples.ts --base http://localhost:3457

# As a visitor on the old domain: one 301 to https://getnoticed.gg, page 200
npx tsx scripts/check-legacy-examples.ts --base http://localhost:3457 --host www.twitchmetrics.net

# Preview behind the password
npx tsx scripts/check-legacy-examples.ts --base https://twitchmetrics.vercel.app --auth x:<password>

# After launch, on the real old domain
npx tsx scripts/check-legacy-examples.ts --base https://twitchmetrics.net --old-domain
```

Result on 2026-12-01, local production build against the production
database: 64/64 on the site, 60/60 as the old domain.

`verify-legacy-redirects.ts` replays thousands of real old paths. Unknown
channel ids trigger live ingestion into the database it runs against (capped
at 30 a minute), so run it on purpose, not as a routine check.

## 7. Launch checklist

Code is done. These are settings and accounts:

- [ ] `NEXT_PUBLIC_SITE_URL=https://getnoticed.gg` on Vercel production, then redeploy
- [ ] Remove `SITE_PASSWORD` on production
- [ ] Add `getnoticed.gg`, `www.getnoticed.gg`, `twitchmetrics.net`, `www.twitchmetrics.net` to the Vercel project; www → apex for the new domain
- [ ] DNS in Cloudflare: both old hosts to Vercel, no redirect rules there
- [ ] `AUTH_URL` / `NEXTAUTH_URL` to getnoticed.gg; new callback URLs in the Twitch, Google and Kick developer consoles
- [ ] Check which host the Twitch EventSub and Kick webhook callbacks are registered with
- [ ] Run `check-legacy-examples.ts` against both domains
- [ ] Search Console: verify getnoticed.gg, submit `/sitemap.xml`, "Change of address" (Albert)
- [ ] Temporary sitemap of old URLs on twitchmetrics.net (not built: needs the URL list from Search Console)

## 8. Known limits and open points

- Old `http://` links take two hops: Vercel upgrades to https first.
- Not yet checked on a Vercel deploy: the old-domain host detection and the
  trailing-slash handling.
- Creator and game pages show no skeleton while an uncached page renders
  during in-app navigation. The wait has not been measured.
- Crawl load when Google revisits about a million URLs has not been measured.
- Email senders still use `@twitchmetrics.net` (the domain verified in
  Resend). Keep the domain registered.
- Not built, waiting for a decision (part 2 of the SEO plan): past
  broadcasts page, rankings by language, emotes, more metrics in game
  rankings, page titles, the "TwitchMetrics is now Get Noticed" message,
  media-kit canonical, a game page for every game streamed in 12 months.
