import crypto from "node:crypto";
import { prisma } from "@twitchmetrics/database";
import { EMAIL_FROM, sendEmail } from "./email";

/**
 * Email + password sign-ups confirm their address before they can use the
 * dashboard. Platform sign-ups (Twitch, Kick) skip this: the platform is the
 * proof. An unconfirmed account never blocks the real owner of the address.
 */

const TOKEN_BYTES = 32;
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SENDS_PER_HOUR = 5;

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function appOrigin(request: Request): string {
  const configured =
    process.env.AUTH_URL ?? process.env.NEXTAUTH_URL ?? process.env.VERCEL_URL;
  if (!configured) return new URL(request.url).origin;
  return new URL(
    configured.startsWith("http") ? configured : `https://${configured}`,
  ).origin;
}

export type SendVerificationResult =
  | "sent"
  | "already_confirmed"
  | "rate_limited"
  | "no_email";

export async function sendEmailVerification(input: {
  userId: string;
  origin: string;
}): Promise<SendVerificationResult> {
  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { email: true, emailVerified: true },
  });
  if (!user?.email) return "no_email";
  if (user.emailVerified) return "already_confirmed";

  const recent = await prisma.emailVerificationToken.count({
    where: {
      userId: input.userId,
      createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
    },
  });
  if (recent >= MAX_SENDS_PER_HOUR) return "rate_limited";

  const rawToken = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const link = new URL("/verify-email", input.origin);
  link.searchParams.set("token", rawToken);

  // Only the newest link works.
  await prisma.$transaction([
    prisma.emailVerificationToken.updateMany({
      where: { userId: input.userId, consumedAt: null },
      data: { consumedAt: new Date() },
    }),
    prisma.emailVerificationToken.create({
      data: {
        userId: input.userId,
        tokenHash,
        expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
      },
    }),
  ]);

  await sendEmail({
    to: user.email,
    from: EMAIL_FROM.noreply,
    subject: "Confirm your email for Noticed",
    text: `Confirm your email to finish setting up your Noticed account: ${link.toString()}\n\nThis link expires in 24 hours. If you did not create an account, you can ignore this email.`,
    html: `
      <div style="font-family: 'Golos Text', Arial, sans-serif; background: #FFFFFF; color: #151F2C; padding: 24px;">
        <h2 style="margin: 0 0 12px; color: #151F2C;">Confirm your email</h2>
        <p style="margin: 0 0 20px; color: #4A505B;">Confirm your email to finish setting up your Noticed account. The link expires in 24 hours.</p>
        <a href="${link.toString()}" style="display: inline-block; background: #C4262C; color: #fff; text-decoration: none; padding: 12px 20px; border-radius: 8px; font-weight: 600;">
          Confirm email
        </a>
        <p style="margin: 20px 0 0; font-size: 12px; color: #4A505B;">If you did not create an account, you can ignore this email.</p>
      </div>
    `,
  });
  return "sent";
}

/** Returns true when the token was valid and the email is now confirmed. */
export async function confirmEmail(rawToken: string): Promise<boolean> {
  const token = await prisma.emailVerificationToken.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    select: { id: true, userId: true },
  });
  if (!token) return false;

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    // Conditional on "unused and unexpired": a link works exactly once.
    const consumed = await tx.emailVerificationToken.updateMany({
      where: { id: token.id, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    if (consumed.count !== 1) return false;

    await tx.user.update({
      where: { id: token.userId },
      data: { emailVerified: now },
    });
    return true;
  });
}

/**
 * An account that never confirmed its email and has nothing attached to it.
 * Such an account must give way to whoever proves they hold the address.
 */
async function findBareUnconfirmedAccount(email: string) {
  const user = await prisma.user.findUnique({
    where: { email: email.trim().toLowerCase() },
    select: {
      id: true,
      emailVerified: true,
      hasCompletedOnboarding: true,
      _count: { select: { accounts: true, claimRequests: true } },
      creatorProfile: { select: { id: true } },
    },
  });
  if (!user || user.emailVerified || user.hasCompletedOnboarding) return null;
  if (user._count.accounts > 0 || user._count.claimRequests > 0) return null;
  if (user.creatorProfile) return null;
  return user;
}

/**
 * Before a platform sign-up: if the same email sits on an unconfirmed,
 * empty account, remove it, so the platform sign-up is not refused for
 * "email already in use".
 */
export async function releaseUnconfirmedEmail(input: {
  provider: string;
  providerAccountId: string;
  email: string | null | undefined;
}): Promise<void> {
  if (!input.email) return;

  const alreadyLinked = await prisma.account.findUnique({
    where: {
      provider_providerAccountId: {
        provider: input.provider,
        providerAccountId: input.providerAccountId,
      },
    },
    select: { id: true },
  });
  if (alreadyLinked) return;

  const bare = await findBareUnconfirmedAccount(input.email);
  if (bare) await prisma.user.delete({ where: { id: bare.id } });
}

/**
 * Email sign-up for an address that is already registered. Returns the
 * existing user id when that account is unconfirmed and empty, so the
 * sign-up can replace it; null when the address is genuinely in use.
 */
export async function replaceableUnconfirmedAccountId(
  email: string,
): Promise<string | null> {
  return (await findBareUnconfirmedAccount(email))?.id ?? null;
}
