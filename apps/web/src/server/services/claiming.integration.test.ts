/**
 * Profile claiming, end to end against a real Postgres.
 *
 * These are the scenarios from PLAN-claiming.md §7. They run the real
 * services and routers; only the network is faked (platform APIs, email,
 * background jobs). Run with `pnpm test:claiming`, which creates a throwaway
 * local database. Skipped in the normal unit run.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const kickChannel = vi.fn();
const youtubeChannelId = vi.fn();
const sentEmails: { to: string; subject: string; text: string }[] = [];

vi.mock("@/inngest/client", () => ({
  inngest: { send: vi.fn(async () => ({ ids: [] })) },
}));
vi.mock("@/lib/encryption", () => ({
  encryptToken: vi.fn(async (token: string) => `enc:${token}`),
  decryptToken: vi.fn(async (token: string) => token.replace(/^enc:/, "")),
}));
vi.mock("@/lib/redis", () => ({
  redis: {},
  avatarUploadLimiter: { limit: async () => ({ success: true }) },
}));
vi.mock("@/server/adapters/kick", () => ({
  fetchKickChannelByUserToken: (token: string) => kickChannel(token),
}));
vi.mock("@/server/adapters/twitch", () => ({
  fetchUserDetailsByIds: async (ids: string[]) =>
    ids.map((id) => ({
      id,
      login: `twitch_${id}`,
      displayName: `Twitch_${id}`,
      avatarUrl: "",
      bio: "",
      viewCount: 0,
    })),
}));
vi.mock("./youtube-channel", () => ({
  getYouTubeChannelId: (token: string) => youtubeChannelId(token),
}));
vi.mock("./email", () => ({
  EMAIL_FROM: { noreply: "noreply@test", hello: "hello@test" },
  sendEmail: vi.fn(
    async (mail: { to: string; subject: string; text: string }) => {
      sentEmails.push(mail);
    },
  ),
}));

import { prisma } from "@twitchmetrics/database";
import { adminRouter } from "@/server/trpc/routers/admin";
import { authRouter } from "@/server/trpc/routers/auth";
import { claimRouter } from "@/server/trpc/routers/claim";
import { platformRouter } from "@/server/trpc/routers/platform";
import {
  confirmEmail,
  releaseUnconfirmedEmail,
  sendEmailVerification,
} from "./email-verification";
import { OwnershipError, takeOwnership } from "./ownership";
import { connectPlatform } from "./platform-connection";

const databaseUrl = process.env.DATABASE_URL ?? "";
const isLocalTestDb =
  process.env.CLAIMING_TEST === "1" &&
  /@(localhost|127\.0\.0\.1)[:/]/.test(databaseUrl);

type Role = "creator" | "talent_manager" | "admin";
type Plat = "twitch" | "youtube" | "kick" | "x";

let seq = 0;
const uid = () => `${Date.now()}${seq++}`;

/* ------------------------------ helpers ------------------------------ */

/** An account as Auth.js creates it for a platform sign-up. */
async function platformSignUp(email?: string) {
  return prisma.user.create({
    data: {
      email: email ?? `p${uid()}@test.local`,
      name: "Platform Person",
      emailVerified: new Date(),
    },
  });
}

async function onboardedUser(role: Role, opts: { password?: boolean } = {}) {
  const user = await prisma.user.create({
    data: {
      email: `u${uid()}@test.local`,
      name: "Some User",
      role,
      roleSelectedAt: new Date(),
      emailVerified: new Date(),
      passwordHash: opts.password ? "hash" : null,
    },
  });
  if (role === "admin") {
    await prisma.user.update({
      where: { id: user.id },
      data: { hasCompletedOnboarding: true },
    });
  } else {
    await onboard(user.id, role);
  }
  return user;
}

const ctx = (user: { id: string }, role: Role = "creator", confirmed = true) =>
  ({
    prisma,
    session: null,
    headers: new Headers({ "x-forwarded-for": `10.9.${seq % 250}.1` }),
    user: { id: user.id, role, suspended: false, emailConfirmed: confirmed },
  }) as never;

const onboard = (userId: string, role: "creator" | "talent_manager") =>
  authRouter
    .createCaller(ctx({ id: userId }))
    .completeOnboarding({ name: "Onboarding Name", role });

async function tracked(
  accounts: Array<{
    platform: Plat;
    id: string;
    name?: string;
    social?: boolean;
  }>,
  opts: { followers?: number } = {},
) {
  const slug = `tracked${uid()}`;
  const profile = await prisma.creatorProfile.create({
    data: {
      slug,
      displayName: slug.toUpperCase(),
      primaryPlatform: accounts[0]!.platform,
      state: "unclaimed",
      totalFollowers: BigInt(opts.followers ?? 5000),
      listed: true,
      catalogSource: "streamhatchet",
    },
  });
  for (const account of accounts) {
    await prisma.platformAccount.create({
      data: {
        creatorProfileId: profile.id,
        platform: account.platform,
        platformUserId: account.id,
        platformUsername: account.name ?? `${slug}_${account.platform}`,
        discoverySource: account.social ? "sh-social" : null,
      },
    });
  }
  await prisma.metricSnapshot.create({
    data: {
      creatorProfileId: profile.id,
      platform: accounts[0]!.platform,
      followerCount: 5000n,
    },
  });
  return profile;
}

/** Stores the login the way Auth.js does, then runs the sign-in handling. */
async function signIn(
  userId: string,
  provider: "twitch" | "kick" | "google" | "twitter",
  id: string,
  extra: { name?: string } = {},
) {
  await prisma.account.upsert({
    where: {
      provider_providerAccountId: { provider, providerAccountId: id },
    },
    create: {
      userId,
      type: "oauth",
      provider,
      providerAccountId: id,
      access_token: `tok-${id}`,
    },
    update: {},
  });
  const profile =
    provider === "twitter"
      ? { data: { id, username: extra.name ?? `x_${id}` } }
      : provider === "kick"
        ? { name: extra.name ?? `kick_${id}` }
        : { sub: id, preferred_username: extra.name ?? `tw_${id}` };
  const result = await connectPlatform({
    userId,
    provider,
    providerAccountId: id,
    accessToken: `tok-${id}`,
    refreshToken: null,
    expiresAt: null,
    scope: null,
    profile,
  });
  return result!.outcome;
}

const profileOf = (id: string) =>
  prisma.creatorProfile.findUniqueOrThrow({
    where: { id },
    include: { platformAccounts: true, metricSnapshots: true },
  });

const ownedBy = (userId: string) =>
  prisma.creatorProfile.findUnique({
    where: { userId },
    include: { platformAccounts: true },
  });

/* ------------------------------- tests ------------------------------- */

describe.skipIf(!isLocalTestDb)("profile claiming", () => {
  beforeAll(() => {
    if (!isLocalTestDb) throw new Error("Refusing to run: not a local test DB");
  });
  beforeEach(() => {
    sentEmails.length = 0;
    kickChannel.mockReset().mockResolvedValue(null);
    youtubeChannelId.mockReset().mockResolvedValue(null);
  });

  describe("signing up with a platform", () => {
    it("claims nothing until onboarding, then the creator owns the tracked profile untouched", async () => {
      const tid = uid();
      const profile = await tracked([{ platform: "twitch", id: tid }]);
      const user = await platformSignUp();

      expect(await signIn(user.id, "twitch", tid)).toBe("deferred");
      expect((await profileOf(profile.id)).userId).toBeNull();

      const done = await onboard(user.id, "creator");
      expect(done.connections).toEqual([
        { platform: "twitch", outcome: "claimed" },
      ]);

      const after = await profileOf(profile.id);
      expect(after.userId).toBe(user.id);
      expect(after.state).toBe("claimed");
      expect(after.displayName).toBe(profile.displayName);
      expect(after.slug).toBe(profile.slug);
      expect(after.listed).toBe(true);
      expect(after.metricSnapshots).toHaveLength(1);
      expect(after.platformAccounts[0]!.isOAuthConnected).toBe(true);
    });

    it("leaves the tracked profile alone when the person is a talent manager", async () => {
      const tid = uid();
      const profile = await tracked([{ platform: "twitch", id: tid }]);
      const user = await platformSignUp();

      await signIn(user.id, "twitch", tid);
      const done = await onboard(user.id, "talent_manager");
      expect(done.connections).toEqual([]);

      const after = await profileOf(profile.id);
      expect(after.userId).toBeNull();
      expect(after.state).toBe("unclaimed");
      expect(after.metricSnapshots).toHaveLength(1);
      expect(await ownedBy(user.id)).toBeNull();
    });

    it("starts tracking an untracked channel on the creator's own profile", async () => {
      const tid = uid();
      const user = await platformSignUp();
      await signIn(user.id, "twitch", tid);
      const done = await onboard(user.id, "creator");
      expect(done.connections[0]!.outcome).toBe("created");

      const own = await ownedBy(user.id);
      expect(own!.listed).toBe(true);
      expect(own!.primaryPlatform).toBe("twitch");
      expect(own!.platformAccounts.map((a) => a.platformUserId)).toEqual([tid]);
    });

    it("cannot be onboarded twice (no role switch after the fact)", async () => {
      const user = await onboardedUser("creator");
      await expect(onboard(user.id, "talent_manager")).rejects.toThrow(
        /already set up/,
      );
    });
  });

  describe("Kick ids", () => {
    it("matches a catalog row keyed `<user id>sh`", async () => {
      const kid = uid();
      const profile = await tracked([{ platform: "kick", id: `${kid}sh` }]);
      const user = await onboardedUser("creator");

      expect(await signIn(user.id, "kick", kid)).toBe("claimed");
      const after = await profileOf(profile.id);
      expect(after.userId).toBe(user.id);
      expect(after.platformAccounts).toHaveLength(1);
      expect(after.platformAccounts[0]!.platformUserId).toBe(`${kid}sh`);
      expect(after.platformAccounts[0]!.loginUserId).toBe(kid);
    });

    it("matches a channel-id row by channel name, and by login id from then on", async () => {
      const kid = uid();
      const profile = await tracked([
        { platform: "kick", id: "4242001", name: "CoolStreamer" },
      ]);
      const user = await onboardedUser("creator");
      kickChannel.mockResolvedValue({ slug: "coolstreamer" });

      expect(await signIn(user.id, "kick", kid, { name: "CoolStreamer" })).toBe(
        "claimed",
      );
      const after = await profileOf(profile.id);
      expect(after.userId).toBe(user.id);
      // The Stream Hatchet key stays: the daily import joins on it.
      expect(after.platformAccounts[0]!.platformUserId).toBe("4242001");
      expect(after.platformAccounts[0]!.loginUserId).toBe(kid);

      // Renamed on Kick: the stored login id still finds the account.
      kickChannel.mockResolvedValue({ slug: "renamed" });
      expect(await signIn(user.id, "kick", kid, { name: "Renamed" })).toBe(
        "connected",
      );
      expect((await profileOf(profile.id)).platformAccounts).toHaveLength(1);
    });

    it("never treats a bare catalog number as the login's user id", async () => {
      const kid = uid();
      // Another channel whose Stream Hatchet *channel* id equals this
      // person's Kick *user* id.
      const other = await tracked([
        { platform: "kick", id: kid, name: "SomeoneElse" },
      ]);
      const user = await onboardedUser("creator");
      kickChannel.mockResolvedValue({ slug: "me" });

      expect(await signIn(user.id, "kick", kid, { name: "Me" })).toBe(
        "created",
      );
      expect((await profileOf(other.id)).userId).toBeNull();
      const own = await ownedBy(user.id);
      expect(own!.platformAccounts[0]!.platformUserId).toBe(`${kid}sh`);
    });

    it("does not match by name a row that already records another Kick user id", async () => {
      const kid = uid();
      const someoneElse = await tracked([
        { platform: "kick", id: `${uid()}sh`, name: "SharedName" },
      ]);
      const user = await onboardedUser("creator");
      kickChannel.mockResolvedValue({ slug: "sharedname" });

      expect(await signIn(user.id, "kick", kid, { name: "SharedName" })).toBe(
        "created",
      );
      expect((await profileOf(someoneElse.id)).userId).toBeNull();
    });

    it("sends a name-only match on a large profile to an admin", async () => {
      const kid = uid();
      const profile = await tracked(
        [{ platform: "kick", id: "4242002", name: "BigName" }],
        { followers: 900_000 },
      );
      const user = await onboardedUser("creator");
      const admin = await onboardedUser("admin");
      kickChannel.mockResolvedValue({ slug: "bigname" });

      expect(await signIn(user.id, "kick", kid, { name: "BigName" })).toBe(
        "pending_review",
      );
      expect((await profileOf(profile.id)).userId).toBeNull();
      // Signing in again does not stack requests.
      await signIn(user.id, "kick", kid, { name: "BigName" });
      const claims = await prisma.claimRequest.findMany({
        where: { creatorProfileId: profile.id },
      });
      expect(claims).toHaveLength(1);

      await claimRouter
        .createCaller(ctx(admin, "admin"))
        .approve({ claimRequestId: claims[0]!.id });
      expect((await profileOf(profile.id)).userId).toBe(user.id);
    });
  });

  describe("email accounts", () => {
    it("are shut out of the API until the email is confirmed", async () => {
      const user = await platformSignUp();
      const profile = await tracked([{ platform: "twitch", id: uid() }]);
      await expect(
        claimRouter
          .createCaller(ctx(user, "creator", false))
          .getState({ creatorProfileId: profile.id }),
      ).rejects.toThrow(/Confirm your email/);
    });

    it("confirm with a one-time link", async () => {
      const user = await prisma.user.create({
        data: { email: `e${uid()}@test.local`, passwordHash: "hash" },
      });
      expect(
        await sendEmailVerification({ userId: user.id, origin: "http://x" }),
      ).toBe("sent");
      const token = new URL(
        sentEmails[0]!.text.match(/http:\/\/x\S+/)![0],
      ).searchParams.get("token")!;

      expect(await confirmEmail("not-the-token")).toBe(false);
      expect(await confirmEmail(token)).toBe(true);
      expect(await confirmEmail(token)).toBe(false);
      const after = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
      });
      expect(after.emailVerified).not.toBeNull();
    });

    it("an unconfirmed sign-up gives way to a platform sign-up with the same email", async () => {
      const email = `shared${uid()}@test.local`;
      const squatter = await prisma.user.create({
        data: { email, passwordHash: "hash" },
      });
      await releaseUnconfirmedEmail({
        provider: "twitch",
        providerAccountId: uid(),
        email,
      });
      expect(
        await prisma.user.findUnique({ where: { id: squatter.id } }),
      ).toBeNull();
    });

    it("a confirmed account is never removed that way", async () => {
      const user = await onboardedUser("creator", { password: true });
      await releaseUnconfirmedEmail({
        provider: "twitch",
        providerAccountId: uid(),
        email: user.email,
      });
      expect(
        await prisma.user.findUnique({ where: { id: user.id } }),
      ).not.toBeNull();
    });

    it("connecting the tracked Twitch gives the creator that profile", async () => {
      const tid = uid();
      const profile = await tracked([{ platform: "twitch", id: tid }]);
      const user = await onboardedUser("creator", { password: true });
      const starter = await ownedBy(user.id);

      expect(await signIn(user.id, "twitch", tid)).toBe("claimed");
      expect((await profileOf(profile.id)).userId).toBe(user.id);
      const retired = await profileOf(starter!.id);
      expect(retired.userId).toBeNull();
      expect(retired.listed).toBe(false);
      expect(retired.mergedIntoId).toBe(profile.id);
    });
  });

  describe("the claim page", () => {
    it("offers every streaming platform on the profile, whatever was added last", async () => {
      const tid = uid();
      const profile = await tracked([
        { platform: "twitch", id: tid },
        { platform: "kick", id: `${uid()}sh` },
        { platform: "x", id: uid(), social: true },
      ]);
      const user = await onboardedUser("creator");
      const page = claimRouter.createCaller(ctx(user));

      const before = await page.getState({ creatorProfileId: profile.id });
      expect(before.ownership).toBe("unowned");
      expect(before.verifyOptions.map((o) => o.platform).sort()).toEqual([
        "kick",
        "twitch",
      ]);

      await signIn(user.id, "twitch", tid);
      const after = await page.getState({ creatorProfileId: profile.id });
      expect(after.ownership).toBe("mine");
      expect(after.lastConnect?.outcome).toBe("claimed");
    });

    it("tells a talent manager they cannot claim", async () => {
      const profile = await tracked([{ platform: "twitch", id: uid() }]);
      const manager = await onboardedUser("talent_manager");
      const state = await claimRouter
        .createCaller(ctx(manager, "talent_manager"))
        .getState({ creatorProfileId: profile.id });
      expect(state.isManager).toBe(true);
      await expect(
        claimRouter
          .createCaller(ctx(manager, "talent_manager"))
          .submitManualReview({
            creatorProfileId: profile.id,
            evidenceUrls: ["https://example.com/a"],
          }),
      ).rejects.toThrow(/Talent manager/);
    });
  });

  describe("manual review", () => {
    it("approval makes the claimant the owner, keeps the notes, emails them and settles other requests", async () => {
      const profile = await tracked([{ platform: "twitch", id: uid() }]);
      const user = await onboardedUser("creator");
      const rival = await onboardedUser("creator");
      const admin = await onboardedUser("admin");

      const submitted = await claimRouter
        .createCaller(ctx(user))
        .submitManualReview({
          creatorProfileId: profile.id,
          evidenceUrls: ["https://example.com/proof"],
          notes: "it is mine",
        });
      // Double submit is one request.
      const again = await claimRouter
        .createCaller(ctx(user))
        .submitManualReview({
          creatorProfileId: profile.id,
          evidenceUrls: ["https://example.com/proof"],
        });
      expect(again.claimRequestId).toBe(submitted.claimRequestId);
      const rivalClaim = await claimRouter
        .createCaller(ctx(rival))
        .submitManualReview({
          creatorProfileId: profile.id,
          evidenceUrls: [],
          notes: "no, mine",
        });

      await claimRouter.createCaller(ctx(admin, "admin")).approve({
        claimRequestId: submitted.claimRequestId,
        reviewNotes: "checked",
      });

      expect((await profileOf(profile.id)).userId).toBe(user.id);
      const claim = await prisma.claimRequest.findUniqueOrThrow({
        where: { id: submitted.claimRequestId },
      });
      expect(claim.status).toBe("approved");
      expect(claim.claimantNotes).toBe("it is mine");
      expect(claim.reviewedBy).toBe(admin.id);
      const other = await prisma.claimRequest.findUniqueOrThrow({
        where: { id: rivalClaim.claimRequestId },
      });
      expect(other.status).toBe("rejected");
      await vi.waitFor(() =>
        expect(sentEmails.some((m) => m.to === user.email)).toBe(true),
      );

      // Approving again is refused, not repeated.
      await expect(
        claimRouter
          .createCaller(ctx(admin, "admin"))
          .approve({ claimRequestId: submitted.claimRequestId }),
      ).rejects.toThrow(/already been decided/);
    });

    it("rejection leaves the profile claimable", async () => {
      const profile = await tracked([{ platform: "twitch", id: uid() }]);
      const user = await onboardedUser("creator");
      const admin = await onboardedUser("admin");
      const { claimRequestId } = await claimRouter
        .createCaller(ctx(user))
        .submitManualReview({
          creatorProfileId: profile.id,
          evidenceUrls: ["https://example.com/p"],
        });

      await claimRouter
        .createCaller(ctx(admin, "admin"))
        .reject({ claimRequestId, reviewNotes: "not enough" });

      const after = await profileOf(profile.id);
      expect(after.userId).toBeNull();
      expect(after.state).toBe("unclaimed");
      const state = await claimRouter
        .createCaller(ctx(user))
        .getState({ creatorProfileId: profile.id });
      expect(state.review?.status).toBe("rejected");
    });
  });

  describe("a second platform", () => {
    it("tracked as a separate profile is merged into the creator's profile", async () => {
      const tid = uid();
      const kid = uid();
      const main = await tracked([{ platform: "twitch", id: tid }]);
      const second = await tracked([{ platform: "kick", id: `${kid}sh` }]);
      const user = await onboardedUser("creator");
      await signIn(user.id, "twitch", tid);

      expect(await signIn(user.id, "kick", kid)).toBe("merged");

      const mainAfter = await profileOf(main.id);
      expect(mainAfter.userId).toBe(user.id);
      expect(mainAfter.listed).toBe(true);
      expect(mainAfter.slug).toBe(main.slug);
      expect(mainAfter.platformAccounts.map((a) => a.platform).sort()).toEqual([
        "kick",
        "twitch",
      ]);
      const secondAfter = await profileOf(second.id);
      expect(secondAfter.mergedIntoId).toBe(main.id);
      expect(secondAfter.userId).toBeNull();
    });

    it("still merges when both profiles carry a link to the same platform", async () => {
      const tid = uid();
      const kid = uid();
      const main = await tracked([
        { platform: "twitch", id: tid },
        { platform: "youtube", id: `UCa${uid()}`, social: true },
      ]);
      const second = await tracked([
        { platform: "kick", id: `${kid}sh` },
        { platform: "youtube", id: `UCb${uid()}`, social: true },
      ]);
      const user = await onboardedUser("creator");
      await signIn(user.id, "twitch", tid);

      expect(await signIn(user.id, "kick", kid)).toBe("merged");
      const mainAfter = await profileOf(main.id);
      expect(mainAfter.userId).toBe(user.id);
      expect(mainAfter.platformAccounts.map((a) => a.platform).sort()).toEqual([
        "kick",
        "twitch",
        "youtube",
      ]);
      expect((await profileOf(second.id)).mergedIntoId).toBe(main.id);
    });

    it("that we do not track is added to the creator's profile", async () => {
      const tid = uid();
      const main = await tracked([{ platform: "twitch", id: tid }]);
      const user = await onboardedUser("creator");
      await signIn(user.id, "twitch", tid);

      youtubeChannelId.mockResolvedValue(`UCnew${uid()}`);
      expect(await signIn(user.id, "google", uid())).toBe("created");
      expect(
        (await profileOf(main.id)).platformAccounts.map((a) => a.platform),
      ).toContain("youtube");
    });

    it("is refused when the profile already has a different channel there", async () => {
      const tid = uid();
      const main = await tracked([{ platform: "twitch", id: tid }]);
      const user = await onboardedUser("creator");
      await signIn(user.id, "twitch", tid);

      expect(await signIn(user.id, "twitch", uid())).toBe("platform_taken");
      expect((await profileOf(main.id)).platformAccounts).toHaveLength(1);
    });

    it("a Google account without a YouTube channel connects nothing", async () => {
      const user = await onboardedUser("creator");
      expect(await signIn(user.id, "google", uid())).toBe("no_channel");
    });
  });

  describe("social accounts", () => {
    it("never give someone a streamer's profile", async () => {
      const xid = uid();
      const streamer = await tracked([
        { platform: "twitch", id: uid() },
        { platform: "x", id: xid, social: true },
      ]);
      const user = await onboardedUser("creator");

      expect(await signIn(user.id, "twitter", xid)).toBe("connected");
      const after = await profileOf(streamer.id);
      expect(after.userId).toBeNull();
      expect(after.platformAccounts.map((a) => a.platform)).toEqual(["twitch"]);
      // The X account follows the person who proved they hold it.
      const own = await ownedBy(user.id);
      expect(own!.platformAccounts.map((a) => a.platform)).toEqual(["x"]);
    });

    it("stay put when they sit on a profile someone else manages", async () => {
      const tid = uid();
      const xid = uid();
      const streamer = await tracked([
        { platform: "twitch", id: tid },
        { platform: "x", id: xid, social: true },
      ]);
      const owner = await onboardedUser("creator");
      await signIn(owner.id, "twitch", tid);
      const other = await onboardedUser("creator");

      expect(await signIn(other.id, "twitter", xid)).toBe("linked_elsewhere");
      expect((await profileOf(streamer.id)).userId).toBe(owner.id);
    });
  });

  describe("talent managers", () => {
    it("logging in with a tracked channel changes nothing", async () => {
      const tid = uid();
      const profile = await tracked([{ platform: "twitch", id: tid }]);
      const manager = await onboardedUser("talent_manager");

      expect(await signIn(manager.id, "twitch", tid)).toBe("login_only");
      expect((await profileOf(profile.id)).userId).toBeNull();
    });

    it("can never be made an owner", async () => {
      const profile = await tracked([{ platform: "twitch", id: uid() }]);
      const manager = await onboardedUser("talent_manager");
      await expect(
        takeOwnership({
          userId: manager.id,
          profileId: profile.id,
          proof: { kind: "platform_login", platform: "twitch" },
        }),
      ).rejects.toMatchObject({ code: "manager_account" });
    });

    it("an admin cannot turn a profile owner into a manager", async () => {
      const tid = uid();
      await tracked([{ platform: "twitch", id: tid }]);
      const user = await onboardedUser("creator");
      await signIn(user.id, "twitch", tid);
      const admin = await onboardedUser("admin");

      await expect(
        adminRouter
          .createCaller(ctx(admin, "admin"))
          .updateUserRole({ userId: user.id, role: "talent_manager" }),
      ).rejects.toThrow(/Release or transfer/);
    });
  });

  describe("conflicts", () => {
    async function conflictSetup() {
      const tid = uid();
      const profile = await tracked([{ platform: "twitch", id: tid }]);
      const wrongOwner = await onboardedUser("creator");
      await takeOwnership({
        userId: wrongOwner.id,
        profileId: profile.id,
        proof: {
          kind: "admin_transfer",
          adminId: wrongOwner.id,
        },
      });
      const realOwner = await onboardedUser("creator");
      const admin = await onboardedUser("admin");
      return { tid, profile, wrongOwner, realOwner, admin };
    }

    it("open once when the real owner signs in, and change nothing", async () => {
      const { tid, profile, wrongOwner, realOwner } = await conflictSetup();

      expect(await signIn(realOwner.id, "twitch", tid)).toBe("conflict");
      expect(await signIn(realOwner.id, "twitch", tid)).toBe("conflict");

      expect((await profileOf(profile.id)).userId).toBe(wrongOwner.id);
      const conflicts = await prisma.ownershipConflict.findMany({
        where: { creatorProfileId: profile.id },
      });
      expect(conflicts).toHaveLength(1);
      const state = await claimRouter
        .createCaller(ctx(realOwner))
        .getState({ creatorProfileId: profile.id });
      expect(state.conflictOpen).toBe(true);
    });

    it("transfer moves the profile and gives the previous owner a profile back", async () => {
      const { tid, profile, wrongOwner, realOwner, admin } =
        await conflictSetup();
      await signIn(realOwner.id, "twitch", tid);
      const adminApi = claimRouter.createCaller(ctx(admin, "admin"));
      const [conflict] = (
        await adminApi.listConflicts({ status: "open" })
      ).items.filter((c) => c.profile.id === profile.id);

      await adminApi.resolveConflict({
        conflictId: conflict!.id,
        action: "transfer",
      });

      expect((await profileOf(profile.id)).userId).toBe(realOwner.id);
      const previous = await ownedBy(wrongOwner.id);
      expect(previous).not.toBeNull();
      expect(previous!.id).not.toBe(profile.id);
      await expect(
        adminApi.resolveConflict({ conflictId: conflict!.id, action: "keep" }),
      ).rejects.toThrow(/already resolved/);
    });

    it("keep leaves the owner in place", async () => {
      const { tid, profile, wrongOwner, realOwner, admin } =
        await conflictSetup();
      await signIn(realOwner.id, "twitch", tid);
      const conflict = await prisma.ownershipConflict.findFirstOrThrow({
        where: { creatorProfileId: profile.id },
      });

      await claimRouter
        .createCaller(ctx(admin, "admin"))
        .resolveConflict({ conflictId: conflict.id, action: "keep" });

      expect((await profileOf(profile.id)).userId).toBe(wrongOwner.id);
      const after = await prisma.ownershipConflict.findUniqueOrThrow({
        where: { id: conflict.id },
      });
      expect(after.status).toBe("kept");
    });

    it("an admin release makes the profile claimable again and drops the old tokens", async () => {
      const tid = uid();
      const profile = await tracked([{ platform: "twitch", id: tid }]);
      const user = await onboardedUser("creator");
      await signIn(user.id, "twitch", tid);
      const admin = await onboardedUser("admin");

      await claimRouter
        .createCaller(ctx(admin, "admin"))
        .releaseProfile({ slug: profile.slug, reason: "support request" });

      const after = await profileOf(profile.id);
      expect(after.userId).toBeNull();
      expect(after.state).toBe("unclaimed");
      expect(after.platformAccounts[0]!.accessToken).toBeNull();
      expect(after.metricSnapshots).toHaveLength(1);
      // The released owner still has an account that works.
      expect(await ownedBy(user.id)).not.toBeNull();
      // ...and can claim it again.
      expect(await signIn(user.id, "twitch", tid)).toBe("claimed");
    });
  });

  describe("safety nets", () => {
    it("the only login cannot be disconnected; with a password it can", async () => {
      const tid = uid();
      await tracked([{ platform: "twitch", id: tid }]);
      const user = await platformSignUp();
      await signIn(user.id, "twitch", tid);
      await onboard(user.id, "creator");

      const api = platformRouter.createCaller(ctx(user));
      await expect(api.disconnect({ platform: "twitch" })).rejects.toThrow(
        /only way you log in/,
      );

      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: "hash" },
      });
      await expect(api.disconnect({ platform: "twitch" })).resolves.toEqual({
        success: true,
      });
    });

    it("deleting an account releases a tracked profile and removes a starter one", async () => {
      const tid = uid();
      const profile = await tracked([{ platform: "twitch", id: tid }]);
      const owner = await onboardedUser("creator");
      await signIn(owner.id, "twitch", tid);
      await authRouter.createCaller(ctx(owner)).deleteAccount();

      const after = await profileOf(profile.id);
      expect(after.userId).toBeNull();
      expect(after.metricSnapshots).toHaveLength(1);

      const plain = await onboardedUser("creator");
      const starter = await ownedBy(plain.id);
      await authRouter.createCaller(ctx(plain)).deleteAccount();
      expect(
        await prisma.creatorProfile.findUnique({ where: { id: starter!.id } }),
      ).toBeNull();
    });

    it("two people claiming at the same moment: exactly one wins", async () => {
      const profile = await tracked([{ platform: "twitch", id: uid() }]);
      const a = await onboardedUser("creator");
      const b = await onboardedUser("creator");
      const proof = { kind: "platform_login", platform: "twitch" } as const;

      const results = await Promise.allSettled([
        takeOwnership({ userId: a.id, profileId: profile.id, proof }),
        takeOwnership({ userId: b.id, profileId: profile.id, proof }),
      ]);

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failure = results.find((r) => r.status === "rejected") as
        | PromiseRejectedResult
        | undefined;
      expect(failure?.reason).toBeInstanceOf(OwnershipError);
      const owner = (await profileOf(profile.id)).userId;
      expect([a.id, b.id]).toContain(owner);
    });

    it("repeating a claim is harmless", async () => {
      const tid = uid();
      const profile = await tracked([{ platform: "twitch", id: tid }]);
      const user = await onboardedUser("creator");

      expect(await signIn(user.id, "twitch", tid)).toBe("claimed");
      expect(await signIn(user.id, "twitch", tid)).toBe("connected");
      await expect(
        takeOwnership({
          userId: user.id,
          profileId: profile.id,
          proof: { kind: "platform_login", platform: "twitch" },
        }),
      ).resolves.toEqual({ status: "already_owner" });
    });

    it("a creator cannot end up with two profiles", async () => {
      const tid = uid();
      await tracked([{ platform: "twitch", id: tid }]);
      const second = await tracked([{ platform: "twitch", id: uid() }]);
      const user = await onboardedUser("creator");
      await signIn(user.id, "twitch", tid);

      await expect(
        takeOwnership({
          userId: user.id,
          profileId: second.id,
          proof: { kind: "platform_login", platform: "twitch" },
        }),
      ).rejects.toMatchObject({ code: "owns_another_profile" });
      await expect(
        claimRouter.createCaller(ctx(user)).submitManualReview({
          creatorProfileId: second.id,
          evidenceUrls: ["https://example.com/x"],
        }),
      ).rejects.toThrow(/already manages/);
    });
  });
});
