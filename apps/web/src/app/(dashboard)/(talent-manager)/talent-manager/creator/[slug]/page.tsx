import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { TALENT_MANAGERS_ENABLED, talentManagerMetadata } from "@/lib/features";
import { prisma } from "@twitchmetrics/database";
import { getSession } from "@/server/auth-cache";
import { serializeBigInt } from "@/app/api/_lib/serialize";
import { CreatorDetailView } from "@/components/manager/CreatorDetailView";
import { ROSTER_ACTIVE_FILTER } from "@/server/services/roster-access";
import { getLatestTimestamp } from "@/lib/metric-freshness";
import type { Platform } from "@twitchmetrics/database";
import { platformFollowerCount } from "@/lib/platform-follower-count";

type PageProps = {
  params: Promise<{ slug: string }>;
};

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { slug } = await params;
  return talentManagerMetadata({
    title: `Manage ${slug}`,
    robots: { index: false, follow: false },
  });
}

export default async function TalentManagerCreatorPage({ params }: PageProps) {
  if (!TALENT_MANAGERS_ENABLED) notFound();
  const session = await getSession();
  if (!session?.user?.id) redirect("/login");
  if (session.user.role !== "talent_manager") redirect("/dashboard");

  const { slug } = await params;

  const profile = await prisma.creatorProfile.findUnique({
    where: { slug },
    include: {
      platformAccounts: {
        select: {
          platform: true,
          platformUsername: true,
          followerCount: true,
          otherChannelsFollowerCount: true,
          lastSyncedAt: true,
        },
      },
      growthRollups: {
        orderBy: { computedAt: "desc" },
        select: {
          platform: true,
          delta7d: true,
          pct7d: true,
          trendDirection: true,
        },
      },
    },
  });

  if (!profile) notFound();

  // Verify the talent manager has ACTIVE access. Pending invites must not see
  // the private detail view; ROSTER_ACTIVE_FILTER enforces the dual invariant
  // (status === "active" && revokedAt === null).
  const access = await prisma.talentManagerAccess.findFirst({
    where: {
      managerId: session.user.id,
      creatorProfileId: profile.id,
      ...ROSTER_ACTIVE_FILTER,
    },
  });

  if (!access) notFound();

  const serialized = serializeBigInt(profile);
  const serializedAccounts = serialized.platformAccounts as {
    platform: Platform;
    platformUsername: string;
    followerCount: bigint | number | null;
    otherChannelsFollowerCount: bigint | number | null;
    lastSyncedAt: string | null;
  }[];
  const lastUpdatedAt = getLatestTimestamp(
    serializedAccounts.map((account) => account.lastSyncedAt),
  );

  const creatorData = {
    id: serialized.id as string,
    displayName: serialized.displayName as string,
    slug: serialized.slug as string,
    avatarUrl: serialized.avatarUrl as string | null,
    primaryPlatform: serialized.primaryPlatform as Platform | null,
    totalFollowers: String(serialized.totalFollowers),
    totalViews: String(serialized.totalViews),
    state: serialized.state as string,
    lastSnapshotAt: lastUpdatedAt ? lastUpdatedAt.toISOString() : null,
    platformAccounts: serializedAccounts.map((a) => ({
      platform: a.platform,
      platformUsername: a.platformUsername,
      followerCount: platformFollowerCount(a)?.toString() ?? "0",
    })),
    growthRollups: (
      serialized.growthRollups as {
        platform: Platform;
        delta7d: bigint | number | null;
        pct7d: number | null;
        trendDirection: string | null;
      }[]
    ).map((g) => ({
      platform: g.platform,
      delta7d: String(g.delta7d),
      pct7d: g.pct7d,
      trendDirection: g.trendDirection,
    })),
  };

  const permissionsData = {
    canViewAnalytics: access.canViewAnalytics,
    canEditProfile: access.canEditProfile,
    canExportData: access.canExportData,
    canManageBrands: access.canManageBrands,
  };

  return (
    <div className="mx-auto max-w-[1280px] px-4 py-6 sm:px-6">
      <CreatorDetailView
        creator={creatorData}
        permissions={permissionsData}
        grantedAt={access.grantedAt.toISOString()}
      />
    </div>
  );
}
