import type { Metadata } from "next";

/**
 * Product switches. The only place that reads their environment variables.
 */

/**
 * Talent manager accounts, rosters and creator invitations.
 *
 * v1 launches for creators only: production leaves this unset, staging sets
 * it to "true". Anything but the exact string "true" is off, so a missing
 * or mistyped setting can never expose the feature on the real domain.
 *
 * NEXT_PUBLIC_ so server and browser code agree; it is fixed at build time,
 * and production and staging are separate builds.
 */
export const TALENT_MANAGERS_ENABLED =
  process.env.NEXT_PUBLIC_TALENT_MANAGERS_ENABLED === "true";

export type AccountRole = "creator" | "talent_manager";

/** Whether a person may choose this role for their own account. */
export function isSelectableRole(role: AccountRole): boolean {
  return role === "creator" || TALENT_MANAGERS_ENABLED;
}

export const ROLE_UNAVAILABLE_MESSAGE =
  "Talent manager accounts are not available yet.";

/**
 * Page metadata for a talent manager page. While the feature is off the
 * page answers "not found", and must not give itself away in the tab title.
 */
export function talentManagerMetadata(metadata: Metadata): Metadata {
  return TALENT_MANAGERS_ENABLED
    ? metadata
    : { robots: { index: false, follow: false } };
}
