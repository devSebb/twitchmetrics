"use client";

import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import Image from "next/image";
import Link from "next/link";
import { formatNumber } from "@/lib/utils/format";
import { cn } from "@/lib/utils";
import { getSafeImageSrc } from "@/lib/safeImage";

type CreatorResult = {
  id: string;
  displayName: string;
  slug: string;
  avatarUrl: string | null;
  totalFollowers: string;
  relevance: number;
};

type SearchResponse = {
  data: {
    creators: CreatorResult[];
    games: unknown[];
  };
  meta: { query: string; totalResults: number };
};

function useDebounce(value: string, delay: number) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

export function ClaimSearchBar() {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const debouncedQuery = useDebounce(query, 300);

  const shouldFetch = debouncedQuery.length >= 2;

  const { data, isLoading } = useQuery<SearchResponse>({
    queryKey: ["claim-search", debouncedQuery],
    queryFn: async () => {
      const res = await fetch(
        `/api/search?q=${encodeURIComponent(debouncedQuery)}&type=creators`,
      );
      return res.json() as Promise<SearchResponse>;
    },
    enabled: shouldFetch,
    staleTime: 30_000,
  });

  const creators = useMemo(() => data?.data.creators ?? [], [data]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        inputRef.current?.blur();
        return;
      }
      if (
        e.key === "Enter" &&
        activeIndex >= 0 &&
        activeIndex < creators.length
      ) {
        const c = creators[activeIndex]!;
        router.push(`/claim?profile=${c.id}`);
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((prev) => {
          const max = creators.length;
          if (!max) return -1;
          if (e.key === "ArrowDown") return prev < max - 1 ? prev + 1 : 0;
          return prev > 0 ? prev - 1 : max - 1;
        });
      }
    },
    [activeIndex, creators, router],
  );

  return (
    <div>
      <div className="flex items-center gap-2 rounded-lg border border-n-line bg-white h-11 px-4 transition-colors focus-within:border-n-red/50">
        <svg
          className="h-4 w-4 flex-shrink-0 text-n-slate"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
          />
        </svg>
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(-1);
          }}
          onKeyDown={handleKeyDown}
          placeholder="Search for your creator profile..."
          autoFocus
          className="w-full bg-transparent text-base text-n-ink placeholder:text-n-slate outline-none"
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
            className="flex-shrink-0 text-n-slate hover:text-n-ink"
          >
            <svg
              className="h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        )}
      </div>

      {shouldFetch && (
        <div className="mt-4">
          {isLoading && (
            <div className="text-sm text-n-slate">Searching...</div>
          )}

          {!isLoading && creators.length === 0 && (
            <div>
              <div className="rounded-lg border border-n-line bg-white px-6 py-6 text-center">
                <p className="text-sm font-medium text-n-ink">
                  No creators found for &ldquo;{debouncedQuery}&rdquo;
                </p>
                <p className="mt-1 text-xs text-n-slate">
                  Try a different name or username
                </p>
              </div>
              <div className="mt-3 rounded-lg border border-n-line bg-white px-6 py-5 text-center">
                <p className="text-sm font-medium text-n-ink">
                  Not tracked yet?
                </p>
                <p className="mt-1 text-xs text-n-slate">
                  Connect your Twitch, Kick or YouTube channel and we&apos;ll
                  start tracking it on your profile.
                </p>
                <Link
                  href="/dashboard/connections"
                  className="mt-3 inline-block text-sm font-semibold text-n-red hover:underline"
                >
                  Connect a platform
                </Link>
              </div>
            </div>
          )}

          {!isLoading && creators.length > 0 && (
            <div className="grid gap-2">
              {creators.map((c, i) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => router.push(`/claim?profile=${c.id}`)}
                  className={cn(
                    "flex items-center gap-3 rounded-lg border border-n-line bg-white p-3 text-left transition-colors hover:border-n-line hover:bg-n-surface",
                    activeIndex === i && "border-n-red/50 bg-n-surface",
                  )}
                >
                  <div className="relative h-10 w-10 flex-shrink-0 overflow-hidden rounded-full bg-n-surface">
                    {getSafeImageSrc(c.avatarUrl) ? (
                      <Image
                        src={getSafeImageSrc(c.avatarUrl)!}
                        alt={c.displayName}
                        fill
                        className="object-cover"
                        sizes="40px"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-sm font-bold text-white bg-n-navy">
                        {c.displayName.charAt(0)}
                      </div>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-n-ink">
                      {c.displayName}
                    </div>
                    <div className="text-xs text-n-slate">
                      {formatNumber(Number(c.totalFollowers))} followers
                    </div>
                  </div>
                  <span className="text-xs font-medium text-n-red">Claim</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
