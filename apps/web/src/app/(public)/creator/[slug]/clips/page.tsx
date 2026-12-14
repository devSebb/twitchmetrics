import type { Metadata } from "next";
import Link from "next/link";
import { notFound, permanentRedirect, redirect } from "next/navigation";
import { db } from "@/server/db";
import { getPublicCreator } from "@/lib/public-creator-view";
import { SITE_URL, SITE_NAME, TWITTER_HANDLE } from "@/lib/constants/seo";
import {
  creatorRobots,
  resolveCreatorSlug,
} from "@/server/services/creator-visibility";
import { getCreatorClipsPage } from "@/server/services/creator-clips";
import { buildClipsJsonLd, cleanClipTitle, clipsSummary } from "@/lib/clips";
import { ActionLink, Container } from "@/components/ui/Editorial";
import { CreatorClipsBrowser } from "@/components/clips/CreatorClipsBrowser";
import { serializeJsonLd } from "@/lib/json-ld";

type PageProps = {
  params: Promise<{ slug: string }>;
};

// Same caching as the profile: rendered on first request, then for an hour.
export const revalidate = 3600;
export function generateStaticParams() {
  return [];
}

const clipsPath = (slug: string) => `/creator/${slug}/clips`;

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const creator = await getPublicCreator(slug);

  if (!creator || creator.mergedInto) {
    // Renamed and merged slugs redirect; anything else is a 404.
    return {
      title: "Creator Clips",
      robots: { index: false, follow: true },
    };
  }

  const clips = await getCreatorClipsPage(db, creator.id);
  if (!clips) {
    // Not enough clips for a page: the request redirects to the profile.
    return {
      title: `${creator.displayName} Clips`,
      robots: { index: false, follow: true },
      alternates: { canonical: `${SITE_URL}/creator/${creator.slug}` },
    };
  }

  const top = clips.popular[0];
  const title = `${creator.displayName} Clips: Most Viewed and Latest Twitch Clips`;
  const description = clipsSummary({
    displayName: creator.displayName,
    popular: clips.popular,
    recentCount: clips.recent.length,
    syncedAt: clips.syncedAt,
  });
  const url = `${SITE_URL}${clipsPath(creator.slug)}`;
  const images = top
    ? [{ url: top.thumbnailUrl, alt: cleanClipTitle(top.title) }]
    : [];

  return {
    title,
    description,
    robots: creatorRobots(creator.listed),
    alternates: { canonical: url },
    openGraph: {
      title: `${title} | ${SITE_NAME}`,
      description,
      url,
      type: "website",
      images,
    },
    twitter: {
      card: "summary_large_image",
      site: TWITTER_HANDLE,
      title: `${title} | ${SITE_NAME}`,
      description,
      images: images.map((image) => image.url),
    },
  };
}

export default async function CreatorClipsPage({ params }: PageProps) {
  const { slug } = await params;
  const creator = await getPublicCreator(slug);

  if (!creator) {
    const resolved = await resolveCreatorSlug(db, slug);
    if (resolved.found && resolved.redirect) {
      permanentRedirect(clipsPath(resolved.canonicalSlug));
    }
    notFound();
  }
  if (creator.mergedInto) {
    permanentRedirect(clipsPath(creator.mergedInto.slug));
  }

  const clips = await getCreatorClipsPage(db, creator.id);
  // Not enough clips for a page of their own. Temporary: the creator can
  // cross the line at the next clip sync.
  if (!clips) redirect(`/creator/${creator.slug}`);

  const profileUrl = `${SITE_URL}/creator/${creator.slug}`;
  const pageUrl = `${SITE_URL}${clipsPath(creator.slug)}`;
  const summary = clipsSummary({
    displayName: creator.displayName,
    popular: clips.popular,
    recentCount: clips.recent.length,
    syncedAt: clips.syncedAt,
  });

  const jsonLd = buildClipsJsonLd({
    displayName: creator.displayName,
    pageUrl,
    profileUrl,
    siteHost: new URL(SITE_URL).hostname,
    clips: clips.popular,
    syncedAt: clips.syncedAt,
  });
  const breadcrumbJsonLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Home", item: SITE_URL },
      {
        "@type": "ListItem",
        position: 2,
        name: "Creators",
        item: `${SITE_URL}/creators`,
      },
      {
        "@type": "ListItem",
        position: 3,
        name: creator.displayName,
        item: profileUrl,
      },
      { "@type": "ListItem", position: 4, name: "Clips", item: pageUrl },
    ],
  };

  return (
    <div className="noticed noticed-analytics min-h-screen">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(breadcrumbJsonLd) }}
      />

      <Container className="py-12 sm:py-16">
        <nav aria-label="Breadcrumb" className="text-sm text-n-slate">
          <ol className="flex flex-wrap items-center gap-x-2">
            <li>
              <Link href="/creators" className="hover:text-n-ink">
                Creators
              </Link>
            </li>
            <li aria-hidden>/</li>
            <li>
              <Link
                href={`/creator/${creator.slug}`}
                className="hover:text-n-ink"
              >
                {creator.displayName}
              </Link>
            </li>
            <li aria-hidden>/</li>
            <li aria-current="page" className="text-n-ink">
              Clips
            </li>
          </ol>
        </nav>

        <header className="mt-8 flex flex-wrap items-end justify-between gap-x-10 gap-y-6 pb-10">
          <div className="min-w-0 max-w-3xl">
            <p className="n-eyebrow text-n-slate">Twitch clips</p>
            <h1 className="mt-4 break-words text-[clamp(2.25rem,5vw,4.5rem)] font-extrabold leading-[1.02] tracking-[-.05em]">
              {creator.displayName} Clips
              <span className="text-n-red">.</span>
            </h1>
            <p className="mt-6 text-base leading-relaxed text-n-slate">
              {summary}
            </p>
          </div>
          <ActionLink href={`/creator/${creator.slug}`} variant="secondary">
            {creator.displayName}&rsquo;s stats
          </ActionLink>
        </header>

        <CreatorClipsBrowser
          displayName={creator.displayName}
          popular={clips.popular}
          recent={clips.recent}
          games={clips.games}
        />
      </Container>
    </div>
  );
}
