import { db } from "@/server/db";
import {
  ingestLegacyChannelGuarded,
  resolveLegacyChannel,
} from "@/server/services/legacy-redirects";
import { hasClipsPageBySlug } from "@/server/services/creator-clips";
import { legacyNotFound, legacyRedirect } from "../../_lib";

/**
 * Legacy channel pages: /c/<twitchID>-<login> plus the old sub-tabs
 * (/streams, /videos, /clips, /emotes). /clips lands on the creator's clips
 * page when there is one; everything else consolidates into the creator
 * profile. Catalog misses for still-live channels self-heal via guarded
 * on-demand ingestion.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ legacy: string[] }> },
) {
  const { legacy } = await context.params;
  const segment = legacy[0];

  if (segment) {
    const decoded = decodeURIComponent(segment);
    const slug =
      (await resolveLegacyChannel(db, decoded)) ??
      (await ingestLegacyChannelGuarded(decoded));
    if (slug) {
      // The old ?period= and ?page= views have no equivalent and are dropped.
      const toClips =
        legacy[1] === "clips" &&
        (await hasClipsPageBySlug(db, slug).catch(() => false));
      return legacyRedirect(
        request.url,
        toClips ? `/creator/${slug}/clips` : `/creator/${slug}`,
      );
    }
  }

  return legacyNotFound("this channel");
}
