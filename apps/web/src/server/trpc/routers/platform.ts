import { Platform, type PlatformAccount } from "@twitchmetrics/database";
import { z } from "zod";
import { PLATFORM_CONFIG } from "@/lib/constants/platforms";
import { decryptToken, encryptToken } from "@/lib/encryption";
import {
  isOAuthProviderConfigured,
  type OAuthProviderId,
} from "@/lib/oauth-providers";
import {
  refreshAccessTokenForPlatform,
  revokeTikTokToken,
} from "@/server/services/token-refresh";
import { TRPCError } from "@trpc/server";
import { protectedProcedure } from "../middleware";
import { router } from "../root";

const PLATFORM_PROVIDER_MAP: Partial<Record<Platform, OAuthProviderId[]>> = {
  twitch: ["twitch"],
  youtube: ["google"],
  x: ["twitter"],
  instagram: ["instagram"],
  tiktok: ["tiktok"],
  kick: ["kick"],
};

/** How long a connect result stays worth showing after the redirect back. */
const RECENT_CONNECT_MS = 10 * 60 * 1000;

export const platformRouter = router({
  /** What the user's most recent platform connect ended with. */
  lastConnectResult: protectedProcedure.query(async ({ ctx }) => {
    return ctx.prisma.platformConnectEvent.findFirst({
      where: {
        userId: ctx.user.id,
        createdAt: { gte: new Date(Date.now() - RECENT_CONNECT_MS) },
      },
      orderBy: { createdAt: "desc" },
      select: { id: true, platform: true, outcome: true },
    });
  }),

  listConnections: protectedProcedure.query(async ({ ctx }) => {
    const creatorProfile = await ctx.prisma.creatorProfile.findUnique({
      where: { userId: ctx.user.id },
      include: { platformAccounts: true },
    });

    const accountByPlatform = new Map<Platform, PlatformAccount>();
    for (const account of creatorProfile?.platformAccounts ?? []) {
      accountByPlatform.set(account.platform, account);
    }

    return (Object.keys(PLATFORM_CONFIG) as Platform[]).map((platform) => {
      const config = PLATFORM_CONFIG[platform];
      const account = accountByPlatform.get(platform);
      const connection = account
        ? {
            isConnected: account.isOAuthConnected,
            username: account.platformUsername,
            displayName: account.platformDisplayName,
            profileUrl: account.platformUrl,
            avatarUrl: account.platformAvatarUrl,
            platformUserId: account.platformUserId,
            followerCount:
              account.followerCount !== null
                ? account.followerCount.toString()
                : null,
            lastSyncedAt: account.lastSyncedAt
              ? account.lastSyncedAt.toISOString()
              : null,
            tokenExpiresAt: account.tokenExpiresAt
              ? account.tokenExpiresAt.toISOString()
              : null,
          }
        : null;

      const providerNames = PLATFORM_PROVIDER_MAP[platform] ?? [];
      const oauthProviderReady = providerNames.some(isOAuthProviderConfigured);

      return {
        platform,
        config,
        connection,
        oauthProviderReady,
      };
    });
  }),

  disconnect: protectedProcedure
    .input(z.object({ platform: z.nativeEnum(Platform) }))
    .mutation(async ({ ctx, input }) => {
      const creatorProfile = await ctx.prisma.creatorProfile.findUnique({
        where: { userId: ctx.user.id },
        select: { id: true },
      });
      if (!creatorProfile) {
        return { success: true };
      }

      // Disconnecting also removes that platform as a way to log in. Refuse
      // when it is the only one, or the account could never be opened again.
      const providers = PLATFORM_PROVIDER_MAP[input.platform] ?? [];
      const [user, otherLogins] = await Promise.all([
        ctx.prisma.user.findUnique({
          where: { id: ctx.user.id },
          select: { passwordHash: true },
        }),
        ctx.prisma.account.count({
          where: { userId: ctx.user.id, provider: { notIn: providers } },
        }),
      ]);
      const usesThisLogin =
        providers.length > 0 &&
        (await ctx.prisma.account.count({
          where: { userId: ctx.user.id, provider: { in: providers } },
        })) > 0;
      if (usesThisLogin && !user?.passwordHash && otherLogins === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            'This is the only way you log in. Set a password first (use "Forgot password?" on the login page), then disconnect.',
        });
      }

      if (input.platform === Platform.tiktok) {
        const accounts = await ctx.prisma.platformAccount.findMany({
          where: {
            creatorProfileId: creatorProfile.id,
            platform: input.platform,
            accessToken: { not: null },
          },
          select: { accessToken: true },
        });

        for (const account of accounts) {
          try {
            const accessToken = account.accessToken
              ? await decryptToken(account.accessToken)
              : null;
            if (accessToken) {
              await revokeTikTokToken(accessToken);
            }
          } catch (error) {
            console.warn("Failed to revoke TikTok token during disconnect", {
              error,
            });
          }
        }
      }

      await ctx.prisma.platformAccount.updateMany({
        where: {
          creatorProfileId: creatorProfile.id,
          platform: input.platform,
        },
        data: {
          accessToken: null,
          refreshToken: null,
          tokenExpiresAt: null,
          isOAuthConnected: false,
          oauthScopes: [],
        },
      });

      if (providers.length > 0) {
        await ctx.prisma.account.deleteMany({
          where: {
            userId: ctx.user.id,
            provider: { in: providers },
          },
        });
      }

      return { success: true };
    }),

  refreshTokens: protectedProcedure
    .input(z.object({ platform: z.nativeEnum(Platform) }))
    .mutation(async ({ ctx, input }) => {
      const accounts = await ctx.prisma.platformAccount.findMany({
        where: {
          creatorProfile: { userId: ctx.user.id },
          platform: input.platform,
          isOAuthConnected: true,
        },
        select: {
          id: true,
          platform: true,
          accessToken: true,
          refreshToken: true,
        },
      });

      let refreshedCount = 0;

      for (const account of accounts) {
        const decryptedAccessToken = account.accessToken
          ? await decryptToken(account.accessToken)
          : null;
        const decryptedRefreshToken = account.refreshToken
          ? await decryptToken(account.refreshToken)
          : null;

        const refreshed = await refreshAccessTokenForPlatform(
          account.platform,
          decryptedAccessToken,
          decryptedRefreshToken,
        );

        if (!refreshed) {
          continue;
        }

        await ctx.prisma.platformAccount.update({
          where: { id: account.id },
          data: {
            accessToken: await encryptToken(refreshed.accessToken),
            refreshToken: refreshed.refreshToken
              ? await encryptToken(refreshed.refreshToken)
              : account.refreshToken,
            tokenExpiresAt: refreshed.expiresAt,
            isOAuthConnected: true,
            lastOAuthRefresh: new Date(),
          },
        });

        refreshedCount += 1;
      }

      return { success: true, refreshedCount };
    }),

  connectionStatus: protectedProcedure
    .input(z.object({ platform: z.nativeEnum(Platform) }))
    .query(async ({ ctx, input }) => {
      const account = await ctx.prisma.platformAccount.findFirst({
        where: {
          creatorProfile: { userId: ctx.user.id },
          platform: input.platform,
        },
        select: {
          isOAuthConnected: true,
          lastSyncedAt: true,
          tokenExpiresAt: true,
          oauthScopes: true,
        },
      });

      if (!account) {
        return {
          isConnected: false,
          lastSyncedAt: null,
          tokenExpiresAt: null,
          scopes: [],
        };
      }

      return {
        isConnected: account.isOAuthConnected,
        lastSyncedAt: account.lastSyncedAt?.toISOString() ?? null,
        tokenExpiresAt: account.tokenExpiresAt?.toISOString() ?? null,
        scopes: account.oauthScopes,
      };
    }),
});
