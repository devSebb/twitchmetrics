import { redirect } from "next/navigation";
import { Footer, Header } from "@/components/layout";
import { getSession } from "@/server/auth-cache";
import { ManagerComingSoon } from "@/components/dashboard/ManagerComingSoon";
import { WorkspaceShell } from "@/components/dashboard/WorkspaceShell";
import { TALENT_MANAGERS_ENABLED } from "@/lib/features";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getSession();
  if (!session?.user?.id) {
    redirect("/login");
  }

  if (!session.user.emailConfirmed) {
    redirect("/verify-email");
  }

  // Creators-only launch: a manager account keeps working, but has no
  // workspace to open yet. Before the onboarding redirect, so a manager who
  // never finished onboarding is not sent to a form they cannot complete.
  if (session.user.role === "talent_manager" && !TALENT_MANAGERS_ENABLED) {
    return <ManagerComingSoon />;
  }

  if (!session.user.hasCompletedOnboarding) {
    redirect("/onboarding");
  }

  return (
    <div className="flex min-h-screen flex-col bg-n-canvas">
      <Header />
      <WorkspaceShell role={session.user.role}>{children}</WorkspaceShell>
      <Footer />
    </div>
  );
}
