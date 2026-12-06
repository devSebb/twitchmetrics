/**
 * Undo merges made by `streamhatchet-ingest-social-profiles --merge-split-contacts`,
 * from the backup file that run wrote.
 *
 * WHY. The contact merge (one creator = one page, as in Stream Hatchet BI)
 * merged 5,386 pairs on 2026-12-06. Its guards judge names, and a pair can
 * still turn out to be two people: during that run 1,053 profiles were being
 * renamed to their contact's name, which let three pairs with unrelated
 * handles through (JORGITOO_TV / STOCK___XY). This puts chosen pairs back.
 *
 * Per pair (newest merge first): unmergeProfiles(identityLinkId) moves the
 * accounts and stream history back; the 7/30/90-day and ranking rows the run
 * moved to the survivor go back to the restored profile; once every pair of
 * a survivor is undone, its listed flag and "last streamed" return to their
 * value before the run. Header totals of both are recomputed. Creator rows the
 * run deleted from ShLiveMetric are not put back: the next daily import
 * rebuilds that table.
 *
 * Dry run by default (prints what it would undo).
 *
 * Usage:
 *   npx tsx --env-file=apps/web/.env.local workers/undo-split-contact-merges.ts \
 *     --backup <split-contacts-backup.json> --contact-ids 1,2,3 [--write]
 *   ... --other-slugs a,b        (pick pairs by the absorbed profile's slug)
 */
import { readFileSync } from "node:fs";
import { Prisma, prisma } from "@twitchmetrics/database";
import { recomputeCreatorAggregatesMany } from "@twitchmetrics/core/creator-aggregates";
import { unmergeProfiles } from "../apps/web/src/server/services/identity/merge";

const args = process.argv.slice(2);
const argValue = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

type Backup = {
  profilesBefore: {
    id: string;
    listed: boolean;
    lastStreamAt: string | null;
    isActiveLast30d: boolean;
  }[];
  merges: {
    contactId: number;
    canonicalId: string;
    canonicalSlug: string;
    otherId: string;
    otherSlug: string;
    identityLinkId: string;
    merged: boolean;
  }[];
  liveMetricMoved: { id: string; from: string; to: string }[];
  rankingMoved: { id: string; from: string; to: string }[];
};

function log(msg: string, data?: unknown) {
  console.info(
    `[${new Date().toISOString()}] [undo-split-merges] ${msg}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`,
  );
}

async function main() {
  const backupPath = argValue("--backup");
  if (!backupPath) throw new Error("--backup <file> is required");
  const write = args.includes("--write");
  const contactIds = new Set(list(argValue("--contact-ids")).map(Number));
  const otherSlugs = new Set(list(argValue("--other-slugs")));
  if (contactIds.size === 0 && otherSlugs.size === 0) {
    throw new Error("pass --contact-ids and/or --other-slugs");
  }
  const backup = JSON.parse(readFileSync(backupPath, "utf8")) as Backup;
  const pairs = backup.merges
    .filter(
      (m) =>
        m.merged &&
        m.identityLinkId &&
        (contactIds.has(Number(m.contactId)) || otherSlugs.has(m.otherSlug)),
    )
    .reverse();
  log("Pairs to undo", {
    write,
    pairs: pairs.map((p) => `${p.contactId} ${p.canonicalSlug} <- ${p.otherSlug}`),
  });
  if (!write) {
    log("Dry run — pass --write to apply.");
    return;
  }

  for (const pair of pairs) {
    const link = await prisma.identityLink.findUnique({
      where: { id: pair.identityLinkId },
      select: { status: true },
    });
    if (link?.status !== "merged") {
      log("Not merged any more, skipped", { link: pair.identityLinkId });
      continue;
    }
    await unmergeProfiles(pair.identityLinkId);

    const back = (rows: { id: string; from: string; to: string }[]) =>
      rows
        .filter((r) => r.from === pair.otherId && r.to === pair.canonicalId)
        .map((r) => r.id);
    const metricIds = back(backup.liveMetricMoved);
    if (metricIds.length > 0) {
      await prisma.shLiveMetric.updateMany({
        where: { id: { in: metricIds }, creatorProfileId: pair.canonicalId },
        data: { creatorProfileId: pair.otherId },
      });
    }
    const rankingIds = back(backup.rankingMoved);
    if (rankingIds.length > 0) {
      await prisma.rankingEntry.updateMany({
        where: { id: { in: rankingIds }, creatorProfileId: pair.canonicalId },
        data: { creatorProfileId: pair.otherId },
      });
    }

    // The survivor's own flags, once nothing it absorbed in that run is left.
    const stillMerged = await prisma.identityLink.count({
      where: {
        canonicalProfileId: pair.canonicalId,
        status: "merged",
        id: {
          in: backup.merges
            .filter((m) => m.canonicalId === pair.canonicalId)
            .map((m) => m.identityLinkId),
        },
      },
    });
    const before = backup.profilesBefore.find(
      (p) => p.id === pair.canonicalId,
    );
    if (stillMerged === 0 && before) {
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "CreatorProfile"
        SET listed = ${before.listed},
            "lastStreamAt" = ${before.lastStreamAt ? new Date(before.lastStreamAt) : null},
            "isActiveLast30d" = ${before.isActiveLast30d}
        WHERE id = ${pair.canonicalId}::uuid`);
    }
    await recomputeCreatorAggregatesMany([pair.canonicalId, pair.otherId]);
    log("Undone", {
      contactId: pair.contactId,
      canonical: pair.canonicalSlug,
      restored: pair.otherSlug,
      liveMetricRows: metricIds.length,
      rankingRows: rankingIds.length,
      survivorFlagsRestored: stillMerged === 0 && Boolean(before),
    });
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
