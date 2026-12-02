import Link from "next/link";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { VerifyEmailPanel } from "@/components/auth";
import { auth } from "@/lib/auth";
import { confirmEmail } from "@/server/services/email-verification";

export const metadata: Metadata = {
  title: "Confirm your email",
  robots: { index: false, follow: false },
};

type VerifyEmailPageProps = {
  searchParams: Promise<{ token?: string }>;
};

const LINK_BUTTON =
  "inline-block rounded-lg bg-n-red px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-n-red-hover";

function Frame({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="w-full max-w-lg text-left">
      <p className="text-xs uppercase tracking-[0.16em] text-n-slate">
        Your account
      </p>
      <h1 className="mt-1 font-display text-3xl font-bold tracking-tight text-n-ink">
        {title}
      </h1>
      <div className="mt-6">{children}</div>
    </div>
  );
}

export default async function VerifyEmailPage({
  searchParams,
}: VerifyEmailPageProps) {
  const { token } = await searchParams;

  if (token) {
    const confirmed = await confirmEmail(token);
    return confirmed ? (
      <Frame title="Email confirmed">
        <p className="mb-6 text-sm text-n-slate">
          Thanks. Your account is ready to set up.
        </p>
        <Link href="/onboarding" className={LINK_BUTTON}>
          Continue
        </Link>
      </Frame>
    ) : (
      <Frame title="This link no longer works">
        <p className="mb-6 text-sm text-n-slate">
          Confirmation links work once and expire after 24 hours. Log in to get
          a new one.
        </p>
        <Link href="/login?returnTo=%2Fverify-email" className={LINK_BUTTON}>
          Log in
        </Link>
      </Frame>
    );
  }

  const session = await auth();
  if (!session?.user?.id) redirect("/login?returnTo=%2Fverify-email");
  if (session.user.emailConfirmed) redirect("/onboarding");

  return (
    <Frame title="Check your inbox">
      <VerifyEmailPanel email={session.user.email ?? null} />
    </Frame>
  );
}
