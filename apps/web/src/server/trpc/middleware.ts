import { TRPCError } from "@trpc/server";
import { TALENT_MANAGERS_ENABLED } from "@/lib/features";
import { middleware, publicProcedure } from "./root";

const isAuthenticated = middleware(async ({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
  if (ctx.user.suspended) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Account suspended" });
  }
  if (!ctx.user.emailConfirmed) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Confirm your email to continue.",
    });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

type Role = "creator" | "talent_manager" | "admin";

/** Admins pass every role check. */
const hasRole = (...roles: Role[]) =>
  middleware(async ({ ctx, next }) => {
    const role = ctx.user?.role;
    if (role !== "admin" && !roles.includes(role as Role)) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    return next();
  });

/**
 * Talent manager features are switched off for the creators-only launch.
 * Pages are hidden too, but this is the protection: with the switch off the
 * API answers as if these endpoints did not exist.
 */
export const requireTalentManagers = middleware(async ({ next }) => {
  if (!TALENT_MANAGERS_ENABLED) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }
  return next();
});

// Every role procedure builds on protectedProcedure, so the signed-in,
// not-suspended and email-confirmed checks apply to all of them.
export const protectedProcedure = publicProcedure.use(isAuthenticated);
export const creatorProcedure = protectedProcedure.use(hasRole("creator"));
export const talentManagerProcedure = protectedProcedure
  .use(requireTalentManagers)
  .use(hasRole("talent_manager"));
export const adminProcedure = protectedProcedure.use(hasRole("admin"));
