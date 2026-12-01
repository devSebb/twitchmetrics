/**
 * Text and structured data for the creator clips page. Pure: no database, no
 * Twitch, so each rule is testable on its own.
 */

/** Clips listed in the page's structured data (the page itself shows more). */
export const CLIPS_JSON_LD_LIMIT = 24;

const TITLE_MAX_LENGTH = 140;

export type ClipText = {
  id: string;
  title: string;
  url: string;
  thumbnailUrl: string;
  viewCount: number;
  duration: number;
  gameName: string | null;
  createdAt: string;
};

/** A clip title as shown: one line, bounded, never blank. */
export function cleanClipTitle(title: string): string {
  const oneLine = title.replace(/\s+/g, " ").trim();
  if (oneLine === "") return "Untitled clip";
  return oneLine.length > TITLE_MAX_LENGTH
    ? `${oneLine.slice(0, TITLE_MAX_LENGTH - 1).trimEnd()}…`
    : oneLine;
}

/** Twitch's clip player for an iframe; Twitch needs every host that embeds it. */
export function clipEmbedUrl(clipId: string, parentHost: string): string {
  const params = new URLSearchParams({ clip: clipId, parent: parentHost });
  return `https://clips.twitch.tv/embed?${params.toString()}`;
}

/** Seconds as an ISO 8601 duration (schema.org `duration`). */
export function isoDuration(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return `PT${Math.max(1, Math.round(seconds))}S`;
}

const wholeNumber = new Intl.NumberFormat("en-US");
const longDate = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "long",
  day: "numeric",
  timeZone: "UTC",
});

/**
 * The page's opening sentences: the facts an answer engine would quote, in
 * full numbers and dates.
 */
export function clipsSummary(input: {
  displayName: string;
  popular: readonly ClipText[];
  recentCount: number;
  syncedAt: string;
}): string {
  const top = input.popular[0];
  const parts: string[] = [];
  if (top) {
    const game = top.gameName ? ` while playing ${top.gameName}` : "";
    parts.push(
      `${input.displayName}'s most-watched Twitch clip is "${cleanClipTitle(top.title)}", with ${wholeNumber.format(top.viewCount)} views, clipped on ${longDate.format(new Date(top.createdAt))}${game}.`,
    );
  }
  const recent =
    input.recentCount > 0
      ? ` and ${input.recentCount} from the last 30 days`
      : "";
  parts.push(
    `This page lists the ${input.popular.length} most-viewed clips of all time${recent}, updated ${longDate.format(new Date(input.syncedAt))}.`,
  );
  return parts.join(" ");
}

/** schema.org CollectionPage with the most-viewed clips as VideoObjects. */
export function buildClipsJsonLd(input: {
  displayName: string;
  pageUrl: string;
  profileUrl: string;
  /** Host that embeds the player (Twitch's `parent`). */
  siteHost: string;
  clips: readonly ClipText[];
  syncedAt: string;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: `${input.displayName} Clips`,
    url: input.pageUrl,
    dateModified: input.syncedAt,
    about: {
      "@type": "Person",
      name: input.displayName,
      url: input.profileUrl,
    },
    mainEntity: {
      "@type": "ItemList",
      numberOfItems: Math.min(input.clips.length, CLIPS_JSON_LD_LIMIT),
      itemListElement: input.clips
        .slice(0, CLIPS_JSON_LD_LIMIT)
        .map((clip, index) => {
          const title = cleanClipTitle(clip.title);
          const game = clip.gameName ? `, playing ${clip.gameName}` : "";
          return {
            "@type": "ListItem",
            position: index + 1,
            item: {
              "@type": "VideoObject",
              name: title,
              description: `"${title}": a Twitch clip of ${input.displayName}${game}.`,
              thumbnailUrl: clip.thumbnailUrl,
              uploadDate: clip.createdAt,
              duration: isoDuration(clip.duration),
              url: clip.url,
              embedUrl: clipEmbedUrl(clip.id, input.siteHost),
              interactionStatistic: {
                "@type": "InteractionCounter",
                interactionType: "https://schema.org/WatchAction",
                userInteractionCount: clip.viewCount,
              },
            },
          };
        }),
    },
  };
}
