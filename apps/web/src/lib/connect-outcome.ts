/**
 * What to tell someone after a platform connect, for every way it can end.
 * The outcome codes are the ConnectOutcome values recorded by
 * server/services/platform-connection.ts.
 */

export type ConnectMessage = {
  tone: "success" | "info" | "error";
  text: string;
};

export function describeConnectOutcome(
  outcome: string,
  platformName: string,
): ConnectMessage | null {
  switch (outcome) {
    case "connected":
      return { tone: "success", text: `${platformName} is connected.` };
    case "claimed":
      return {
        tone: "success",
        text: `We found your profile from your ${platformName} channel. It's yours.`,
      };
    case "merged":
      return {
        tone: "success",
        text: `Your ${platformName} channel was already tracked. We added it, with its history, to your profile.`,
      };
    case "created":
      return {
        tone: "success",
        text: `${platformName} is connected. We've started tracking your channel.`,
      };
    case "conflict":
      return {
        tone: "info",
        text: `We verified your ${platformName} channel, but its profile is managed by another account. Our team will review it and email you.`,
      };
    case "pending_review":
      return {
        tone: "info",
        text: `We matched your ${platformName} channel by name. For large profiles our team confirms the match, usually within 24-48 hours.`,
      };
    case "linked_elsewhere":
      return {
        tone: "error",
        text: `This ${platformName} account is linked to a profile managed by someone else, so it cannot be connected here.`,
      };
    case "platform_taken":
      return {
        tone: "error",
        text: `Your profile already has a different ${platformName} channel. Disconnect that one first, or sign in with the same channel.`,
      };
    case "no_channel":
      return {
        tone: "error",
        text: `We could not find a ${platformName} channel on the account you signed in with.`,
      };
    case "failed":
      return {
        tone: "error",
        text: `We could not connect ${platformName}. Please try again.`,
      };
    default:
      return null;
  }
}

export const CONNECT_TONE_CLASS: Record<ConnectMessage["tone"], string> = {
  success: "border-n-success/40 bg-n-success/10 text-n-success",
  info: "border-n-warning/30 bg-n-warning/10 text-n-ink",
  error: "border-n-error/30 bg-n-error/10 text-n-error",
};
