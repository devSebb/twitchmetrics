import type { Metadata } from "next";
import { talentManagerMetadata } from "@/lib/features";
import RosterPage from "../../(talent-manager)/roster/page";

export const metadata: Metadata = talentManagerMetadata({
  title: "Dashboard Roster",
  robots: { index: false, follow: false },
});

export default RosterPage;
