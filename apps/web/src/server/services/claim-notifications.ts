import { prisma } from "@twitchmetrics/database";
import { EMAIL_FROM, sendEmail } from "./email";

/**
 * Emails that tell a person what happened to their claim. Sending is best
 * effort: a mail failure must never undo or block the decision itself, and
 * the same outcome is always visible in the app.
 */

export type ClaimNotice =
  | { kind: "claim_approved"; profileName: string }
  | { kind: "claim_rejected"; profileName: string; reason: string | null }
  | { kind: "conflict_opened"; profileName: string }
  | { kind: "conflict_transferred_to_you"; profileName: string }
  | { kind: "conflict_transferred_away"; profileName: string }
  | { kind: "conflict_kept_owner"; profileName: string }
  | { kind: "conflict_kept_challenger"; profileName: string };

type Copy = { subject: string; body: string };

function copyFor(notice: ClaimNotice): Copy {
  const name = notice.profileName;
  switch (notice.kind) {
    case "claim_approved":
      return {
        subject: `You now manage ${name} on Noticed`,
        body: `Your claim for ${name} was approved. You can manage the profile from your dashboard.`,
      };
    case "claim_rejected":
      return {
        subject: `Your claim for ${name} was not approved`,
        body: `We could not confirm that ${name} is yours.${
          notice.reason ? ` Reviewer note: ${notice.reason}` : ""
        } Signing in with the channel's own Twitch, Kick or YouTube account confirms ownership instantly.`,
      };
    case "conflict_opened":
      return {
        subject: `We're reviewing who manages ${name}`,
        body: `You signed in with the channel behind ${name}, but the profile is managed by another account. Our team will review it and email you the outcome.`,
      };
    case "conflict_transferred_to_you":
      return {
        subject: `You now manage ${name} on Noticed`,
        body: `We reviewed the profile ${name} and moved it to your account.`,
      };
    case "conflict_transferred_away":
      return {
        subject: `${name} was moved to another account`,
        body: `The channel owner of ${name} signed in and confirmed ownership, so the profile was moved to their account. Your Noticed account is otherwise unchanged. Reply to this email if you think this is a mistake.`,
      };
    case "conflict_kept_owner":
      return {
        subject: `${name} stays with your account`,
        body: `Another account asked to manage ${name}. We reviewed it and the profile stays with you.`,
      };
    case "conflict_kept_challenger":
      return {
        subject: `Review closed for ${name}`,
        body: `We reviewed who manages ${name} and the profile stays with its current account. Reply to this email if you have more information.`,
      };
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Never throws. Skips accounts without an email (some Kick sign-ups). */
export async function notifyUser(
  userId: string,
  notice: ClaimNotice,
): Promise<void> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    if (!user?.email) return;

    const { subject, body } = copyFor(notice);
    await sendEmail({
      to: user.email,
      from: EMAIL_FROM.hello,
      subject,
      text: body,
      html: `<div style="font-family: 'Golos Text', Arial, sans-serif; background: #FFFFFF; color: #151F2C; padding: 24px;"><p style="margin: 0; color: #4A505B;">${escapeHtml(body)}</p></div>`,
    });
  } catch (error) {
    console.error("[claim-notifications] email not sent", {
      userId,
      kind: notice.kind,
      error,
    });
  }
}
