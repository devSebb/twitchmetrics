import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { prisma } from "@twitchmetrics/database";
import { OnboardingWizard } from "@/components/onboarding";
import { ManagerComingSoon } from "@/components/dashboard/ManagerComingSoon";
import { auth } from "@/lib/auth";
import { TALENT_MANAGERS_ENABLED } from "@/lib/features";

export const metadata: Metadata = {
  title: "Onboarding",
  robots: { index: false, follow: false },
};

export default async function OnboardingPage() {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/login");
  }

  if (!session.user.emailConfirmed) {
    redirect("/verify-email");
  }

  if (session.user.hasCompletedOnboarding) {
    redirect("/dashboard/home");
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { name: true, role: true, roleSelectedAt: true },
  });

  const dbRole = user?.role ?? session.user.role ?? "creator";
  if (dbRole === "talent_manager" && !TALENT_MANAGERS_ENABLED) {
    return <ManagerComingSoon />;
  }
  const initialRole: "creator" | "talent_manager" =
    dbRole === "talent_manager" ? "talent_manager" : "creator";
  const roleConfirmed = Boolean(user?.roleSelectedAt);

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div className="space-y-2 text-center">
        <h1 className="font-display text-3xl font-bold tracking-tight text-n-ink">
          Welcome to Noticed
        </h1>
        <p className="text-sm text-n-slate">Let&apos;s set up your account.</p>
      </div>
      <OnboardingWizard
        initialName={user?.name ?? session.user.name ?? null}
        initialRole={initialRole}
        // With one role on offer there is nothing to choose.
        roleConfirmed={roleConfirmed || !TALENT_MANAGERS_ENABLED}
      />
    </div>
  );
}
