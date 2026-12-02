/**
 * Where a visitor was heading before sign-up sent them through email
 * confirmation and onboarding (for example "Claim this profile" on a
 * creator page). Kept in the browser so it survives those steps, including
 * a confirmation link opened in a new tab.
 */

const STORAGE_KEY = "noticed:pending-destination";
const DEFAULT_DESTINATION = "/dashboard/home";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Only same-site paths: never a redirect to another origin. */
function isSafePath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//") && !path.includes("\\");
}

export function rememberDestination(path: string): void {
  if (!isSafePath(path) || path === DEFAULT_DESTINATION) return;
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ path, savedAt: Date.now() }),
    );
  } catch {
    // Storage blocked: the visitor simply lands on the dashboard.
  }
}

/** Returns the remembered path once, then forgets it. */
export function takeDestination(): string {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    window.localStorage.removeItem(STORAGE_KEY);
    if (!raw) return DEFAULT_DESTINATION;
    const saved = JSON.parse(raw) as { path?: unknown; savedAt?: unknown };
    if (
      typeof saved.path === "string" &&
      typeof saved.savedAt === "number" &&
      Date.now() - saved.savedAt < MAX_AGE_MS &&
      isSafePath(saved.path)
    ) {
      return saved.path;
    }
  } catch {
    // Unreadable entry: fall through to the default.
  }
  return DEFAULT_DESTINATION;
}
