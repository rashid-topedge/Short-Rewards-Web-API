import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/userAuth";
import { unblock } from "@/lib/userUploads";

/** DELETE /api/user/blocks/:blockId → unblocks that creator. */
export async function DELETE(req: NextRequest, ctx: { params: Promise<{ blockId: string }> }) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const blockId = parseInt((await ctx.params).blockId, 10);
  if (!Number.isFinite(blockId)) return NextResponse.json({ error: "Invalid block id" }, { status: 400 });
  try {
    const removed = await unblock(auth.userId, blockId);
    return removed ? NextResponse.json({ unblocked: true }) : NextResponse.json({ error: "Not found" }, { status: 404 });
  } catch (err) {
    console.error("Failed to unblock:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
