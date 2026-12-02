import { describe, expect, it, vi } from "vitest";

// The connect flow itself is covered against a real database in
// claiming.integration.test.ts (`pnpm test:claiming`).
vi.mock("@twitchmetrics/database", () => ({ prisma: {}, Prisma: {} }));
vi.mock("@/inngest/client", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/lib/encryption", () => ({ encryptToken: vi.fn() }));
vi.mock("./identity/merge", () => ({
  ClaimLockedError: class extends Error {},
  mergeProfiles: vi.fn(),
}));
vi.mock("./platform-identity", () => ({
  PROVIDER_PLATFORM: {},
  resolveLoginIdentity: vi.fn(),
}));
vi.mock("./ownership", () => ({
  OwnershipError: class extends Error {},
  ensureStarterProfile: vi.fn(),
  isStarterProfile: vi.fn(),
  isStreamingPlatform: vi.fn(),
  moveManagerAccess: vi.fn(),
  takeOwnership: vi.fn(),
}));
vi.mock("./ownership-conflicts", () => ({ openOwnershipConflict: vi.fn() }));

import { parseOAuthScopes } from "./platform-connection";

describe("parseOAuthScopes", () => {
  it("parses space-separated OAuth scopes", () => {
    expect(parseOAuthScopes("openid email profile")).toEqual([
      "openid",
      "email",
      "profile",
    ]);
  });

  it("parses TikTok comma-separated OAuth scopes", () => {
    expect(
      parseOAuthScopes("user.info.basic,user.info.profile,video.list"),
    ).toEqual(["user.info.basic", "user.info.profile", "video.list"]);
  });

  it("ignores repeated delimiters and blank values", () => {
    expect(parseOAuthScopes(" user.info.basic,  video.list ")).toEqual([
      "user.info.basic",
      "video.list",
    ]);
  });
});
