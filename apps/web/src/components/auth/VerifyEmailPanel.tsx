"use client";

import { useState } from "react";
import { signOut } from "next-auth/react";
import { useRouter } from "next/navigation";

const PRIMARY_BUTTON =
  "w-full rounded-lg bg-n-red px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-n-red-hover disabled:cursor-not-allowed disabled:opacity-60";
const SECONDARY_BUTTON =
  "w-full rounded-lg border border-n-line bg-n-surface px-4 py-2.5 text-sm font-semibold text-n-ink transition-colors hover:bg-white disabled:cursor-not-allowed disabled:opacity-60";

/** "Check your inbox" screen for an email sign-up that has not confirmed. */
export function VerifyEmailPanel({ email }: { email: string | null }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isChecking, setIsChecking] = useState(false);

  /** Asks the server, so an unconfirmed click gets an answer, not a blank reload. */
  async function continueIfConfirmed() {
    setIsChecking(true);
    setMessage(null);
    try {
      const response = await fetch("/api/auth/session", { cache: "no-store" });
      const session = (await response.json().catch(() => null)) as {
        user?: { emailConfirmed?: boolean };
      } | null;
      if (session?.user?.emailConfirmed) {
        router.push("/onboarding");
        router.refresh();
        return;
      }
      setIsError(true);
      setMessage(
        "Not confirmed yet. Open the link in the email we sent, then try again.",
      );
    } catch {
      setIsError(true);
      setMessage("We could not check. Check your connection and try again.");
    } finally {
      setIsChecking(false);
    }
  }

  async function resend() {
    setIsSending(true);
    setMessage(null);
    try {
      const response = await fetch("/api/auth/verify-email", {
        method: "POST",
      });
      const json = (await response.json().catch(() => null)) as {
        message?: string;
        error?: string;
      } | null;
      setIsError(!response.ok);
      setMessage(
        json?.message ?? json?.error ?? "We could not send the email.",
      );
    } catch {
      setIsError(true);
      setMessage("We could not send the email. Check your connection.");
    } finally {
      setIsSending(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-n-slate">
        We sent a confirmation link to{" "}
        <span className="font-semibold text-n-ink">
          {email ?? "your email address"}
        </span>
        . Open it to finish setting up your account. The link works for 24
        hours.
      </p>

      <button
        type="button"
        className={PRIMARY_BUTTON}
        disabled={isChecking}
        onClick={() => void continueIfConfirmed()}
      >
        {isChecking ? "Checking..." : "I\u2019ve confirmed my email"}
      </button>
      <button
        type="button"
        className={SECONDARY_BUTTON}
        disabled={isSending}
        onClick={() => void resend()}
      >
        {isSending ? "Sending..." : "Send the link again"}
      </button>

      {message && (
        <p
          role="status"
          className={`text-sm ${isError ? "text-n-error" : "text-n-slate"}`}
        >
          {message}
        </p>
      )}

      <p className="text-sm text-n-slate">
        Wrong address?{" "}
        <button
          type="button"
          className="font-medium text-n-ink underline underline-offset-4"
          onClick={() => void signOut({ callbackUrl: "/register" })}
        >
          Sign out and start again
        </button>
      </p>
    </div>
  );
}
