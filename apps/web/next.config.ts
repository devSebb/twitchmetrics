import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";

const nextConfig: NextConfig = {
  output: "standalone",
  transpilePackages: [
    "@twitchmetrics/core",
    "@twitchmetrics/database",
    "@twitchmetrics/ui",
  ],
  // Old twitchmetrics.net URLs are answered in the middleware
  // (lib/legacy-urls.ts), not here: redirects listed here run before the
  // middleware and would add a second hop for a visitor on the old domain.
  // For the same reason the middleware strips trailing slashes itself.
  skipTrailingSlashRedirect: true,
  // The sitemap files take turns on the database during the build
  // (sitemap-chunks.ts), so the last ones wait longer than the default 60 s.
  staticPageGenerationTimeout: 180,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
          {
            key: "Content-Security-Policy-Report-Only",
            value:
              "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' https: data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://*.sentry.io; style-src 'self' 'unsafe-inline'; connect-src 'self' https: wss:; font-src 'self' data: https:;",
          },
        ],
      },
    ];
  },
  images: {
    remotePatterns: [
      // Twitch CDN
      { protocol: "https", hostname: "static-cdn.jtvnw.net" },
      { protocol: "https", hostname: "*.jtvnw.net" },
      // YouTube CDN — avatars come from both the googleusercontent and the
      // older ggpht hosts; the Stream Hatchet catalog is entirely yt3.ggpht.com.
      { protocol: "https", hostname: "yt3.googleusercontent.com" },
      { protocol: "https", hostname: "*.googleusercontent.com" },
      { protocol: "https", hostname: "*.ggpht.com" },
      { protocol: "https", hostname: "i.ytimg.com" },
      // Kick CDN
      { protocol: "https", hostname: "files.kick.com" },
      // Stream Hatchet picture host (social creators) and X
      { protocol: "https", hostname: "d1hrk5gt3yn7pi.cloudfront.net" },
      { protocol: "https", hostname: "pbs.twimg.com" },
      // Instagram CDN
      { protocol: "https", hostname: "*.cdninstagram.com" },
      { protocol: "https", hostname: "*.fbcdn.net" },
      // IGDB images
      { protocol: "https", hostname: "images.igdb.com" },
      // GitHub avatars
      { protocol: "https", hostname: "avatars.githubusercontent.com" },
      // Cloudflare R2
      { protocol: "https", hostname: "*.r2.dev" },
    ],
  },
};

const sentryOrg = process.env.SENTRY_ORG;
const sentryProject = process.env.SENTRY_PROJECT;

export default sentryOrg && sentryProject
  ? withSentryConfig(nextConfig, {
      org: sentryOrg,
      project: sentryProject,
      authToken: process.env.SENTRY_AUTH_TOKEN ?? "",
      silent: true,
      sourcemaps: { disable: true },
    })
  : nextConfig;
