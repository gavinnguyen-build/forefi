"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { ActionError } from "@/lib/db";
import { approveMembers, rejectMember } from "@/lib/matches";
import { UUID_RE } from "@/lib/orders";
import { requireAdmin } from "@/lib/session";

function uuid(v: FormDataEntryValue | null, what: string): string {
  if (typeof v !== "string" || !UUID_RE.test(v)) throw new ActionError("bad_input", `Missing ${what}.`);
  return v;
}

async function run(fn: () => Promise<string>): Promise<never> {
  let to: string;
  try {
    to = `/matches?ok=${encodeURIComponent(await fn())}`;
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    to = `/matches?error=${encodeURIComponent(e.message)}`;
  }
  revalidatePath("/matches");
  redirect(to);
}

/** Approve one or more pending members of a group (verdict `same`, verified). */
export async function approveMatchAction(fd: FormData): Promise<void> {
  const admin = await requireAdmin();
  await run(async () => {
    const groupId = uuid(fd.get("group_id"), "group");
    const marketIds = fd.getAll("market_id").map((v) => uuid(v, "market"));
    await approveMembers({ groupId, marketIds, confirmed: fd.get("confirm_rules") === "equivalent", admin });
    return marketIds.length === 1 ? "Approved." : `Approved ${marketIds.length} markets.`;
  });
}

/** Reject one pending member (verdict `different`, verified) — it will never be routed with the group. */
export async function rejectMatchAction(fd: FormData): Promise<void> {
  const admin = await requireAdmin();
  await run(async () => {
    await rejectMember({ groupId: uuid(fd.get("group_id"), "group"), marketId: uuid(fd.get("market_id"), "market"), admin });
    return "Rejected.";
  });
}
