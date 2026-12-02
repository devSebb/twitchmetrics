import { NextResponse } from "next/server";
import { rateLimitOrResponse } from "@/app/api/_lib/rateLimit";
import { auth } from "@/lib/auth";
import {
  appOrigin,
  sendEmailVerification,
} from "@/server/services/email-verification";

const MESSAGES = {
  sent: "We sent a new confirmation link. Check your inbox.",
  already_confirmed: "Your email is already confirmed.",
  rate_limited: "Too many emails sent. Please try again in an hour.",
  no_email: "This account has no email address.",
} as const;

/** Sends a fresh confirmation link to the signed-in user. */
export async function POST(request: Request) {
  const rateLimited = await rateLimitOrResponse(request, "verify-email", {
    limit: 10,
    window: "3600 s",
  });
  if (rateLimited) return rateLimited;

  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json(
      { error: "Please log in first." },
      { status: 401 },
    );
  }

  try {
    const result = await sendEmailVerification({
      userId: session.user.id,
      origin: appOrigin(request),
    });
    return NextResponse.json(
      { status: result, message: MESSAGES[result] },
      { status: result === "rate_limited" ? 429 : 200 },
    );
  } catch (error) {
    console.error("[auth] confirmation email not sent", { error });
    return NextResponse.json(
      { error: "We could not send the email. Please try again." },
      { status: 502 },
    );
  }
}
