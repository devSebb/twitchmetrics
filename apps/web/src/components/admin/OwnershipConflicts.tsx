"use client";

import { useState } from "react";
import { QueryError } from "@/components/ui/QueryError";
import { Button, Card, Skeleton } from "@/components/ui";
import { PLATFORM_CONFIG } from "@/lib/constants/platforms";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type Conflict = RouterOutputs["claim"]["listConflicts"]["items"][number];
type ConflictStatus = Conflict["status"];

const STATUS_FILTERS: { value: ConflictStatus; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "transferred", label: "Transferred" },
  { value: "kept", label: "Kept" },
];

function Person({
  label,
  person,
  children,
}: {
  label: string;
  person: { name: string | null; email: string | null } | null;
  children?: React.ReactNode;
}) {
  return (
    <div className="min-w-0 flex-1 rounded-lg border border-n-line bg-n-surface p-3">
      <p className="text-xs uppercase text-n-slate">{label}</p>
      {person ? (
        <>
          <p className="mt-1 truncate text-sm font-semibold text-n-ink">
            {person.name ?? "Unknown"}
          </p>
          <p className="truncate text-xs text-n-slate">
            {person.email ?? "no email"}
          </p>
        </>
      ) : (
        <p className="mt-1 text-sm text-n-slate">No owner any more</p>
      )}
      <div className="mt-2 space-y-1 text-xs text-n-slate">{children}</div>
    </div>
  );
}

function ConflictCard({ conflict }: { conflict: Conflict }) {
  const [notes, setNotes] = useState("");
  const utils = trpc.useUtils();
  const resolve = trpc.claim.resolveConflict.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.claim.listConflicts.invalidate(),
        utils.claim.pendingCounts.invalidate(),
      ]);
    },
  });
  const platformName = PLATFORM_CONFIG[conflict.platform].name;
  const approval = conflict.ownerApproval;

  return (
    <div className="space-y-3 rounded-xl border border-n-line bg-white p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-semibold text-n-ink">
          {conflict.profile.displayName}{" "}
          <span className="font-normal text-n-slate">
            /{conflict.profile.slug}
          </span>
        </p>
        <p className="text-xs text-n-slate">
          Opened {new Date(conflict.createdAt).toLocaleDateString()}
        </p>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row">
        <Person label="Current owner" person={conflict.owner}>
          {conflict.profile.claimedAt && (
            <p>
              Owner since{" "}
              {new Date(conflict.profile.claimedAt).toLocaleDateString()}
            </p>
          )}
          {approval ? (
            <>
              <p>Got the profile by: {approval.method.replace("_", " ")}</p>
              {approval.claimantNotes && <p>Notes: {approval.claimantNotes}</p>}
              {approval.evidenceUrls.map((url) => (
                <a
                  key={url}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block truncate text-n-navy hover:underline"
                >
                  {url}
                </a>
              ))}
            </>
          ) : (
            <p>Got the profile by signing in with a platform.</p>
          )}
        </Person>
        <Person label="Challenger" person={conflict.challenger}>
          <p>Proof: signed in with the {platformName} channel.</p>
        </Person>
      </div>

      {conflict.status === "open" ? (
        <div className="space-y-2 border-t border-n-line pt-3">
          <textarea
            aria-label="Resolution notes"
            value={notes}
            maxLength={500}
            onChange={(event) => setNotes(event.target.value)}
            placeholder="Notes (optional)"
            className="h-16 w-full rounded-lg border border-n-line bg-n-surface p-2 text-sm text-n-ink outline-none"
          />
          {resolve.error && (
            <p role="alert" className="text-sm text-n-error">
              {resolve.error.message}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={resolve.isPending}
              onClick={() =>
                resolve.mutate({
                  conflictId: conflict.id,
                  action: "transfer",
                  ...(notes.trim() ? { notes: notes.trim() } : {}),
                })
              }
            >
              Transfer to challenger
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={resolve.isPending}
              onClick={() =>
                resolve.mutate({
                  conflictId: conflict.id,
                  action: "keep",
                  ...(notes.trim() ? { notes: notes.trim() } : {}),
                })
              }
            >
              Keep current owner
            </Button>
          </div>
        </div>
      ) : (
        <p className="border-t border-n-line pt-3 text-xs text-n-slate">
          {conflict.status === "transferred"
            ? "Transferred to the challenger"
            : "Kept with the owner"}
          {conflict.resolvedAt &&
            ` on ${new Date(conflict.resolvedAt).toLocaleDateString()}`}
          {conflict.resolutionNotes && `. Notes: ${conflict.resolutionNotes}`}
        </p>
      )}
    </div>
  );
}

/** Support tool: remove the owner of a profile so it can be claimed again. */
function ReleaseProfileForm() {
  const [slug, setSlug] = useState("");
  const [reason, setReason] = useState("");
  const release = trpc.claim.releaseProfile.useMutation({
    onSuccess: () => {
      setSlug("");
      setReason("");
    },
  });
  const inputClass =
    "rounded-lg border border-n-line bg-n-surface px-3 py-2 text-sm text-n-ink outline-none";

  return (
    <form
      className="space-y-2 rounded-xl border border-n-line bg-white p-4"
      onSubmit={(event) => {
        event.preventDefault();
        release.mutate({ slug: slug.trim(), reason: reason.trim() });
      }}
    >
      <p className="text-sm font-semibold text-n-ink">Release a profile</p>
      <p className="text-xs text-n-slate">
        Removes the owner so the profile can be claimed again. The profile, its
        channels and its history stay. Manager access is revoked.
      </p>
      <div className="flex flex-wrap gap-2">
        <input
          aria-label="Profile address"
          value={slug}
          onChange={(event) => setSlug(event.target.value)}
          placeholder="profile address, e.g. ninja"
          className={inputClass}
        />
        <input
          aria-label="Reason"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="Reason"
          className={`${inputClass} min-w-0 flex-1`}
        />
        <Button
          size="sm"
          type="submit"
          variant="secondary"
          disabled={
            release.isPending || !slug.trim() || reason.trim().length < 3
          }
        >
          Release
        </Button>
      </div>
      {release.error && (
        <p role="alert" className="text-sm text-n-error">
          {release.error.message}
        </p>
      )}
      {release.isSuccess && (
        <p role="status" className="text-sm text-n-success">
          Released.
        </p>
      )}
    </form>
  );
}

export function OwnershipConflicts() {
  const [status, setStatus] = useState<ConflictStatus>("open");
  const { data, isLoading, isError, refetch } =
    trpc.claim.listConflicts.useQuery({ status, page: 1, limit: 50 });
  const items = data?.items ?? [];

  return (
    <div className="space-y-4">
      <p className="text-sm text-n-slate">
        Someone signed in with the channel on a profile that another account
        manages. Nothing changes until you decide.
      </p>
      <div className="flex flex-wrap gap-2">
        {STATUS_FILTERS.map((filter) => (
          <button
            key={filter.value}
            type="button"
            aria-pressed={status === filter.value}
            onClick={() => setStatus(filter.value)}
            className={`rounded-lg border px-3 py-1 text-xs font-medium ${
              status === filter.value
                ? "border-n-ink bg-n-ink text-white"
                : "border-n-line text-n-slate hover:text-n-ink"
            }`}
          >
            {filter.label}
          </button>
        ))}
      </div>

      {isError ? (
        <QueryError label="conflicts" onRetry={() => void refetch()} />
      ) : isLoading ? (
        <Skeleton className="h-32" />
      ) : items.length === 0 ? (
        <Card className="py-8 text-center">
          <p className="text-sm text-n-slate">No {status} conflicts.</p>
        </Card>
      ) : (
        <div className="space-y-3">
          {items.map((conflict) => (
            <ConflictCard key={conflict.id} conflict={conflict} />
          ))}
        </div>
      )}

      <ReleaseProfileForm />
    </div>
  );
}
