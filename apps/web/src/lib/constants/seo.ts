/**
 * Base site URL — used for sitemap, canonical URLs, OG meta and the
 * redirects from the old domain. An empty setting counts as unset, and a
 * trailing slash is dropped, so `${SITE_URL}/path` is always a valid URL.
 */
export const SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL || "https://getnoticed.gg"
).replace(/\/+$/, "");

export const SITE_NAME = "Noticed";

export const TWITTER_HANDLE = "@twitchmetrics";

export const DEFAULT_OG_IMAGE = `${SITE_URL}/opengraph-image`;

export const DEFAULT_DESCRIPTION =
  "Free creator media kits and analytics, powered by Hatchet. Bring your audience, platforms and performance together in one public link.";
