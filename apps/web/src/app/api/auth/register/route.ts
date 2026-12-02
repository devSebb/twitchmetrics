import { hash } from "bcryptjs";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@twitchmetrics/database";
import { rateLimitOrResponse } from "@/app/api/_lib/rateLimit";
import { ROLE_UNAVAILABLE_MESSAGE, isSelectableRole } from "@/lib/features";
import {
  appOrigin,
  replaceableUnconfirmedAccountId,
  sendEmailVerification,
} from "@/server/services/email-verification";

const registerSchema = z.object({
  name: z.string().trim().min(1).max(50),
  email: z
    .string()
    .email()
    .transform((value) => value.toLowerCase()),
  password: z.string().min(8).max(128),
  role: z.enum(["creator", "talent_manager"]),
});

export async function POST(request: Request) {
  const rateLimited = await rateLimitOrResponse(request, "register", {
    limit: 5,
    window: "3600 s",
  });
  if (rateLimited) return rateLimited;

  const body = (await request.json().catch(() => null)) as unknown;
  const parsed = registerSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid registration payload" },
      { status: 400 },
    );
  }

  if (!isSelectableRole(parsed.data.role)) {
    return NextResponse.json(
      { error: ROLE_UNAVAILABLE_MESSAGE },
      { status: 400 },
    );
  }

  const existingUser = await prisma.user.findUnique({
    where: { email: parsed.data.email },
    select: { id: true },
  });
  // An unconfirmed, empty account does not hold the address: whoever signs
  // up next takes it over, and only the confirmation email decides.
  const replaceableId = existingUser
    ? await replaceableUnconfirmedAccountId(parsed.data.email)
    : null;

  if (existingUser && !replaceableId) {
    return NextResponse.json(
      { error: "An account with this email already exists" },
      { status: 409 },
    );
  }

  // Take-over means a brand new account. Reusing the old row would let a
  // session opened by whoever registered first follow the address to its
  // real owner.
  const passwordHash = await hash(parsed.data.password, 12);
  const user = await prisma.$transaction(async (tx) => {
    if (replaceableId) await tx.user.delete({ where: { id: replaceableId } });
    return tx.user.create({
      data: {
        name: parsed.data.name,
        email: parsed.data.email,
        passwordHash,
        role: parsed.data.role,
        roleSelectedAt: new Date(),
      },
      select: { id: true },
    });
  });

  try {
    await sendEmailVerification({
      userId: user.id,
      origin: appOrigin(request),
    });
  } catch (error) {
    // The account exists; the "check your inbox" page can send it again.
    console.error("[auth] confirmation email not sent at sign-up", { error });
  }

  return NextResponse.json({ success: true });
}
