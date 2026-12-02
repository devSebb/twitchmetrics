import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  isOAuthProviderConfigured,
  type OAuthProviderId,
} from "@/lib/oauth-providers";
import {
  ClaimError,
  MAX_EVIDENCE_URLS,
  approveClaimRequest,
  rejectClaimRequest,
  submitManualReview,
} from "@/server/services/claiming";
import {
  OwnershipError,
  STREAMING_PLATFORMS,
  isStarterProfile,
  releaseOwnership,
} from "@/server/services/ownership";
import {
  ConflictStateError,
  resolveOwnershipConflict,
} from "@/server/services/ownership-conflicts";
import { PLATFORM_PROVIDER } from "@/server/services/platform-identity";
import { adminProcedure, protectedProcedure } from "../middleware";
import { router } from "../root";

/** How long a connect result stays worth showing on the claim page. */
const RECENT_CONNECT_MS = 10 * 60 * 1000;
/** How long a decided claim stays in the notification bell. */
const RECENT_DECISION_MS = 14 * 24 * 60 * 60 * 1000;

function clientIpOf(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip") || "unknown";
}

/** Turns the services' typed errors into messages the page can show. */
function toTrpcError(error: unknown): never {
  if (error instanceof ClaimError) {
    throw new TRPCError({
      code: error.code === "rate_limited" ? "TOO_MANY_REQUESTS" : "BAD_REQUEST",
      message: error.message,
    });
  }
  if (error instanceof OwnershipError || error instanceof ConflictStateError) {
    throw new TRPCError({ code: "CONFLICT", message: error.message });
  }
  throw error;
}

const pageInput = z.object({
  page: z.number().int().positive().default(1),
  limit: z.number().int().min(1).max(50).default(20),
});

export const claimRouter = router({
  /** Everything the claim page needs to decide what to show. */
  getState: protectedProcedure
    .input(z.object({ creatorProfileId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.user.id;
      const since = new Date(Date.now() - RECENT_CONNECT_MS);

      const [profile, ownProfile, latestClaim, openConflict, lastConnect] =
        await Promise.all([
          ctx.prisma.creatorProfile.findUnique({
            where: { id: input.creatorProfileId },
            select: {
              userId: true,
              mergedIntoId: true,
              platformAccounts: {
                where: {
                  discoverySource: null,
                  platform: { in: [...STREAMING_PLATFORMS] },
                },
                select: { platform: true },
              },
            },
          }),
          ctx.prisma.creatorProfile.findUnique({
            where: { userId },
            select: {
              id: true,
              catalogSource: true,
              platformAccounts: {
                select: { platform: true, discoverySource: true },
              },
            },
          }),
          ctx.prisma.claimRequest.findFirst({
            where: { creatorProfileId: input.creatorProfileId, userId },
            orderBy: { createdAt: "desc" },
            select: { status: true, reviewNotes: true },
          }),
          ctx.prisma.ownershipConflict.findFirst({
            where: {
              creatorProfileId: input.creatorProfileId,
              challengerUserId: userId,
              status: "open",
            },
            select: { id: true },
          }),
          ctx.prisma.platformConnectEvent.findFirst({
            where: { userId, createdAt: { gte: since } },
            orderBy: { createdAt: "desc" },
            select: {
              platform: true,
              outcome: true,
              creatorProfileId: true,
            },
          }),
        ]);

      if (!profile || profile.mergedIntoId) {
        throw new TRPCError({ code: "NOT_FOUND" });
      }

      const ownership =
        profile.userId === userId
          ? ("mine" as const)
          : profile.userId
            ? ("other" as const)
            : ("unowned" as const);

      const platforms = [
        ...new Set(profile.platformAccounts.map((a) => a.platform)),
      ];

      return {
        ownership,
        /** Platform logins that can prove ownership of this profile. */
        verifyOptions: platforms.map((platform) => {
          const provider = PLATFORM_PROVIDER[platform];
          return {
            platform,
            provider,
            ready: isOAuthProviderConfigured(provider as OAuthProviderId),
          };
        }),
        isManager: ctx.user.role === "talent_manager",
        ownsAnotherProfile:
          ownership !== "mine" &&
          ownProfile !== null &&
          !isStarterProfile(ownProfile),
        review: latestClaim,
        conflictOpen: openConflict !== null,
        lastConnect,
      };
    }),

  submitManualReview: protectedProcedure
    .input(
      z
        .object({
          creatorProfileId: z.string().uuid(),
          evidenceUrls: z.array(z.string().url()).max(MAX_EVIDENCE_URLS),
          notes: z.string().trim().max(500).optional(),
        })
        .refine((v) => v.evidenceUrls.length > 0 || Boolean(v.notes), {
          message: "Add at least one link or a note for the reviewer.",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await submitManualReview({
          userId: ctx.user.id,
          creatorProfileId: input.creatorProfileId,
          evidenceUrls: input.evidenceUrls,
          notes: input.notes || null,
          clientIp: clientIpOf(ctx.headers),
        });
      } catch (error) {
        return toTrpcError(error);
      }
    }),

  myClaims: protectedProcedure.query(async ({ ctx }) => {
    return ctx.prisma.claimRequest.findMany({
      where: { userId: ctx.user.id },
      include: {
        creatorProfile: {
          select: {
            id: true,
            displayName: true,
            slug: true,
            avatarUrl: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }),

  /** Recent decisions on the user's claims and conflicts, for the bell. */
  myUpdates: protectedProcedure.query(async ({ ctx }) => {
    const since = new Date(Date.now() - RECENT_DECISION_MS);
    const profile = { select: { displayName: true, slug: true } };

    const [claims, conflicts] = await Promise.all([
      ctx.prisma.claimRequest.findMany({
        where: {
          userId: ctx.user.id,
          method: "manual_review",
          status: { in: ["approved", "rejected"] },
          resolvedAt: { gte: since },
        },
        select: {
          id: true,
          status: true,
          resolvedAt: true,
          creatorProfile: profile,
        },
        orderBy: { resolvedAt: "desc" },
        take: 5,
      }),
      ctx.prisma.ownershipConflict.findMany({
        where: {
          challengerUserId: ctx.user.id,
          OR: [{ status: "open" }, { resolvedAt: { gte: since } }],
        },
        select: {
          id: true,
          status: true,
          resolvedAt: true,
          creatorProfile: profile,
        },
        orderBy: { createdAt: "desc" },
        take: 5,
      }),
    ]);

    return { claims, conflicts };
  }),

  /* ---------------------------- admin ---------------------------- */

  /** Work waiting for an admin: pending reviews and open conflicts. */
  pendingCounts: adminProcedure.query(async ({ ctx }) => {
    const [claims, conflicts] = await Promise.all([
      ctx.prisma.claimRequest.count({ where: { status: "pending" } }),
      ctx.prisma.ownershipConflict.count({ where: { status: "open" } }),
    ]);
    return { claims, conflicts, total: claims + conflicts };
  }),

  approve: adminProcedure
    .input(
      z.object({
        claimRequestId: z.string().uuid(),
        reviewNotes: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        await approveClaimRequest({
          claimRequestId: input.claimRequestId,
          adminId: ctx.user.id,
          reviewNotes: input.reviewNotes || undefined,
        });
      } catch (error) {
        return toTrpcError(error);
      }
      return { success: true };
    }),

  reject: adminProcedure
    .input(
      z.object({
        claimRequestId: z.string().uuid(),
        reviewNotes: z.string().trim().min(1).max(500),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        await rejectClaimRequest({
          claimRequestId: input.claimRequestId,
          adminId: ctx.user.id,
          reviewNotes: input.reviewNotes,
        });
      } catch (error) {
        return toTrpcError(error);
      }
      return { success: true };
    }),

  listConflicts: adminProcedure
    .input(
      pageInput.extend({
        status: z.enum(["open", "transferred", "kept"]).default("open"),
      }),
    )
    .query(async ({ ctx, input }) => {
      const where = { status: input.status };
      const [rows, total] = await Promise.all([
        ctx.prisma.ownershipConflict.findMany({
          where,
          include: {
            creatorProfile: {
              select: {
                id: true,
                displayName: true,
                slug: true,
                totalFollowers: true,
                claimedAt: true,
                user: { select: { id: true, email: true, name: true } },
              },
            },
            challenger: { select: { id: true, email: true, name: true } },
          },
          orderBy: { createdAt: input.status === "open" ? "asc" : "desc" },
          skip: (input.page - 1) * input.limit,
          take: input.limit,
        }),
        ctx.prisma.ownershipConflict.count({ where }),
      ]);

      // How the current owner got the profile: the evidence an admin weighs.
      const approvals = await ctx.prisma.claimRequest.findMany({
        where: {
          status: "approved",
          OR: rows
            .filter((row) => row.creatorProfile.user)
            .map((row) => ({
              creatorProfileId: row.creatorProfileId,
              userId: row.creatorProfile.user!.id,
            })),
        },
        select: {
          creatorProfileId: true,
          method: true,
          evidenceUrls: true,
          claimantNotes: true,
        },
        orderBy: { resolvedAt: "desc" },
      });
      const approvalByProfile = new Map(
        approvals.map((a) => [a.creatorProfileId, a]),
      );

      return {
        total,
        items: rows.map((row) => ({
          id: row.id,
          status: row.status,
          platform: row.platform,
          createdAt: row.createdAt,
          resolvedAt: row.resolvedAt,
          resolutionNotes: row.resolutionNotes,
          profile: {
            id: row.creatorProfile.id,
            displayName: row.creatorProfile.displayName,
            slug: row.creatorProfile.slug,
            totalFollowers: row.creatorProfile.totalFollowers.toString(),
            claimedAt: row.creatorProfile.claimedAt,
          },
          owner: row.creatorProfile.user,
          ownerApproval: approvalByProfile.get(row.creatorProfileId) ?? null,
          challenger: row.challenger,
        })),
      };
    }),

  resolveConflict: adminProcedure
    .input(
      z.object({
        conflictId: z.string().uuid(),
        action: z.enum(["transfer", "keep"]),
        notes: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        await resolveOwnershipConflict({
          conflictId: input.conflictId,
          action: input.action,
          adminId: ctx.user.id,
          notes: input.notes || undefined,
        });
      } catch (error) {
        return toTrpcError(error);
      }
      return { success: true };
    }),

  /** Support tool: remove the owner of a profile so it can be claimed again. */
  releaseProfile: adminProcedure
    .input(
      z.object({
        slug: z.string().trim().min(1).max(100),
        reason: z.string().trim().min(3).max(500),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const profile = await ctx.prisma.creatorProfile.findUnique({
        where: { slug: input.slug },
        select: { id: true, userId: true },
      });
      if (!profile) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `No profile with the address "${input.slug}".`,
        });
      }
      if (!profile.userId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This profile has no owner.",
        });
      }
      await releaseOwnership({
        profileId: profile.id,
        actorId: ctx.user.id,
        reason: input.reason,
      });
      return { success: true };
    }),
});
