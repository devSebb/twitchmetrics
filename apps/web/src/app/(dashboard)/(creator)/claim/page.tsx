import { ClaimFlow, ClaimSearchBar, MyClaimsHistory } from "@/components/claim";
import { prisma } from "@twitchmetrics/database";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Claim Profile",
  robots: { index: false, follow: false },
};

type ClaimPageProps = {
  searchParams: Promise<{
    profile?: string;
    returned?: string;
    rosterInvite?: string;
  }>;
};

export default async function ClaimProfilePage({
  searchParams,
}: ClaimPageProps) {
  const params = await searchParams;
  const profileId = params.profile;
  const returnedFromPlatform = params.returned === "1";
  const rosterInvite = params.rosterInvite;

  if (!profileId) {
    return (
      <div className="mx-auto max-w-3xl space-y-8 px-4 py-8 sm:px-6">
        <div>
          <h1 className="text-4xl font-extrabold tracking-tight text-n-ink">
            Claim Your Profile
          </h1>
          <p className="mt-2 text-sm text-n-slate">
            Search for your creator profile, confirm it&apos;s yours, and unlock
            analytics and creator tools.
          </p>
        </div>
        <ClaimSearchBar />
        <MyClaimsHistory />
      </div>
    );
  }

  const profile = await prisma.creatorProfile.findUnique({
    where: { id: profileId },
    select: {
      id: true,
      displayName: true,
      avatarUrl: true,
      slug: true,
      primaryPlatform: true,
      totalFollowers: true,
    },
  });

  if (!profile) {
    return (
      <div className="mx-auto max-w-3xl space-y-8 px-4 py-8 sm:px-6">
        <div className="rounded-xl border border-n-line bg-white p-6">
          <h1 className="text-2xl font-bold text-n-ink">Claim Your Profile</h1>
          <p className="mt-2 text-sm text-n-error">
            Profile not found. It may have been removed or the link is invalid.
          </p>
        </div>
        <ClaimSearchBar />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 py-8 sm:px-6">
      <h1 className="text-4xl font-extrabold tracking-tight text-n-ink">
        Claim Your Profile
      </h1>
      <ClaimFlow
        profile={{
          id: profile.id,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          slug: profile.slug,
          primaryPlatform: profile.primaryPlatform,
          totalFollowers: profile.totalFollowers.toString(),
        }}
        returnedFromPlatform={returnedFromPlatform}
        {...(rosterInvite !== undefined ? { rosterInvite } : {})}
      />
    </div>
  );
}
