"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { cleanClipTitle, clipEmbedUrl } from "@/lib/clips";
import { cn } from "@/lib/utils";
import { formatNumber, formatUtcDay } from "@/lib/utils/format";
import type {
  CreatorClipsPage,
  CreatorPageClip,
} from "@/server/services/creator-clips";

type ListId = "popular" | "recent";

/** Games offered as filters; the rest are reachable through "All games". */
const MAX_GAME_FILTERS = 8;

/**
 * Both clip lists of the clips page. Every clip is in the server HTML; the
 * tabs and the game filter only show and hide what is already there, so no
 * view of the page has its own URL. A card is a plain link to Twitch; with
 * JavaScript a click plays the clip here.
 */
export function CreatorClipsBrowser({
  displayName,
  popular,
  recent,
  games,
}: Pick<CreatorClipsPage, "popular" | "recent" | "games"> & {
  displayName: string;
}) {
  const [list, setList] = useState<ListId>("popular");
  const [game, setGame] = useState<string | null>(null);
  const [playing, setPlaying] = useState<CreatorPageClip | null>(null);

  const lists: { id: ListId; label: string; clips: CreatorPageClip[] }[] = [
    { id: "popular", label: "Most viewed", clips: popular },
    ...(recent.length > 0
      ? [{ id: "recent" as const, label: "Newest", clips: recent }]
      : []),
  ];
  const filters = games.slice(0, MAX_GAME_FILTERS);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4 border-b border-n-line pb-4">
        {lists.length > 1 ? (
          <div role="tablist" aria-label="Clip order" className="flex gap-6">
            {lists.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                id={`clips-tab-${entry.id}`}
                aria-selected={list === entry.id}
                aria-controls={`clips-list-${entry.id}`}
                onClick={() => setList(entry.id)}
                className={cn(
                  "min-h-11 border-b-2 text-sm font-bold",
                  list === entry.id
                    ? "border-n-red text-n-ink"
                    : "border-transparent text-n-slate hover:text-n-ink",
                )}
              >
                {entry.label}
              </button>
            ))}
          </div>
        ) : (
          <h2 className="text-sm font-bold text-n-ink">Most viewed</h2>
        )}

        {filters.length > 1 && (
          <div
            role="group"
            aria-label="Filter by game"
            className="flex flex-wrap gap-2"
          >
            <FilterChip active={game === null} onClick={() => setGame(null)}>
              All games
            </FilterChip>
            {filters.map((entry) => (
              <FilterChip
                key={entry.name}
                active={game === entry.name}
                onClick={() => setGame(entry.name)}
              >
                {entry.name}
              </FilterChip>
            ))}
          </div>
        )}
      </div>

      {lists.map((entry) => {
        const matches = entry.clips.filter(
          (clip) => game === null || clip.gameName === game,
        ).length;
        return (
          <div
            key={entry.id}
            id={`clips-list-${entry.id}`}
            role={lists.length > 1 ? "tabpanel" : undefined}
            aria-labelledby={
              lists.length > 1 ? `clips-tab-${entry.id}` : undefined
            }
            hidden={list !== entry.id}
            className="pt-8"
          >
            <ol className="grid gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {entry.clips.map((clip) => (
                <li
                  key={clip.id}
                  hidden={game !== null && clip.gameName !== game}
                  className="min-w-0"
                >
                  <ClipCard clip={clip} onPlay={setPlaying} />
                </li>
              ))}
            </ol>
            {matches === 0 && (
              <p className="border-y border-n-line py-10 text-base text-n-slate">
                No {game} clips in this list.
              </p>
            )}
          </div>
        );
      })}

      {playing && (
        <ClipPlayer
          clip={playing}
          displayName={displayName}
          onClose={() => setPlaying(null)}
        />
      )}
    </div>
  );
}

function FilterChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "min-h-9 rounded-full border px-3.5 text-xs font-semibold",
        active
          ? "border-n-ink bg-n-ink text-white"
          : "border-n-control text-n-ink hover:border-n-ink",
      )}
    >
      {children}
    </button>
  );
}

function ClipCard({
  clip,
  onPlay,
}: {
  clip: CreatorPageClip;
  onPlay: (clip: CreatorPageClip) => void;
}) {
  const title = cleanClipTitle(clip.title);
  return (
    <article className="border-b border-n-line pb-4">
      <a
        href={clip.url}
        target="_blank"
        rel="noopener noreferrer"
        className="group block"
        onClick={(event) => {
          // A modified click keeps its meaning (new tab, new window).
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
            return;
          event.preventDefault();
          onPlay(clip);
        }}
      >
        <div className="relative aspect-video overflow-hidden bg-n-surface">
          <Image
            src={clip.thumbnailUrl}
            alt=""
            fill
            sizes="(min-width: 1280px) 282px, (min-width: 1024px) 33vw, (min-width: 640px) 50vw, 100vw"
            className="object-cover transition-transform group-hover:scale-105"
            loading="lazy"
            unoptimized
          />
          <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1.5 py-0.5 text-xs font-medium text-white">
            {formatNumber(clip.viewCount)} views
          </span>
          {clip.duration > 0 && (
            <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1.5 py-0.5 text-xs font-medium text-white">
              {Math.round(clip.duration)}s
            </span>
          )}
        </div>
        <h3 className="pt-3 text-sm font-semibold leading-snug text-n-ink group-hover:text-n-red [overflow-wrap:anywhere]">
          {title}
        </h3>
      </a>
      <p className="mt-2 flex flex-wrap gap-x-2 text-xs text-n-slate">
        <time dateTime={clip.createdAt}>{formatUtcDay(clip.createdAt)}</time>
        {clip.gameName && (
          <>
            <span aria-hidden>·</span>
            {clip.gameSlug ? (
              <Link
                href={`/game/${clip.gameSlug}`}
                className="underline-offset-2 hover:text-n-ink hover:underline"
              >
                {clip.gameName}
              </Link>
            ) : (
              <span>{clip.gameName}</span>
            )}
          </>
        )}
      </p>
    </article>
  );
}

/** Twitch's own player in an overlay. Twitch must be told the embedding host. */
function ClipPlayer({
  clip,
  displayName,
  onClose,
}: {
  clip: CreatorPageClip;
  displayName: string;
  onClose: () => void;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const title = cleanClipTitle(clip.title);
  const onKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    },
    [onClose],
  );

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeButton.current?.focus();
    document.addEventListener("keydown", onKeyDown);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = overflow;
      opener?.focus();
    };
  }, [onKeyDown]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${title}: clip of ${displayName}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-3 flex items-start justify-between gap-4 text-white">
          <p className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">
            {title}
          </p>
          <button
            ref={closeButton}
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-full border border-white/40 px-4 py-1.5 text-sm font-semibold hover:border-white"
          >
            Close
          </button>
        </div>
        <div className="relative aspect-video bg-black">
          <iframe
            src={`${clipEmbedUrl(clip.id, window.location.hostname)}&autoplay=true`}
            title={title}
            allow="autoplay; fullscreen"
            allowFullScreen
            className="absolute inset-0 h-full w-full"
          />
        </div>
        <a
          href={clip.url}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-3 inline-block text-sm text-white/75 underline underline-offset-2 hover:text-white"
        >
          Watch on Twitch
        </a>
      </div>
    </div>
  );
}
