import { Prisma, prisma } from "@twitchmetrics/database";
import {
  ERROR_RETRY_MS,
  RECENT_CLIPS_WINDOW_DAYS,
  nextClipSyncAt,
  selectClipsToKeep,
  streamedRecently,
  summarizeClips,
} from "@twitchmetrics/core/clip-sync";
import {
  TWITCH_CLIPS_PER_CALL,
  fetchClips,
  type ClipData,
} from "@/server/adapters/twitch";
import { AdapterError } from "@/server/adapters/types";

export type ClipSyncTarget = {
  creatorProfileId: string;
  /** The creator's Twitch user id. */
  platformUserId: string;
  lastStreamAt: Date | null;
  /** Worth a daily look while streaming (claimed, or tier 1). */
  daily: boolean;
};

export type ClipSyncResult = {
  /** Helix calls made. */
  calls: number;
  kept: number;
  /** Rows inserted or changed; an unchanged clip is not written. */
  written: number;
  deleted: number;
  hasClipsPage: boolean;
  error: string | null;
};

const DAY_MS = 24 * 3_600_000;

/** What a sync would store, fetched from Twitch. Writes nothing. */
export async function fetchClipsToKeep(
  target: ClipSyncTarget,
  now: Date,
): Promise<{ clips: ClipData[]; calls: number }> {
  const allTime = await fetchClips(
    target.platformUserId,
    TWITCH_CLIPS_PER_CALL,
  );
  // The recent list only for a creator who is streaming: an idle channel has
  // no new clips worth a second call.
  if (!streamedRecently(target.lastStreamAt, now)) {
    return { clips: selectClipsToKeep(allTime, []), calls: 1 };
  }
  const recent = await fetchClips(
    target.platformUserId,
    TWITCH_CLIPS_PER_CALL,
    {
      startedAt: new Date(now.getTime() - RECENT_CLIPS_WINDOW_DAYS * DAY_MS),
      endedAt: now,
    },
  );
  return { clips: selectClipsToKeep(allTime, recent), calls: 2 };
}

/**
 * Fetch one creator's clips from Twitch and store them: the most viewed of
 * all time and, while the creator is streaming, of the last 30 days. Clips no
 * longer in either list are deleted; unchanged clips are not rewritten.
 *
 * A failed fetch is recorded on the creator's sync row and retried in a week.
 * A rate-limit error is thrown instead: the caller should stop its run.
 */
export async function syncCreatorClips(
  target: ClipSyncTarget,
  now: Date = new Date(),
): Promise<ClipSyncResult> {
  let fetched: Awaited<ReturnType<typeof fetchClipsToKeep>>;
  try {
    fetched = await fetchClipsToKeep(target, now);
  } catch (error) {
    if (error instanceof AdapterError && error.code === "rate_limited") {
      throw error;
    }
    const message = (
      error instanceof Error ? error.message : String(error)
    ).slice(0, 500);
    const retryAt = new Date(now.getTime() + ERROR_RETRY_MS);
    await prisma.creatorClipSync.upsert({
      where: { creatorProfileId: target.creatorProfileId },
      update: { nextSyncAt: retryAt, lastError: message },
      create: {
        creatorProfileId: target.creatorProfileId,
        syncedAt: now,
        nextSyncAt: retryAt,
        lastError: message,
      },
    });
    return {
      calls: 1,
      kept: 0,
      written: 0,
      deleted: 0,
      hasClipsPage: false,
      error: message,
    };
  }

  const { clips, calls } = fetched;
  const gameNames = await loadGameNames(clips);
  const summary = summarizeClips(clips);
  const keepIds = clips.map((clip) => clip.id);
  const syncRow = {
    syncedAt: now,
    nextSyncAt: nextClipSyncAt({
      now,
      lastStreamAt: target.lastStreamAt,
      daily: target.daily,
    }),
    ...summary,
    lastError: null,
  };

  // One batch, not an interactive transaction: an interactive one holds a
  // connection between statements and expired (5 s) when the pool was busy,
  // which failed the whole first run (2026-12-02).
  const results = await prisma.$transaction([
    prisma.$executeRaw(Prisma.sql`
      DELETE FROM "CreatorClip"
      WHERE "creatorProfileId" = ${target.creatorProfileId}::uuid
        AND NOT ("clipId" = ANY(${keepIds}::text[]))
    `),
    prisma.creatorClipSync.upsert({
      where: { creatorProfileId: target.creatorProfileId },
      update: syncRow,
      create: { creatorProfileId: target.creatorProfileId, ...syncRow },
    }),
    ...(clips.length > 0
      ? [
          prisma.$executeRaw(
            upsertClipsSql(target.creatorProfileId, clips, gameNames),
          ),
        ]
      : []),
  ]);
  const deleted = results[0];
  const written = clips.length > 0 ? (results[2] as number) : 0;

  return {
    calls,
    kept: clips.length,
    written,
    deleted,
    hasClipsPage: summary.hasClipsPage,
    error: null,
  };
}

/** Names of the clips' games that we track, by Twitch game id. */
async function loadGameNames(
  clips: readonly ClipData[],
): Promise<Map<string, string>> {
  const ids = [
    ...new Set(clips.map((c) => c.gameId).filter((id) => id !== null)),
  ];
  if (ids.length === 0) return new Map();
  const games = await prisma.game.findMany({
    where: { twitchGameId: { in: ids } },
    select: { twitchGameId: true, name: true },
  });
  return new Map(
    games.flatMap((game) =>
      game.twitchGameId ? [[game.twitchGameId, game.name] as const] : [],
    ),
  );
}

/**
 * Insert new clips and update changed ones in one statement. A clip whose
 * columns all match is left alone (no write, no new row version). A game
 * name we once resolved is kept when the game is no longer in our table.
 */
function upsertClipsSql(
  creatorProfileId: string,
  clips: readonly ClipData[],
  gameNames: ReadonlyMap<string, string>,
): Prisma.Sql {
  const rows = Prisma.join(
    clips.map(
      (clip) => Prisma.sql`(
        ${creatorProfileId}::uuid, ${clip.id}, ${clip.title},
        ${clip.thumbnailUrl}, ${clip.url}, ${clip.viewCount}::int,
        ${clip.duration}::float8,
        ${clip.gameId ? (gameNames.get(clip.gameId) ?? null) : null},
        ${clip.gameId}, ${clip.language}, ${clip.isFeatured},
        ${new Date(clip.createdAt)}, now()
      )`,
    ),
  );
  return Prisma.sql`
    INSERT INTO "CreatorClip" AS c (
      "creatorProfileId", "clipId", "title", "thumbnailUrl", "url",
      "viewCount", "duration", "gameName", "twitchGameId", "language",
      "isFeatured", "createdAt", "syncedAt"
    )
    VALUES ${rows}
    ON CONFLICT ("creatorProfileId", "clipId") DO UPDATE SET
      "title" = EXCLUDED."title",
      "thumbnailUrl" = EXCLUDED."thumbnailUrl",
      "url" = EXCLUDED."url",
      "viewCount" = EXCLUDED."viewCount",
      "duration" = EXCLUDED."duration",
      "gameName" = COALESCE(EXCLUDED."gameName", c."gameName"),
      "twitchGameId" = EXCLUDED."twitchGameId",
      "language" = EXCLUDED."language",
      "isFeatured" = EXCLUDED."isFeatured",
      "createdAt" = EXCLUDED."createdAt",
      "syncedAt" = now()
    WHERE (
      c."title", c."thumbnailUrl", c."url", c."viewCount", c."duration",
      c."gameName", c."twitchGameId", c."language", c."isFeatured",
      c."createdAt"
    ) IS DISTINCT FROM (
      EXCLUDED."title", EXCLUDED."thumbnailUrl", EXCLUDED."url",
      EXCLUDED."viewCount", EXCLUDED."duration",
      COALESCE(EXCLUDED."gameName", c."gameName"), EXCLUDED."twitchGameId",
      EXCLUDED."language", EXCLUDED."isFeatured", EXCLUDED."createdAt"
    )
  `;
}
