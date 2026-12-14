import type { Metadata } from "next";
import { db } from "@/server/db";
import { serializeBigInt } from "@/app/api/_lib/serialize";
import {
  SITE_URL,
  SITE_NAME,
  DEFAULT_OG_IMAGE,
  DEFAULT_DESCRIPTION,
} from "@/lib/constants/seo";
import {
  HeroSection,
  CreatorShowcase,
  ValueProps,
  HowItWorks,
  AudienceSplit,
  TrendingSection,
  CtaSection,
} from "@/components/landing";
import { getTrendingCreators } from "@/server/services/trending";
import type { Platform } from "@twitchmetrics/database";
import { TALENT_MANAGERS_ENABLED } from "@/lib/features";
import { serializeJsonLd } from "@/lib/json-ld";

/** Hero carousel shows the fastest-growing creators; the Trending Creators
 * card lower down continues the same ranking from where the carousel stops. */
const CAROUSEL_SIZE = 10;
const TRENDING_CARD_SIZE = 9;

async function getLandingData() {
  const [topCreatorsRaw, trendingRaw, topGamesRaw] = await Promise.all([
    // Top 10 creators by followers (for showcase + top channels)
    db.creatorProfile.findMany({
      orderBy: { totalFollowers: "desc" },
      take: 10,
      include: {
        platformAccounts: true,
        growthRollups: {
          orderBy: { computedAt: "desc" },
        },
      },
    }),
    // Trending creators via scoring service (page-level ISR caches this).
    // Fetched deep enough to feed both the hero carousel (top 10) and the
    // Trending Creators card further down (the next 9), so the two modules
    // never show the same creators twice.
    getTrendingCreators(CAROUSEL_SIZE + TRENDING_CARD_SIZE),
    // Top games by current viewers
    db.game.findMany({
      orderBy: { currentViewers: "desc" },
      take: 7,
    }),
  ]);

  // Shape top creators
  const topCreators = serializeBigInt(topCreatorsRaw).map((c) => ({
    displayName: c.displayName,
    slug: c.slug,
    avatarUrl: c.avatarUrl,
    totalFollowers: String(c.totalFollowers),
    primaryPlatform: c.primaryPlatform,
    platformAccounts: c.platformAccounts.map((a) => ({
      platform: a.platform,
      platformUsername: a.platformUsername,
    })),
    growthRollup: (() => {
      const r =
        c.growthRollups.find((g) => g.platform === c.primaryPlatform) ??
        c.growthRollups[0] ??
        null;
      // Null delta/pct = no comparison snapshot — render as missing data.
      if (!r || r.delta7d === null || r.pct7d === null) return null;
      return {
        delta7d: String(r.delta7d),
        pct7d: r.pct7d,
        trendDirection: r.trendDirection,
      };
    })(),
  }));

  // Map trending service results to the shape the creator cards expect
  const trending = trendingRaw.map((t) => ({
    displayName: t.displayName,
    slug: t.slug,
    avatarUrl: t.avatarUrl,
    totalFollowers: t.totalFollowers,
    primaryPlatform: t.primaryPlatform as Platform,
    platformAccounts: t.platformAccounts.map((a) => ({
      platform: a.platform as Platform,
      platformUsername: a.platformUsername,
    })),
    growthRollup: {
      delta7d: t.delta7d,
      pct7d: t.followerPct7d,
      trendDirection: t.trendDirection,
    },
  }));

  const carouselCreators = trending.slice(0, CAROUSEL_SIZE);
  const trendingCreators = trending.slice(CAROUSEL_SIZE);

  // Shape top games
  const topGames = topGamesRaw.map((g) => ({
    name: g.name,
    slug: g.slug,
    coverImageUrl: g.coverImageUrl,
    currentViewers: g.currentViewers,
    currentChannels: g.currentChannels,
  }));

  return { topCreators, carouselCreators, trendingCreators, topGames };
}

export const revalidate = 600; // ISR: revalidate every 10 minutes

export const metadata: Metadata = {
  title: { absolute: `${SITE_NAME} | Your work. Your audience. One link.` },
  description: DEFAULT_DESCRIPTION,
  openGraph: {
    title: `${SITE_NAME} | Your work. Your audience. One link.`,
    description: DEFAULT_DESCRIPTION,
    type: "website",
    images: [
      { url: DEFAULT_OG_IMAGE, width: 1200, height: 630, alt: SITE_NAME },
    ],
  },
  alternates: { canonical: SITE_URL },
};

function JsonLd() {
  const schema = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: SITE_NAME,
    url: SITE_URL,
    description: DEFAULT_DESCRIPTION,
    potentialAction: {
      "@type": "SearchAction",
      target: {
        "@type": "EntryPoint",
        urlTemplate: `${SITE_URL}/search?q={search_term_string}`,
      },
      "query-input": "required name=search_term_string",
    },
  };

  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: serializeJsonLd(schema) }}
    />
  );
}

export default async function LandingPage() {
  const { topCreators, carouselCreators, trendingCreators, topGames } =
    await getLandingData();

  return (
    <>
      <JsonLd />
      <div className="noticed">
        <HeroSection creator={carouselCreators[0]} />
        <CreatorShowcase creators={carouselCreators.slice(1)} />
        <HowItWorks />
        <ValueProps />
        <TrendingSection
          topChannels={topCreators.slice(0, 7)}
          topGames={topGames}
          trendingCreators={trendingCreators}
        />
        {TALENT_MANAGERS_ENABLED && <AudienceSplit />}
        <CtaSection />
      </div>
    </>
  );
}
