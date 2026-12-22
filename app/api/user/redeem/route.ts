import { NextRequest, NextResponse } from "next/server";
import { HOUR, limitRequest, textField } from "@/lib/requestGuard";
import { createRedemptionRequest, getDeletionStatus, isGoogleLinked, listUserRedemptions } from "@/lib/db";
import { authError, requireUser } from "@/lib/userAuth";
import { getUrlSigner } from "@/lib/b2";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const auth = await requireUser(req, searchParams.get("userId")?.trim());
    if (!auth.ok) return auth.response;

    const redemptions = await listUserRedemptions(auth.userId);
    const sign = await getUrlSigner("payouts", redemptions.map((r) => r.receiptUrl || ""), {
      scope: "file",
    });
    return NextResponse.json({
      items: redemptions.map((r) => ({ ...r, receiptUrl: r.receiptUrl ? sign(r.receiptUrl) : r.receiptUrl })),
    });
  } catch (err: unknown) {
    console.error("Failed to list redemptions:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const auth = await requireUser(req, body?.userId);
    if (!auth.ok) return auth.response;
    const limited = await limitRequest([{ key: `redeem:${auth.userId}`, max: 5, windowMs: HOUR }]);
    if (limited) return limited;

    // No new payouts while the account is scheduled for deletion.
    if ((await getDeletionStatus(auth.userId))?.deletionDueAt) {
      return authError(
        409,
        "ACCOUNT_DELETION_PENDING",
        "Your account is scheduled for deletion. Keep your account first to redeem coins."
      );
    }

    // Optional anti-fraud rule: only accounts with a linked Google account can cash out.
    if (process.env.REDEEM_REQUIRE_GOOGLE === "true" && !(await isGoogleLinked(auth.userId))) {
      return authError(403, "GOOGLE_LINK_REQUIRED", "Link your Google account before redeeming coins.");
    }

    const coinsAmount = Number(body?.coinsAmount);
    const paymentMethod = textField(body?.paymentMethod, 40);
    const accountTitle = textField(body?.accountTitle, 80);
    // Wallet numbers and IBANs: letters, digits, spaces and dashes only.
    const rawNumber = textField(body?.accountNumber, 40);
    const accountNumber = rawNumber && /^[A-Za-z0-9 -]{4,40}$/.test(rawNumber) ? rawNumber : null;
    // Optional; null = sent but invalid.
    const bankName = body?.bankName == null || body?.bankName === "" ? undefined : textField(body.bankName, 80);

    if (!coinsAmount || !paymentMethod || !accountTitle || !accountNumber || bankName === null) {
      return NextResponse.json(
        {
          error:
            "coinsAmount, paymentMethod, accountTitle and a valid accountNumber are required (title up to 80 characters, number up to 40 letters/digits)",
        },
        { status: 400 }
      );
    }

    if (!Number.isInteger(coinsAmount) || coinsAmount <= 0) {
      return NextResponse.json({ error: "coinsAmount must be a positive whole number" }, { status: 400 });
    }

    // ?lite=1: skip the 30-transaction history in the returned profile (load it from /api/user/transactions).
    const options = { includeTransactions: new URL(req.url).searchParams.get("lite") !== "1" };
    const result = await createRedemptionRequest(
      { userId: auth.userId, coinsAmount, paymentMethod, accountTitle, accountNumber, bankName },
      options
    );

    if (!result.success) {
      return NextResponse.json(result, { status: 400 });
    }

    return NextResponse.json(result);
  } catch (err: unknown) {
    console.error("Failed to process redemption request:", err);
    return NextResponse.json(
      { error: "Internal server error processing redemption request" },
      { status: 500 }
    );
  }
}
