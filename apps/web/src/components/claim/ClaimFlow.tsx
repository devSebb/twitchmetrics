"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { signIn } from "next-auth/react";
import type { Platform } from "@twitchmetrics/database";
import { trpc } from "@/lib/trpc";
import { PLATFORM_CONFIG } from "@/lib/constants/platforms";
import {
  CONNECT_TONE_CLASS,
  describeConnectOutcome,
} from "@/lib/connect-outcome";
import { getSafeImageSrc } from "@/lib/safeImage";
import { formatNumber } from "@/lib/utils/format";

type ClaimableProfile = {
  id: string;
  displayName: string;
  avatarUrl: string | null;
  slug: string;
  primaryPlatform: Platform;
  totalFollowers: string;
};

type ClaimFlowProps = {
  profile: ClaimableProfile;
  /** True when the visitor just came back from a platform's login page. */
  returnedFromPlatform?: boolean;
  /**
   * If present, a successful claim continues to /invite/roster/<token>
   * instead of the dashboard. Carried through the platform login round trip.
   */
  rosterInvite?: string;
};

const MAX_EVIDENCE_URLS = 5;

const PRIMARY_BUTTON =
  "rounded-lg bg-n-red px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-n-red-hover disabled:cursor-not-allowed disabled:opacity-50";
const SECONDARY_BUTTON =
  "rounded-lg border border-n-line bg-n-surface px-4 py-2.5 text-sm font-semibold text-n-ink transition-colors hover:bg-white";
const CARD = "rounded-xl border border-n-line bg-white p-6";
const INPUT =
  "w-full rounded-lg border border-n-line bg-n-surface px-3 py-2 text-sm text-n-ink outline-none focus:border-n-red/70";

function ProfileCard({ profile }: { profile: ClaimableProfile }) {
  const platformConfig = PLATFORM_CONFIG[profile.primaryPlatform];
  const avatarSrc = getSafeImageSrc(profile.avatarUrl);

  return (
    <div className="flex items-center gap-4">
      <div className="relative h-14 w-14 flex-shrink-0 overflow-hidden rounded-full bg-n-surface">
        {avatarSrc ? (
          <Image
            src={avatarSrc}
            alt={profile.displayName}
            fill
            className="object-cover"
            sizes="56px"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-n-navy text-lg font-bold text-white">
            {profile.displayName.charAt(0)}
          </div>
        )}
      </div>
      <div>
        <p className="text-lg font-semibold text-n-ink">
          {profile.displayName}
        </p>
        <p className="text-sm text-n-slate">
          <span
            className="mr-1.5 inline-block h-2 w-2 rounded-full"
            style={{ backgroundColor: platformConfig.color }}
          />
          {platformConfig.name} · {formatNumber(Number(profile.totalFollowers))}{" "}
          followers
        </p>
      </div>
    </div>
  );
}

function Notice({
  tone,
  title,
  children,
}: {
  tone: "success" | "info" | "error";
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`rounded-xl border p-6 ${CONNECT_TONE_CLASS[tone]}`}>
      <h2 className="text-xl font-bold">{title}</h2>
      <div className="mt-2 space-y-4 text-sm text-n-ink">{children}</div>
    </div>
  );
}

function AutoRedirect({ to, delayMs }: { to: string; delayMs: number }) {
  const router = useRouter();
  useEffect(() => {
    const timer = setTimeout(() => router.push(to), delayMs);
    return () => clearTimeout(timer);
  }, [to, delayMs, router]);
  return null;
}

function ManualReviewForm({
  profileId,
  onSubmitted,
}: {
  profileId: string;
  onSubmitted: () => void;
}) {
  const [urls, setUrls] = useState<string[]>([""]);
  const [notes, setNotes] = useState("");
  const submit = trpc.claim.submitManualReview.useMutation({
    onSuccess: onSubmitted,
  });

  const evidenceUrls = urls.map((url) => url.trim()).filter(Boolean);
  const canSubmit = evidenceUrls.length > 0 || notes.trim().length > 0;

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit.mutate({
          creatorProfileId: profileId,
          evidenceUrls,
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        });
      }}
    >
      <p className="text-sm text-n-slate">
        Send links that show the channel is yours (a screenshot of your creator
        dashboard, a post from the channel). Our team reviews within 24-48 hours
        and emails you the result.
      </p>

      <div className="space-y-2">
        <p className="text-xs font-medium text-n-slate">
          Links (up to {MAX_EVIDENCE_URLS})
        </p>
        {urls.map((url, index) => (
          <input
            key={index}
            type="url"
            value={url}
            aria-label={`Evidence link ${index + 1}`}
            placeholder="https://..."
            className={INPUT}
            onChange={(event) =>
              setUrls((current) =>
                current.map((value, i) =>
                  i === index ? event.target.value : value,
                ),
              )
            }
          />
        ))}
        {urls.length < MAX_EVIDENCE_URLS && (
          <button
            type="button"
            className="text-xs font-medium text-n-red hover:underline"
            onClick={() => setUrls((current) => [...current, ""])}
          >
            + Add another link
          </button>
        )}
      </div>

      <div>
        <label
          htmlFor="claim-notes"
          className="mb-1 block text-xs font-medium text-n-slate"
        >
          Notes for the reviewer (optional)
        </label>
        <textarea
          id="claim-notes"
          value={notes}
          maxLength={500}
          onChange={(event) => setNotes(event.target.value)}
          className={`${INPUT} h-24`}
        />
      </div>

      {submit.error && (
        <p role="alert" className="text-sm text-n-error">
          {submit.error.message}
        </p>
      )}

      <button
        type="submit"
        className={PRIMARY_BUTTON}
        disabled={!canSubmit || submit.isPending}
      >
        {submit.isPending ? "Sending..." : "Send for review"}
      </button>
    </form>
  );
}

export function ClaimFlow({
  profile,
  returnedFromPlatform = false,
  rosterInvite,
}: ClaimFlowProps) {
  const router = useRouter();
  const [confirmed, setConfirmed] = useState(returnedFromPlatform);
  const [showManualReview, setShowManualReview] = useState(false);

  const stateQuery = trpc.claim.getState.useQuery({
    creatorProfileId: profile.id,
  });
  const state = stateQuery.data;

  if (stateQuery.isLoading) {
    return (
      <div className={CARD}>
        <p className="text-sm text-n-slate">Loading...</p>
      </div>
    );
  }
  if (!state) {
    return (
      <div className={CARD}>
        <p role="alert" className="text-sm text-n-error">
          This profile could not be loaded.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => void stateQuery.refetch()}
          >
            Try again
          </button>
        </p>
      </div>
    );
  }

  /* ---------- Settled states: nothing left for the visitor to do ---------- */

  if (state.ownership === "mine") {
    const destination = rosterInvite
      ? `/invite/roster/${rosterInvite}`
      : "/dashboard/home";
    return (
      <Notice tone="success" title={`You now manage ${profile.displayName}!`}>
        <p>
          {rosterInvite
            ? "Your profile is confirmed. Next, review the manager invitation."
            : "Your creator tools and analytics are ready in your dashboard."}
        </p>
        <button
          type="button"
          className={PRIMARY_BUTTON}
          onClick={() => router.push(destination)}
        >
          {rosterInvite ? "Continue to invitation" : "Go to dashboard"}
        </button>
        <AutoRedirect to={destination} delayMs={5000} />
      </Notice>
    );
  }

  if (state.isManager) {
    return (
      <Notice tone="info" title="Creator accounts only">
        <p>
          Talent manager accounts cannot claim a creator profile. Invite the
          creator to your roster, or sign up with a separate creator account if
          this channel is yours.
        </p>
        <button
          type="button"
          className={SECONDARY_BUTTON}
          onClick={() => router.push("/dashboard/home")}
        >
          Back to dashboard
        </button>
      </Notice>
    );
  }

  if (state.conflictOpen) {
    return (
      <Notice tone="info" title="We're reviewing this profile">
        <p>
          We verified your channel, but {profile.displayName} is managed by
          another account. Our team will review it and email you. If the other
          account is yours, log in to it instead.
        </p>
        <button
          type="button"
          className={SECONDARY_BUTTON}
          onClick={() => router.push("/dashboard/home")}
        >
          Back to dashboard
        </button>
      </Notice>
    );
  }

  if (state.review?.status === "pending") {
    return (
      <Notice tone="info" title="Claim sent for review">
        <p>
          Our team reviews claims within 24-48 hours. We&apos;ll email you the
          result, and it will show under your notifications.
        </p>
        <button
          type="button"
          className={SECONDARY_BUTTON}
          onClick={() => router.push("/dashboard/home")}
        >
          Back to dashboard
        </button>
      </Notice>
    );
  }

  /* ----------------------------- Step 1 ----------------------------- */

  if (!confirmed) {
    return (
      <div className={CARD}>
        <h2 className="mb-4 text-lg font-semibold text-n-ink">
          Is this your profile?
        </h2>
        <ProfileCard profile={profile} />
        <div className="mt-6 flex flex-wrap gap-3">
          <button
            type="button"
            className={PRIMARY_BUTTON}
            onClick={() => setConfirmed(true)}
          >
            Yes, this is me
          </button>
          <button
            type="button"
            className={SECONDARY_BUTTON}
            onClick={() => router.push("/claim")}
          >
            Not my profile
          </button>
        </div>
      </div>
    );
  }

  /* ----------------------------- Step 2 ----------------------------- */

  const returnPath = `/claim?profile=${profile.id}&returned=1${
    rosterInvite ? `&rosterInvite=${encodeURIComponent(rosterInvite)}` : ""
  }`;
  const readyOptions = state.verifyOptions.filter((option) => option.ready);
  const lastConnect = state.lastConnect
    ? describeConnectOutcome(
        state.lastConnect.outcome,
        PLATFORM_CONFIG[state.lastConnect.platform].name,
      )
    : null;

  return (
    <div className="space-y-4">
      <div className={CARD}>
        <ProfileCard profile={profile} />
      </div>

      {returnedFromPlatform && lastConnect && (
        <p
          role="status"
          className={`rounded-xl border p-4 text-sm ${CONNECT_TONE_CLASS[lastConnect.tone]}`}
        >
          {lastConnect.text}
        </p>
      )}

      {state.ownership === "other" && (
        <p className="rounded-xl border border-n-warning/30 bg-n-warning/10 p-4 text-sm text-n-ink">
          This profile is managed by another account. If the channel is yours,
          sign in with it below and our team will review who should manage the
          profile.
        </p>
      )}

      {state.review?.status === "rejected" && (
        <p className="rounded-xl border border-n-error/30 bg-n-error/10 p-4 text-sm text-n-ink">
          Your last claim for this profile was not approved.
          {state.review.reviewNotes
            ? ` Reviewer note: ${state.review.reviewNotes}`
            : ""}
        </p>
      )}

      <div className={CARD}>
        <h2 className="text-lg font-semibold text-n-ink">
          Confirm it&apos;s yours
        </h2>
        <p className="mt-1 text-sm text-n-slate">
          Sign in with the channel on this profile. It takes about 30 seconds
          and we never post anything.
        </p>
        {state.ownsAnotherProfile && (
          <p className="mt-2 text-sm text-n-slate">
            You already manage a profile. This channel will be added to it.
          </p>
        )}

        <div className="mt-4 flex flex-wrap gap-3">
          {readyOptions.map((option) => (
            <button
              key={option.platform}
              type="button"
              className={PRIMARY_BUTTON}
              onClick={() =>
                void signIn(option.provider, { callbackUrl: returnPath })
              }
            >
              Verify with {PLATFORM_CONFIG[option.platform].name}
            </button>
          ))}
        </div>
        {readyOptions.length === 0 && (
          <p className="mt-4 text-sm text-n-slate">
            Sign-in is not available for this profile&apos;s platform yet. Use a
            manual review below.
          </p>
        )}
      </div>

      {state.ownership === "unowned" && !state.ownsAnotherProfile && (
        <div className={CARD}>
          <h2 className="text-lg font-semibold text-n-ink">
            Can&apos;t sign in with the channel?
          </h2>
          {showManualReview ? (
            <div className="mt-3">
              <ManualReviewForm
                profileId={profile.id}
                onSubmitted={() => void stateQuery.refetch()}
              />
            </div>
          ) : (
            <button
              type="button"
              className={`${SECONDARY_BUTTON} mt-3`}
              onClick={() => setShowManualReview(true)}
            >
              Ask for a manual review
            </button>
          )}
        </div>
      )}
    </div>
  );
}
