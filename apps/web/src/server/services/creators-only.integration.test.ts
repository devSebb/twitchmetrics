/**
 * Creators-only launch: with the talent manager switch off, the server must
 * refuse every way of becoming or acting as a talent manager, whatever the
 * pages show. Runs against a real Postgres with the switch unset, as part of
 * `pnpm test:claiming`. Skipped in the normal unit run.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/inngest/client", () => ({
  inngest: { send: vi.fn(async () => ({ ids: [] })) },
}));
vi.mock("@/lib/encryption", () => ({
  encryptToken: vi.fn(async (token: string) => `enc:${token}`),
  decryptToken: vi.fn(async (token: string) => token),
}));
vi.mock("@/lib/redis", () => ({
  redis: {},
  avatarUploadLimiter: { limit: async () => ({ success: true }) },
}));
vi.mock("./email", () => ({
  EMAIL_FROM: { noreply: "noreply@test", hello: "hello@test" },
  sendEmail: vi.fn(async () => undefined),
}));

import { prisma } from "@twitchmetrics/database";
import { POST as register } from "@/app/api/auth/register/route";
import { TALENT_MANAGERS_ENABLED } from "@/lib/features";
import { adminRouter } from "@/server/trpc/routers/admin";
import { authRouter } from "@/server/trpc/routers/auth";
import { rosterInviteRouter } from "@/server/trpc/routers/rosterInvite";
import { talentManagerRouter } from "@/server/trpc/routers/talentManager";

const isLocalTestDb =
  process.env.CLAIMING_TEST === "1" &&
  /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "");

type Role = "creator" | "talent_manager" | "admin";

let seq = 0;
const uid = () => `${Date.now()}${seq++}`;

const ctx = (user: { id: string }, role: Role) =>
  ({
    prisma,
    session: null,
    headers: new Headers(),
    user: { id: user.id, role, suspended: false, emailConfirmed: true },
  }) as never;

const newUser = (role: Role, onboarded: boolean) =>
  prisma.user.create({
    data: {
      email: `c${uid()}@test.local`,
      name: "Person",
      role,
      emailVerified: new Date(),
      hasCompletedOnboarding: onboarded,
    },
  });

const signUp = (role: string) =>
  register(
    new Request("http://localhost/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "New Person",
        email: `s${uid()}@test.local`,
        password: "a-long-password",
        role,
      }),
    }),
  );

describe.skipIf(!isLocalTestDb || TALENT_MANAGERS_ENABLED)(
  "creators-only launch (talent managers switched off)",
  () => {
    beforeAll(() => {
      if (!isLocalTestDb) throw new Error("Refusing to run: not a local DB");
    });

    it("sign-up accepts creators and refuses talent managers", async () => {
      const managers = () =>
        prisma.user.count({ where: { role: "talent_manager" } });
      const before = await managers();

      expect((await signUp("creator")).status).toBe(200);
      expect((await signUp("talent_manager")).status).toBe(400);
      expect(await managers()).toBe(before);
    });

    it("onboarding cannot pick the talent manager role", async () => {
      const user = await newUser("creator", false);
      const api = authRouter.createCaller(ctx(user, "creator"));

      await expect(api.updateRole({ role: "talent_manager" })).rejects.toThrow(
        /not available yet/,
      );
      await expect(
        api.completeOnboarding({ name: "Person", role: "talent_manager" }),
      ).rejects.toThrow(/not available yet/);

      // The creator path is untouched.
      const done = await api.completeOnboarding({
        name: "Person",
        role: "creator",
      });
      expect(done.role).toBe("creator");
    });

    it("an admin cannot make someone a talent manager", async () => {
      const admin = await newUser("admin", true);
      const user = await newUser("creator", true);
      await expect(
        adminRouter
          .createCaller(ctx(admin, "admin"))
          .updateUserRole({ userId: user.id, role: "talent_manager" }),
      ).rejects.toThrow(/not available yet/);
    });

    it("the manager and invitation APIs answer as if they did not exist", async () => {
      // An account that already has the role (created before the switch).
      const manager = await newUser("talent_manager", true);
      const creator = await newUser("creator", true);
      const admin = await newUser("admin", true);

      await expect(
        talentManagerRouter
          .createCaller(ctx(manager, "talent_manager"))
          .getRoster(),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        talentManagerRouter.createCaller(ctx(admin, "admin")).getRoster(),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      const invites = rosterInviteRouter.createCaller(ctx(creator, "creator"));
      await expect(
        invites.getByToken({ token: "any-token-value" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(invites.listForCurrentUser()).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });
  },
);
