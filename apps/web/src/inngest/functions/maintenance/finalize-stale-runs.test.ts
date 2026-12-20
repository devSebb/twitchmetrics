import { describe, expect, it } from "vitest";
import { LEASE_TTL_MS } from "@/server/services/streamhatchet/run-lease";
import { runsToFinalize } from "./finalize-stale-runs";

const NOW = new Date("2026-12-19T06:40:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const leaseUntil = (at: Date) => ({ leaseExpiresAt: at.toISOString() });

describe("runsToFinalize", () => {
  it("leaves a run started over 24 h ago alone while its lease is live", () => {
    const leased = {
      id: "leased",
      startedAt: hoursAgo(30),
      metadata: leaseUntil(new Date(NOW.getTime() + LEASE_TTL_MS)),
    };
    expect(runsToFinalize([leased], NOW)).toEqual([]);
  });

  it("finalizes a run over 24 h old whose lease expired, or that has none", () => {
    const expired = {
      id: "expired",
      startedAt: hoursAgo(30),
      metadata: leaseUntil(hoursAgo(1)),
    };
    const noLease = { id: "plain", startedAt: hoursAgo(25), metadata: null };
    const other = {
      id: "other",
      startedAt: hoursAgo(25),
      metadata: { rows: 12 },
    };
    expect(runsToFinalize([expired, noLease, other], NOW)).toEqual([
      "expired",
      "plain",
      "other",
    ]);
  });

  it("finalizes a run over 24 h old whose stored lease no run could have written", () => {
    const forever = {
      id: "forever",
      startedAt: hoursAgo(30),
      metadata: { leaseExpiresAt: "9999-12-31T00:00:00.000Z" },
    };
    expect(runsToFinalize([forever], NOW)).toEqual(["forever"]);
  });

  it("leaves runs under 24 h old alone, lease or not", () => {
    const young = { id: "young", startedAt: hoursAgo(23), metadata: null };
    const expired = {
      id: "expired",
      startedAt: hoursAgo(23),
      metadata: leaseUntil(hoursAgo(1)),
    };
    expect(runsToFinalize([young, expired], NOW)).toEqual([]);
  });
});
