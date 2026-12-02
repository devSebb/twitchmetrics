"use client";

import { signOut } from "next-auth/react";

/**
 * What a talent manager account sees while the talent manager feature is
 * switched off (creators-only launch). Their account and data are intact.
 */
export function ManagerComingSoon() {
  return (
    <main
      id="main-content"
      className="flex min-h-screen items-center justify-center bg-n-canvas px-6"
    >
      <div className="max-w-md text-center">
        <h1 className="text-3xl font-extrabold tracking-tight text-n-ink">
          Talent manager tools are coming soon
        </h1>
        <p className="mt-4 text-sm leading-relaxed text-n-slate">
          Noticed is open to creators first. Your manager account is safe and
          will work again as soon as the manager workspace opens.
        </p>
        <button
          type="button"
          className="mt-8 rounded-lg border border-n-line bg-n-surface px-4 py-2.5 text-sm font-semibold text-n-ink transition-colors hover:bg-white"
          onClick={() => void signOut({ callbackUrl: "/" })}
        >
          Sign out
        </button>
      </div>
    </main>
  );
}
