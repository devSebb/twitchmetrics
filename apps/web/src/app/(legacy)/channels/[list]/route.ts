import { db } from "@/server/db";
import { resolveLegacyGameName } from "@/server/services/legacy-redirects";
import { legacyChannelListTarget } from "@/lib/legacy-urls";
import { hasGameRanking } from "@/server/services/rankings";
import { legacyNotFound, legacyRedirect } from "../../_lib";

/**
 * Legacy ranking pages: /channels/<list>[?game=Name]. Plain lists go to the
 * matching Twitch ranking. Game-filtered lists keep their metric: see
 * legacyChannelListTarget. The old ?lang= and ?page= filters have no
 * equivalent and are dropped.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ list: string }> },
) {
  const { list } = await context.params;
  if (!legacyChannelListTarget(list, null)) {
    return legacyNotFound("this ranking");
  }

  let game: { slug: string; hasRanking: boolean } | null = null;
  const name = new URL(request.url).searchParams.get("game");
  if (name) {
    const slug = await resolveLegacyGameName(db, name);
    if (slug) {
      game = {
        slug,
        hasRanking: await hasGameRanking(slug).catch(() => false),
      };
    }
  }

  // An unknown game name falls back to the plain list.
  return legacyRedirect(request, legacyChannelListTarget(list, game) ?? "/");
}
