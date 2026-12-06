/**
 * Profile merge / unmerge — the reversible core of cross-platform identity.
 *
 * When two solo profiles are judged the same creator, one is chosen canonical
 * and the other is folded into it: its PlatformAccounts and StreamHatchet
 * facts/rollups move to the canonical profile, and the absorbed profile becomes
 * a redirect stub (`mergedIntoId` set, `listed = false`). The slug is kept so
 * old links permanently redirect to the canonical profile.
 *
 * Scope of what moves is deliberately narrow — PlatformAccounts + SH catalog
 * data (StreamSessionFact / ChannelDailyRollup / ChannelGameDailyRollup), all
 * keyed by `platformUserId` — so the operation is precise and fully reversible.
 * A profile's own tracked history (MetricSnapshot / growth / clips / analytics)
 * stays put; absorbed profiles are unclaimed SH stubs that have none.
 *
 * Same-platform collisions: (creatorProfileId, platform) is unique, so when the
 * canonical already has an account on the absorbed profile's platform (a second
 * Twitch channel, a VOD channel, …) that PlatformAccount cannot move and stays
 * on the stub. Its StreamHatchet facts/rollups DO still move to the canonical —
 * otherwise that channel's whole stream history becomes unreachable (nothing
 * reads through `mergedFrom`). The stub-owned account is resolved to the
 * canonical by `canonicalProfileId()` wherever identity matters (S3 import,
 * catalog backfill).
 *
 * Claim-lock: a claimed/owned profile is never folded into another (it can only
 * be the canonical survivor). Auto-merge callers must respect this.
 */

import { Prisma, prisma, type Platform } from "@twitchmetrics/database";
import { recomputeCreatorRollupsForProfiles } from "@twitchmetrics/core/rollups";
import { listedAfterMerge } from "../creator-visibility";

// Local logger (no `@/` alias) so this service is importable from both the
// Next.js app and the standalone identity worker.
const formatLog = (data: Record<string, unknown>, message: string) =>
  `[identity-merge] ${message} ${JSON.stringify(data, (_k, v) =>
    typeof v === "bigint" ? v.toString() : v,
  )}`;

const log = {
  info: (data: Record<string, unknown>, message: string) =>
    console.info(formatLog(data, message)),
  warn: (data: Record<string, unknown>, message: string) =>
    console.warn(formatLog(data, message)),
};
const SOURCE = "streamhatchet";

// A merge/unmerge moves a profile's full StreamHatchet history (StreamSessionFact
// + both rollups) inside one transaction. For a high-volume creator that can take
// well over Prisma's default 5s interactive-transaction timeout, so give it room;
// otherwise the transaction expires mid-way and the whole merge rolls back.
const MERGE_TX_OPTIONS = { timeout: 120_000, maxWait: 15_000 };

export class ClaimLockedError extends Error {
  constructor(profileId: string) {
    super(`Profile ${profileId} is claimed and cannot be absorbed by a merge`);
    this.name = "ClaimLockedError";
  }
}

export class MergeStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeStateError";
  }
}

type ProfileForMerge = {
  id: string;
  state: string;
  userId: string | null;
  totalFollowers: bigint;
  lastStreamAt: Date | null;
  listed: boolean;
  mergedIntoId: string | null;
  platformAccounts: {
    id: string;
    platform: Platform;
    platformUserId: string;
    followerCount: bigint | null;
    subscriberCount: bigint | null;
    discoverySource: string | null;
  }[];
};

const PROFILE_SELECT = {
  id: true,
  state: true,
  userId: true,
  totalFollowers: true,
  lastStreamAt: true,
  listed: true,
  mergedIntoId: true,
  platformAccounts: {
    select: {
      id: true,
      platform: true,
      platformUserId: true,
      followerCount: true,
      subscriberCount: true,
      discoverySource: true,
    },
  },
} as const;

export function isClaimLocked(p: {
  state: string;
  userId: string | null;
}): boolean {
  return p.state === "claimed" || p.state === "premium" || p.userId !== null;
}

/** SH partition names that map to a given PlatformAccount platform enum. */
function shPlatformsFor(platform: Platform): string[] {
  if (platform === "youtube") return ["yt", "ytg"];
  if (platform === "twitch") return ["twitch"];
  if (platform === "kick") return ["kick"];
  return [];
}

/**
 * Best available audience-size evidence for a profile: the larger of its
 * aggregate `totalFollowers` and its biggest tracked (non link-only) account.
 *
 * `totalFollowers` alone is not enough: StreamHatchet-born profiles carried 0
 * until the first follower refresh, so a 51-follower API-born VOD channel used
 * to beat a 5.9M-follower SH-born main channel and become the public identity
 * (the "IShowSpeed page titled Kassan247" bug). Looking at the accounts
 * themselves makes the pick robust to a stale aggregate.
 */
export function followerEvidence(p: ProfileForMerge): bigint {
  let best = p.totalFollowers;
  for (const account of p.platformAccounts) {
    if (account.discoverySource) continue;
    const count = account.followerCount ?? account.subscriberCount ?? 0n;
    if (count > best) best = count;
  }
  return best;
}

/**
 * Pick which of two profiles survives as canonical: claimed beats unclaimed,
 * then stronger follower evidence, then more recent activity, then stable id
 * order.
 */
export function pickCanonical(
  a: ProfileForMerge,
  b: ProfileForMerge,
): { canonical: ProfileForMerge; other: ProfileForMerge } {
  const aLocked = isClaimLocked(a);
  const bLocked = isClaimLocked(b);
  if (aLocked !== bLocked) {
    return aLocked ? { canonical: a, other: b } : { canonical: b, other: a };
  }
  const aEvidence = followerEvidence(a);
  const bEvidence = followerEvidence(b);
  if (aEvidence !== bEvidence) {
    return aEvidence > bEvidence
      ? { canonical: a, other: b }
      : { canonical: b, other: a };
  }
  const aLast = a.lastStreamAt?.getTime() ?? 0;
  const bLast = b.lastStreamAt?.getTime() ?? 0;
  if (aLast !== bLast) {
    return aLast > bLast
      ? { canonical: a, other: b }
      : { canonical: b, other: a };
  }
  return a.id < b.id ? { canonical: a, other: b } : { canonical: b, other: a };
}

/**
 * Re-point every StreamHatchet fact/rollup row of one platform channel to a
 * profile. Shared by merge, unmerge and the stranding repair worker so the
 * "what counts as SH history" definition lives in one place.
 */
export async function moveShHistoryForAccount(
  tx: Prisma.TransactionClient,
  account: { platform: Platform; platformUserId: string },
  toProfileId: string,
): Promise<{ sessions: number; rollups: number; gameRollups: number }> {
  const shPlatforms = shPlatformsFor(account.platform);
  if (shPlatforms.length === 0) {
    return { sessions: 0, rollups: 0, gameRollups: 0 };
  }
  const factWhere = {
    source: SOURCE,
    platform: { in: shPlatforms },
    platformUserId: account.platformUserId,
  };
  const [sessions, rollups, gameRollups] = await Promise.all([
    tx.streamSessionFact.updateMany({
      where: factWhere,
      data: { creatorProfileId: toProfileId },
    }),
    tx.channelDailyRollup.updateMany({
      where: factWhere,
      data: { creatorProfileId: toProfileId },
    }),
    tx.channelGameDailyRollup.updateMany({
      where: factWhere,
      data: { creatorProfileId: toProfileId },
    }),
  ]);
  return {
    sessions: sessions.count,
    rollups: rollups.count,
    gameRollups: gameRollups.count,
  };
}

/**
 * Re-point every StreamHatchet fact/rollup row still owned by the given
 * profiles to another profile, whatever channel id it carries.
 *
 * `moveShHistoryForAccount` matches by channel id, which misses rows the
 * import attached by username (Kick facts can carry a different id than the
 * account, e.g. "1404642sh"): the 2026-12-01 merges left 261 such rollup days
 * on 20 stubs. A merged stub owns no history by definition, so a merge sweeps
 * whatever is left on it.
 */
export async function moveShHistoryForProfiles(
  tx: Prisma.TransactionClient,
  fromProfileIds: string[],
  toProfileId: string,
): Promise<{ sessions: number; rollups: number; gameRollups: number }> {
  if (fromProfileIds.length === 0) {
    return { sessions: 0, rollups: 0, gameRollups: 0 };
  }
  const where = { source: SOURCE, creatorProfileId: { in: fromProfileIds } };
  const data = { creatorProfileId: toProfileId };
  const [sessions, rollups, gameRollups] = await Promise.all([
    tx.streamSessionFact.updateMany({ where, data }),
    tx.channelDailyRollup.updateMany({ where, data }),
    tx.channelGameDailyRollup.updateMany({ where, data }),
  ]);
  return {
    sessions: sessions.count,
    rollups: rollups.count,
    gameRollups: gameRollups.count,
  };
}

/**
 * Rebuild CreatorDailyRollup for profiles whose SH history just moved.
 *
 * Best-effort by design: the merge itself has already committed, and a failed
 * rebuild only leaves stale merged days that the next scheduled rollup pass
 * corrects. It also keeps merges working before the Phase C migration lands,
 * when the table does not exist yet.
 */
async function recomputeMergedCreatorDays(profileIds: string[]): Promise<void> {
  try {
    const range = await prisma.streamSessionFact.aggregate({
      where: { source: SOURCE, creatorProfileId: { in: profileIds } },
      _min: { streamBeginsAt: true },
      _max: { streamEndsAt: true },
    });
    const from = range._min.streamBeginsAt;
    const to = range._max.streamEndsAt;
    if (!from || !to) return;

    const result = await recomputeCreatorRollupsForProfiles(prisma, {
      source: SOURCE,
      profileIds,
      from,
      to,
    });
    log.info({ profileIds, ...result }, "Rebuilt creator daily rollups");
  } catch (err) {
    log.warn(
      { profileIds, err: err instanceof Error ? err.message : String(err) },
      "Creator daily rollup rebuild failed after history move",
    );
  }
}

export type MergeParams = {
  canonicalId: string;
  otherId: string;
  signal: "contact_id" | "admin" | "oauth" | "bio_link" | "handle_match";
  confidence: number;
  decidedBy: string;
  evidence?: Record<string, unknown>;
  /** Allow absorbing a claim-locked profile (admin override only). */
  force?: boolean;
};

export type MergeResult = {
  merged: boolean;
  identityLinkId: string;
  canonicalId: string;
  otherId: string;
  movedAccounts: number;
  movedStreamSessions: number;
  movedChannelRollups: number;
  movedChannelGameRollups: number;
  notMovedAccounts: string[];
};

export async function mergeProfiles(params: MergeParams): Promise<MergeResult> {
  if (params.canonicalId === params.otherId) {
    throw new MergeStateError("Cannot merge a profile into itself");
  }

  const [canonical, other] = await Promise.all([
    prisma.creatorProfile.findUnique({
      where: { id: params.canonicalId },
      select: PROFILE_SELECT,
    }),
    prisma.creatorProfile.findUnique({
      where: { id: params.otherId },
      select: PROFILE_SELECT,
    }),
  ]);

  if (!canonical || !other) {
    throw new MergeStateError("One or both profiles not found");
  }
  if (canonical.mergedIntoId) {
    throw new MergeStateError(
      `Canonical ${canonical.id} is itself merged into ${canonical.mergedIntoId}`,
    );
  }
  if (other.mergedIntoId) {
    // Already merged (idempotent no-op if into the same canonical).
    if (other.mergedIntoId === canonical.id) {
      const link = await prisma.identityLink.findFirst({
        where: {
          canonicalProfileId: canonical.id,
          otherProfileId: other.id,
          status: "merged",
        },
        select: { id: true },
      });
      return {
        merged: false,
        identityLinkId: link?.id ?? "",
        canonicalId: canonical.id,
        otherId: other.id,
        movedAccounts: 0,
        movedStreamSessions: 0,
        movedChannelRollups: 0,
        movedChannelGameRollups: 0,
        notMovedAccounts: [],
      };
    }
    throw new MergeStateError(
      `Other ${other.id} is already merged into ${other.mergedIntoId}`,
    );
  }
  if (isClaimLocked(other) && !params.force) {
    throw new ClaimLockedError(other.id);
  }

  // Only move accounts on platforms the canonical does not already occupy
  // (the (creatorProfileId, platform) unique would otherwise collide).
  const canonicalPlatforms = new Set(
    canonical.platformAccounts.map((a) => a.platform),
  );
  const movable = other.platformAccounts.filter(
    (a) => !canonicalPlatforms.has(a.platform),
  );
  const notMoved = other.platformAccounts.filter((a) =>
    canonicalPlatforms.has(a.platform),
  );

  let movedStreamSessions = 0;
  let movedChannelRollups = 0;
  let movedChannelGameRollups = 0;
  let olderStubIds: string[] = [];

  await prisma.$transaction(async (tx) => {
    for (const account of movable) {
      await tx.platformAccount.update({
        where: { id: account.id },
        data: { creatorProfileId: canonical.id },
      });
      const moved = await moveShHistoryForAccount(tx, account, canonical.id);
      movedStreamSessions += moved.sessions;
      movedChannelRollups += moved.rollups;
      movedChannelGameRollups += moved.gameRollups;
    }

    // Same-platform collision: the account stays on the stub, but its stream
    // history still belongs to the canonical creator (see header comment).
    for (const account of notMoved) {
      const moved = await moveShHistoryForAccount(tx, account, canonical.id);
      movedStreamSessions += moved.sessions;
      movedChannelRollups += moved.rollups;
      movedChannelGameRollups += moved.gameRollups;
    }

    // Profiles merged into `other` earlier follow it to the canonical, so a
    // stub always points at a live profile (one hop). Left pointing at
    // `other`, their accounts resolved to `other` — itself a stub — and every
    // daily import attached their streams to it, off the creator page (88
    // such chains from the 2026-12-01 merges; vulpixie lost 201 streams).
    const olderStubs = await tx.creatorProfile.findMany({
      where: { mergedIntoId: other.id },
      select: { id: true },
    });
    olderStubIds = olderStubs.map((s) => s.id);
    if (olderStubIds.length > 0) {
      await tx.creatorProfile.updateMany({
        where: { id: { in: olderStubIds } },
        data: { mergedIntoId: canonical.id },
      });
    }
    // Whatever history is still on `other` or its older stubs (rows matched
    // by username, the older stubs' channels) belongs to the canonical too.
    const swept = await moveShHistoryForProfiles(
      tx,
      [other.id, ...olderStubIds],
      canonical.id,
    );
    movedStreamSessions += swept.sessions;
    movedChannelRollups += swept.rollups;
    movedChannelGameRollups += swept.gameRollups;

    await tx.creatorProfile.update({
      where: { id: other.id },
      data: { mergedIntoId: canonical.id, listed: false },
    });
    await tx.creatorProfile.update({
      where: { id: canonical.id },
      data: {
        listed: listedAfterMerge(canonical.listed, other.listed),
        updatedAt: new Date(),
      },
    });

    await tx.identityLink.upsert({
      where: {
        canonicalProfileId_otherProfileId_signal: {
          canonicalProfileId: canonical.id,
          otherProfileId: other.id,
          signal: params.signal,
        },
      },
      create: {
        canonicalProfileId: canonical.id,
        otherProfileId: other.id,
        signal: params.signal,
        confidence: params.confidence,
        status: "merged",
        decidedAt: new Date(),
        decidedBy: params.decidedBy,
        ...(params.evidence
          ? { evidence: params.evidence as Prisma.InputJsonValue }
          : {}),
        reversal: {
          movedAccountIds: movable.map((a) => a.id),
          notMovedAccountIds: notMoved.map((a) => a.id),
          otherPriorListed: other.listed,
          repointedStubIds: olderStubIds,
        },
      },
      update: {
        confidence: params.confidence,
        status: "merged",
        decidedAt: new Date(),
        decidedBy: params.decidedBy,
        ...(params.evidence
          ? { evidence: params.evidence as Prisma.InputJsonValue }
          : {}),
        reversal: {
          movedAccountIds: movable.map((a) => a.id),
          notMovedAccountIds: notMoved.map((a) => a.id),
          otherPriorListed: other.listed,
          repointedStubIds: olderStubIds,
        },
      },
    });
  }, MERGE_TX_OPTIONS);

  const link = await prisma.identityLink.findUnique({
    where: {
      canonicalProfileId_otherProfileId_signal: {
        canonicalProfileId: canonical.id,
        otherProfileId: other.id,
        signal: params.signal,
      },
    },
    select: { id: true },
  });

  // Outside the transaction: moving history invalidates both profiles' merged
  // days (the stub keeps rows for facts it no longer owns, the canonical is
  // missing the ones it gained).
  if (movedStreamSessions > 0) {
    await recomputeMergedCreatorDays([canonical.id, other.id, ...olderStubIds]);
  }

  log.info(
    {
      canonicalId: canonical.id,
      otherId: other.id,
      signal: params.signal,
      movedAccounts: movable.length,
      movedStreamSessions,
    },
    "Merged profile",
  );

  return {
    merged: true,
    identityLinkId: link?.id ?? "",
    canonicalId: canonical.id,
    otherId: other.id,
    movedAccounts: movable.length,
    movedStreamSessions,
    movedChannelRollups,
    movedChannelGameRollups,
    notMovedAccounts: notMoved.map((a) => a.id),
  };
}

/** Reverse a merge: move the absorbed accounts + SH facts/rollups back. */
export async function unmergeProfiles(identityLinkId: string): Promise<void> {
  const link = await prisma.identityLink.findUnique({
    where: { id: identityLinkId },
    select: {
      id: true,
      canonicalProfileId: true,
      otherProfileId: true,
      status: true,
      reversal: true,
    },
  });
  if (!link) throw new MergeStateError("IdentityLink not found");
  if (link.status !== "merged") {
    throw new MergeStateError(`IdentityLink ${identityLinkId} is not merged`);
  }

  const reversal = (link.reversal ?? {}) as {
    movedAccountIds?: string[];
    notMovedAccountIds?: string[];
    otherPriorListed?: boolean;
    repointedStubIds?: string[];
  };
  const movedAccountIds = reversal.movedAccountIds ?? [];
  const notMovedAccountIds = reversal.notMovedAccountIds ?? [];
  // Stubs that pointed at the restored profile before the merge, and still
  // point where the merge sent them.
  const repointedStubs = await prisma.creatorProfile.findMany({
    where: {
      id: { in: reversal.repointedStubIds ?? [] },
      mergedIntoId: link.canonicalProfileId,
    },
    select: { id: true },
  });
  const repointedStubIds = repointedStubs.map((s) => s.id);

  const [movedAccounts, notMovedAccounts, repointedStubAccounts] =
    await Promise.all([
      prisma.platformAccount.findMany({
        where: { id: { in: movedAccountIds } },
        select: { id: true, platform: true, platformUserId: true },
      }),
      prisma.platformAccount.findMany({
        where: { id: { in: notMovedAccountIds } },
        select: { id: true, platform: true, platformUserId: true },
      }),
      prisma.platformAccount.findMany({
        where: { creatorProfileId: { in: repointedStubIds } },
        select: { id: true, platform: true, platformUserId: true },
      }),
    ]);

  await prisma.$transaction(async (tx) => {
    for (const account of movedAccounts) {
      await tx.platformAccount.update({
        where: { id: account.id },
        data: { creatorProfileId: link.otherProfileId },
      });
      await moveShHistoryForAccount(tx, account, link.otherProfileId);
    }
    // Accounts that never left the stub still had their SH history folded into
    // the canonical — give it back too.
    for (const account of notMovedAccounts) {
      await moveShHistoryForAccount(tx, account, link.otherProfileId);
    }
    // The restored profile's own earlier stubs go back to it, history too.
    if (repointedStubIds.length > 0) {
      await tx.creatorProfile.updateMany({
        where: { id: { in: repointedStubIds } },
        data: { mergedIntoId: link.otherProfileId },
      });
      for (const account of repointedStubAccounts) {
        await moveShHistoryForAccount(tx, account, link.otherProfileId);
      }
    }

    await tx.creatorProfile.update({
      where: { id: link.otherProfileId },
      data: {
        mergedIntoId: null,
        listed: reversal.otherPriorListed ?? false,
      },
    });
    await tx.identityLink.update({
      where: { id: link.id },
      data: { status: "rejected", decidedAt: new Date() },
    });
  }, MERGE_TX_OPTIONS);

  // History moved back to the restored profile: both sides' merged days are
  // stale for exactly the same reason as in mergeProfiles.
  await recomputeMergedCreatorDays([
    link.canonicalProfileId,
    link.otherProfileId,
  ]);

  log.info(
    { identityLinkId, otherId: link.otherProfileId },
    "Unmerged profile",
  );
}
