import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { compare, hash } from "bcryptjs";
import { ROLE_UNAVAILABLE_MESSAGE, isSelectableRole } from "@/lib/features";
import { logAudit } from "@/server/services/audit";
import { avatarUploadLimiter } from "@/lib/redis";
import {
  AVATAR_ALLOWED_TYPES,
  AVATAR_MAX_BYTES,
  canUserUploadAvatar,
  commitAvatar,
  isAllowedAvatarContentType,
  isKeyOwnedBy,
  presignAvatarUpload,
  removeAvatar,
} from "@/server/services/avatar";
import {
  detachProfileFromUser,
  ensureStarterProfile,
} from "@/server/services/ownership";
import { connectStoredLogins } from "@/server/services/platform-connection";
import { isStorageConfigured } from "@/server/services/storage/r2";
import { protectedProcedure } from "../middleware";
import { router } from "../root";

/** A role a person may give their own account (see lib/features.ts). */
const selectableRole = z
  .enum(["creator", "talent_manager"])
  .refine(isSelectableRole, { message: ROLE_UNAVAILABLE_MESSAGE });

export const authRouter = router({
  me: protectedProcedure.query(async ({ ctx }) => {
    return ctx.prisma.user.findUnique({
      where: { id: ctx.user.id },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        image: true,
        hasCompletedOnboarding: true,
        createdAt: true,
      },
    });
  }),

  updateName: protectedProcedure
    .input(z.object({ name: z.string().trim().min(1).max(50) }))
    .mutation(async ({ ctx, input }) => {
      return ctx.prisma.user.update({
        where: { id: ctx.user.id },
        data: { name: input.name },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          image: true,
          updatedAt: true,
        },
      });
    }),

  changePassword: protectedProcedure
    .input(
      z.object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(8),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.prisma.user.findUnique({
        where: { id: ctx.user.id },
        select: { id: true, passwordHash: true },
      });
      if (!user?.passwordHash) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Password login is not enabled for this account.",
        });
      }

      const validCurrent = await compare(
        input.currentPassword,
        user.passwordHash,
      );
      if (!validCurrent) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Current password is incorrect.",
        });
      }

      const newHash = await hash(input.newPassword, 12);
      await ctx.prisma.user.update({
        where: { id: ctx.user.id },
        data: { passwordHash: newHash },
      });
      return { success: true };
    }),

  deleteAccount: protectedProcedure.mutation(async ({ ctx }) => {
    logAudit({
      userId: ctx.user.id,
      action: "auth.deleteAccount",
    });

    await ctx.prisma.$transaction(async (tx) => {
      await tx.claimRequest.deleteMany({ where: { userId: ctx.user.id } });
      // A tracked profile outlives the account: it is released, not deleted.
      await detachProfileFromUser(tx, ctx.user.id);
      await tx.account.deleteMany({ where: { userId: ctx.user.id } });
      await tx.session.deleteMany({ where: { userId: ctx.user.id } });
      await tx.user.delete({ where: { id: ctx.user.id } });
    });

    return { success: true };
  }),

  updateRole: protectedProcedure
    .input(z.object({ role: selectableRole }))
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.prisma.user.findUnique({
        where: { id: ctx.user.id },
        select: { id: true, hasCompletedOnboarding: true },
      });
      if (!user) {
        throw new TRPCError({ code: "NOT_FOUND", message: "User not found." });
      }

      if (user.hasCompletedOnboarding) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Role can only be changed during onboarding.",
        });
      }

      const updated = await ctx.prisma.user.update({
        where: { id: ctx.user.id },
        data: { role: input.role, roleSelectedAt: new Date() },
        select: { id: true, role: true },
      });

      logAudit({
        userId: ctx.user.id,
        action: "auth.updateRole",
        metadata: { newRole: input.role },
      });

      return updated;
    }),

  completeOnboarding: protectedProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(50),
        role: selectableRole,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.user.id;

      const user = await ctx.prisma.$transaction(async (tx) => {
        const current = await tx.user.findUnique({
          where: { id: userId },
          select: { hasCompletedOnboarding: true },
        });
        if (!current) throw new TRPCError({ code: "NOT_FOUND" });
        // The role is chosen once. Without this, calling the endpoint again
        // would be a way to switch role after the fact.
        if (current.hasCompletedOnboarding) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Your account is already set up.",
          });
        }

        const updated = await tx.user.update({
          where: { id: userId },
          data: {
            name: input.name,
            role: input.role,
            roleSelectedAt: new Date(),
            hasCompletedOnboarding: true,
          },
          select: { id: true, name: true, role: true },
        });

        if (input.role === "creator") {
          await ensureStarterProfile(tx, { userId, displayName: input.name });
        } else {
          // Manager accounts never own a creator profile.
          await detachProfileFromUser(tx, userId);
          await tx.talentManagerProfile.upsert({
            where: { userId },
            create: { userId },
            update: {},
          });
        }
        return updated;
      });

      logAudit({
        userId,
        action: "auth.completeOnboarding",
        metadata: { role: input.role },
      });

      // Nothing is claimed while the role is unknown. Now that it is, the
      // platform logins made during sign-up decide the creator's profile.
      const connections =
        input.role === "creator" ? await connectStoredLogins(userId) : [];
      const profile =
        input.role === "creator"
          ? await ctx.prisma.creatorProfile.findUnique({
              where: { userId },
              select: { displayName: true, slug: true },
            })
          : null;

      return {
        ...user,
        profile,
        connections: connections.map(({ platform, outcome }) => ({
          platform,
          outcome,
        })),
      };
    }),

  /**
   * Whether the calling user should see the avatar edit affordance. TMs
   * always can; creators only when they have zero connected platforms.
   */
  canEditAvatar: protectedProcedure.query(async ({ ctx }) => {
    if (!isStorageConfigured()) {
      return { canEdit: false };
    }
    const canEdit = await canUserUploadAvatar(ctx.user.id, ctx.user.role);
    return { canEdit };
  }),

  presignAvatarUpload: protectedProcedure
    .input(
      z.object({
        contentType: z.string(),
        sizeBytes: z.number().int().positive().max(AVATAR_MAX_BYTES),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!isStorageConfigured()) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Avatar uploads are not configured.",
        });
      }

      if (!isAllowedAvatarContentType(input.contentType)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Unsupported file type. Use one of: ${AVATAR_ALLOWED_TYPES.join(", ")}.`,
        });
      }

      const allowed = await canUserUploadAvatar(ctx.user.id, ctx.user.role);
      if (!allowed) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Avatar uploads are not available for this account.",
        });
      }

      // Advisory rate limit — fail open if Upstash is unreachable so a Redis
      // outage doesn't block a legitimate user from updating their avatar.
      try {
        const rate = await avatarUploadLimiter.limit(ctx.user.id);
        if (!rate.success) {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: "Too many avatar uploads — try again later.",
          });
        }
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        console.warn("[avatar] rate limiter unavailable, allowing upload", {
          userId: ctx.user.id,
          error,
        });
      }

      return presignAvatarUpload({
        userId: ctx.user.id,
        contentType: input.contentType,
        contentLength: input.sizeBytes,
      });
    }),

  commitAvatar: protectedProcedure
    .input(z.object({ key: z.string().min(1).max(256) }))
    .mutation(async ({ ctx, input }) => {
      if (!isKeyOwnedBy(input.key, ctx.user.id)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Invalid key.",
        });
      }

      const result = await commitAvatar({
        userId: ctx.user.id,
        role: ctx.user.role,
        key: input.key,
      });

      logAudit({
        userId: ctx.user.id,
        action: "auth.commitAvatar",
        metadata: { key: input.key },
      });

      return result;
    }),

  removeAvatar: protectedProcedure.mutation(async ({ ctx }) => {
    await removeAvatar({ userId: ctx.user.id, role: ctx.user.role });

    logAudit({
      userId: ctx.user.id,
      action: "auth.removeAvatar",
    });

    return { ok: true };
  }),
});
