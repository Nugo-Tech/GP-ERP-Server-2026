import { db } from "#core/db.js"
import type { Actor } from "#security/auth.plugin.js"
import { approveOnSave, recordApproval, savedStatus } from "#modules/admin/approvals/approvals.service.js"
import { GoodsReceivedNoteStatusError } from "./goods-received-notes.errors.js"
import {
  assertSomethingReceived,
  getGoodsReceivedNote,
  linesOf,
  lockGoodsReceivedNote,
  SCREEN,
  setStatus,
} from "./goods-received-notes.service.js"

// A GRN's approval, once, before its first goods go into stock (decision 7): the draft is submitted with what arrived,
// then approved or rejected. Unlike an IR or PO it isn't submitted by saving it: its deliveries are entered one by one,
// so the user says when it is ready.

/** Draft → pending, or approved at once when GRNs don't need approval. */
export async function submitGoodsReceivedNote(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockGoodsReceivedNote(tx, id)
    if (note.status === "rejected") throw new GoodsReceivedNoteStatusError(`${note.grnNumber} was rejected. Correct its deliveries before submitting it again.`)
    if (note.status !== "draft") throw new GoodsReceivedNoteStatusError(`${note.grnNumber} isn't a draft, so it can't be submitted for approval`)
    assertSomethingReceived(note, await linesOf(tx, id))

    const status = await savedStatus(SCREEN, tx)
    await setStatus(tx, id, { status }, actor)
    if (status === "approved") await approveOnSave(tx, SCREEN, id, actor)
  })
  return getGoodsReceivedNote(id)
}

export function approveGoodsReceivedNote(id: number, actor: Actor) {
  return decide(id, "approved", undefined, actor)
}

export function rejectGoodsReceivedNote(id: number, reason: string, actor: Actor) {
  return decide(id, "rejected", reason, actor)
}

/** Approves or rejects a pending GRN and records the decision in the same transaction. Moves no stock. */
async function decide(id: number, decision: "approved" | "rejected", reason: string | undefined, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockGoodsReceivedNote(tx, id)
    if (note.status !== "pending") throw new GoodsReceivedNoteStatusError(`${note.grnNumber} isn't waiting for approval`)

    await setStatus(tx, id, { status: decision }, actor)
    await recordApproval(tx, { screen: SCREEN, documentId: id, decision, ...(reason !== undefined && { reason }) }, actor)
  })
  return getGoodsReceivedNote(id)
}
