/**
 * The answers given to old twitchmetrics.net URLs. Edge-safe: used by the
 * middleware and by the route handlers under app/(legacy)/.
 */
import { NextResponse } from "next/server";
import { SITE_URL } from "@/lib/constants/seo";
import { isLegacyHost, LEGACY_REDIRECT_CACHE_CONTROL } from "@/lib/legacy-urls";

/** The host the visitor asked for, as the platform's proxy reports it. */
export function requestHost(request: Request): string | null {
  return (
    request.headers.get("x-forwarded-host") ??
    request.headers.get("host") ??
    new URL(request.url).host
  );
}

/**
 * The origin a legacy redirect points at. A request on an old domain goes
 * straight to the real site, so the visitor makes one hop, not two. On any
 * other host (preview, staging, local) the redirect stays where it is, so it
 * can be tested there.
 */
export function legacyRedirectBase(request: Request): string {
  return isLegacyHost(requestHost(request))
    ? SITE_URL
    : new URL(request.url).origin;
}

/** 301 to `destination` (a path), CDN-cacheable. */
export function legacyRedirect(request: Request, destination: string) {
  return NextResponse.redirect(
    new URL(destination, legacyRedirectBase(request)),
    {
      status: 301,
      headers: { "Cache-Control": LEGACY_REDIRECT_CACHE_CONTROL },
    },
  );
}

function errorPage(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} | Noticed</title></head>
<body style="font-family:system-ui,sans-serif;background:#FFFFFF;color:#151F2C;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<main style="text-align:center;padding:2rem;max-width:28rem">
<h1 style="color:#151F2C">${title}</h1>
<p>${message}</p>
<p><a href="/creators" style="color:#C4262C">Browse top creators</a> · <a href="/search" style="color:#C4262C">Search</a></p>
</main>
</body>
</html>`;
}

function errorResponse(status: number, title: string, message: string) {
  return new NextResponse(errorPage(title, message), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": LEGACY_REDIRECT_CACHE_CONTROL,
    },
  });
}

/**
 * Honest 404 for legacy URLs we cannot map. Never blanket-redirect these to
 * the homepage: Google treats that as a soft 404 and it wastes crawl budget.
 */
export function legacyNotFound(subject: string) {
  return errorResponse(
    404,
    "Not Found",
    `We couldn't find ${subject} in our catalog. It may no longer be tracked.`,
  );
}

/** 410 for legacy page types that have no equivalent on the new platform. */
export function legacyGone(subject: string) {
  return errorResponse(
    410,
    "Page Retired",
    `${subject} is no longer part of Noticed.`,
  );
}
