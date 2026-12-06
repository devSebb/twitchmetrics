import { describe, expect, it } from "vitest";
import {
  planHandleUpdates,
  planSweepBatch,
  type SweepAccount,
} from "./subscriber-sweep";

const account = (id: string, followerCount: bigint | null): SweepAccount => ({
  id,
  creatorProfileId: `creator-${id}`,
  platformUserId: `UC${id}`,
  followerCount,
});

describe("planSweepBatch", () => {
  it("sorts a batch into changed, unchanged, hidden and not found", () => {
    const stale = account("a", 656_000n); // Maher Roblox, QA 2026-11-24
    const same = account("b", 14_400n);
    const hidden = account("c", 500n);
    const gone = account("d", 900n);
    const neverCounted = account("e", null);

    const plan = planSweepBatch(
      [stale, same, hidden, gone, neverCounted],
      new Map([
        ["UCa", { subscriberCount: 954_000n, hidden: false }],
        ["UCb", { subscriberCount: 14_400n, hidden: false }],
        ["UCc", { subscriberCount: null, hidden: true }],
        ["UCe", { subscriberCount: 12n, hidden: false }],
      ]),
    );

    expect(plan.changed).toEqual([
      { account: stale, count: 954_000n },
      { account: neverCounted, count: 12n },
    ]);
    expect(plan.unchanged).toEqual([same]);
    expect(plan.hidden).toEqual([hidden]);
    expect(plan.notFound).toEqual([gone]);
  });

  it("treats a missing count as hidden, not as zero", () => {
    const plan = planSweepBatch(
      [account("a", 100n)],
      new Map([["UCa", { subscriberCount: null, hidden: false }]]),
    );
    expect(plan.changed).toEqual([]);
    expect(plan.hidden).toHaveLength(1);
  });
});

describe("planHandleUpdates", () => {
  const channelId = "UC8Qwnts13zIh2EYUCau6m3w"; // one-n-only-tv, 2026-12-06
  const linked = (platformUsername: string): SweepAccount => ({
    id: "a",
    creatorProfileId: "creator-a",
    platformUserId: channelId,
    platformUsername,
    followerCount: 156_000n,
  });
  const seen = (handle: string | null) =>
    new Map([
      [channelId, { subscriberCount: 392_000n, hidden: false, handle }],
    ]);

  it("replaces a stored channel id with the @handle YouTube returns", () => {
    const account = linked(channelId);
    expect(planHandleUpdates([account], seen("@onenonly"))).toEqual([
      { account, handle: "@onenonly" },
    ]);
  });

  it("never replaces a stored handle", () => {
    expect(planHandleUpdates([linked("@older")], seen("@newer"))).toEqual([]);
  });

  it("skips channels without a handle or not returned", () => {
    expect(planHandleUpdates([linked(channelId)], seen(null))).toEqual([]);
    expect(planHandleUpdates([linked(channelId)], seen("legacyname"))).toEqual(
      [],
    );
    expect(planHandleUpdates([linked(channelId)], new Map())).toEqual([]);
  });
});
