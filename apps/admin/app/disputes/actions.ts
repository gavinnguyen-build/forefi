"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { ActionError } from "@/lib/db";
import { decideDispute } from "@/lib/disputes";
import { UUID_RE } from "@/lib/orders";
import { requireAdmin } from "@/lib/session";

async function decide(fd: FormData, decision: "uphold" | "reject"): Promise<never> {
  const admin = await requireAdmin();
  let to: string;
  try {
    const id = fd.get("dispute_id");
    if (typeof id !== "string" || !UUID_RE.test(id)) throw new ActionError("bad_input", "Missing dispute.");
    const r = await decideDispute({ disputeId: id, decision, admin });
    to = `/disputes?ok=${encodeURIComponent(
      r.status === "upheld" ? `Dispute upheld — proposed result is now ${r.proposedOutcome?.toUpperCase()}.` : "Dispute rejected — the proposed result stands.",
    )}`;
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    to = `/disputes?error=${encodeURIComponent(e.message)}`;
  }
  revalidatePath("/disputes");
  redirect(to);
}

/** The reporter is right: dispute `upheld`, the market's proposed outcome becomes the reporter's claim. */
export async function upholdDisputeAction(fd: FormData): Promise<void> {
  await decide(fd, "uphold");
}

/** The creator is right: dispute `rejected`, nothing else changes. */
export async function rejectDisputeAction(fd: FormData): Promise<void> {
  await decide(fd, "reject");
}
