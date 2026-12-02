import NextAuth from "next-auth";
import { type NextRequest, NextResponse } from "next/server";
import { authConfig } from "@/lib/auth.config";
import {
  isDatabaseLegacyPath,
  isLegacyHost,
  LEGACY_REDIRECT_CACHE_CONTROL,
  resolveStaticLegacy,
  stripTrailingSlash,
} from "@/lib/legacy-urls";
import {
  legacyGone,
  legacyRedirectBase,
  requestHost,
} from "@/lib/legacy-responses";

const { auth } = NextAuth(authConfig);

/* ------------------------------------------------------------------ */
/*  Old twitchmetrics.net URLs and the old domain                      */
/* ------------------------------------------------------------------ */

function movedPermanently(destination: URL): NextResponse {
  return NextResponse.redirect(destination, {
    status: 301,
    headers: { "Cache-Control": LEGACY_REDIRECT_CACHE_CONTROL },
  });
}

/**
 * Runs first, before the password gate, so that every old URL is answered
 * with a single redirect to its final page:
 *
 *  - an old path that needs no database (lib/legacy-urls.ts): 301 or 410;
 *  - on an old domain, /c/, /g/ and /channels/ go on to their route
 *    handlers, which look the page up and redirect to the real site;
 *  - on an old domain, anything else: the same path on the real site.
 *
 * Returns null when the request is an ordinary one for this site.
 */
function legacyResponse(request: NextRequest): NextResponse | null {
  const { pathname, search, searchParams } = request.nextUrl;
  const path = stripTrailingSlash(pathname);
  const onOldDomain = isLegacyHost(requestHost(request));
  const base = legacyRedirectBase(request);

  const match = resolveStaticLegacy(path, searchParams);
  if (match?.kind === "gone") return legacyGone(match.subject);
  if (match) return movedPermanently(new URL(match.to, base));

  if (onOldDomain) {
    if (isDatabaseLegacyPath(path)) {
      // A trailing slash is not part of the route; drop it without a hop.
      return path === pathname
        ? NextResponse.next()
        : NextResponse.rewrite(new URL(`${path}${search}`, request.url));
    }
    return movedPermanently(new URL(`${path}${search}`, base));
  }

  // "/creators/" is "/creators". Next's own redirect for this is switched
  // off (see next.config.ts) so that the cases above stay a single hop.
  if (path !== pathname) {
    return NextResponse.redirect(new URL(`${path}${search}`, request.url), 308);
  }

  return null;
}

/* ------------------------------------------------------------------ */
/*  Site-wide password gate (Basic Auth)                               */
/*  Set SITE_PASSWORD env var to enable. Unset to disable.             */
/* ------------------------------------------------------------------ */

const SITE_PASSWORD = process.env.SITE_PASSWORD;

/** Paths that must NEVER be blocked by the password gate. */
function isPasswordExempt(pathname: string): boolean {
  // OAuth callbacks & Auth.js internals — blocking these breaks login
  if (pathname.startsWith("/api/auth/")) return true;
  // Inngest endpoint
  if (pathname.startsWith("/api/inngest")) return true;
  // Vercel Cron: it sends `Authorization: Bearer $CRON_SECRET`, which the
  // route checks itself (and which would fail the Basic check here).
  if (pathname.startsWith("/api/cron/")) return true;
  // Webhooks (Twitch EventSub, Kick, etc.)
  if (pathname.startsWith("/api/webhooks/")) return true;
  return false;
}

function checkBasicAuth(request: NextRequest): NextResponse | null {
  if (!SITE_PASSWORD) return null; // gate disabled
  if (isPasswordExempt(request.nextUrl.pathname)) return null;

  const authHeader = request.headers.get("authorization");
  if (authHeader) {
    const [scheme, encoded] = authHeader.split(" ");
    if (scheme === "Basic" && encoded) {
      const decoded = atob(encoded);
      // Accept any username, only password matters
      const password = decoded.includes(":")
        ? decoded.slice(decoded.indexOf(":") + 1)
        : decoded;
      if (password === SITE_PASSWORD) return null; // authenticated
    }
  }

  return new NextResponse("Authentication required", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="TwitchMetrics", charset="UTF-8"',
    },
  });
}

/* ------------------------------------------------------------------ */
/*  Auth.js session middleware (unchanged logic, runs after gate)       */
/* ------------------------------------------------------------------ */

/** Routes that require a valid session (Auth.js). */
const SESSION_PROTECTED = [
  "/dashboard",
  "/onboarding",
  "/home",
  "/analytics",
  "/claim",
  "/connections",
  "/media-kit",
  "/brand-partnerships",
  "/roster",
  "/talent-manager",
  "/manage-creators",
  "/claims",
  "/api/claims",
  "/api/user",
];

function needsSessionAuth(pathname: string): boolean {
  return SESSION_PROTECTED.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}

const sessionAuth = auth((request) => {
  const { pathname } = request.nextUrl;

  if (!request.auth) {
    const { search } = request.nextUrl;
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const returnTo = `${pathname}${search}`;
    const loginUrl = new URL("/login", request.nextUrl.origin);
    loginUrl.searchParams.set("returnTo", returnTo);
    return NextResponse.redirect(loginUrl);
  }

  // Admin route protection at Edge level
  if (pathname.startsWith("/dashboard/admin")) {
    const role = (request.auth.user as { role?: string } | undefined)?.role;
    if (role !== "admin") {
      return NextResponse.redirect(
        new URL("/dashboard/home", request.nextUrl.origin),
      );
    }
  }

  return NextResponse.next();
});

/* ------------------------------------------------------------------ */
/*  Combined middleware                                                */
/* ------------------------------------------------------------------ */

export async function middleware(request: NextRequest) {
  // 0. Old URLs and the old domain
  const legacy = legacyResponse(request);
  if (legacy) return legacy;

  // 1. Site-wide password gate
  const blocked = checkBasicAuth(request);
  if (blocked) return blocked;

  // 2. Sitemap index: /sitemap.xml is claimed by app/sitemap.ts (Next metadata
  //    route, which only serves the /sitemap/<id>.xml chunks), so the
  //    <sitemapindex> handler lives at /sitemap-index.xml. Rewrite so the
  //    canonical URL advertised in robots.txt serves the index.
  if (request.nextUrl.pathname === "/sitemap.xml") {
    return NextResponse.rewrite(new URL("/sitemap-index.xml", request.url));
  }

  // 3. Session-protected routes only
  if (needsSessionAuth(request.nextUrl.pathname)) {
    return sessionAuth(request, {} as never);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all paths EXCEPT static files and Next.js internals.
     * This lets the password gate cover the whole site.
     */
    "/((?!_next/static|_next/image|favicon\\.ico|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webp|woff2?|ttf|css|js|map)).*)",
  ],
};
