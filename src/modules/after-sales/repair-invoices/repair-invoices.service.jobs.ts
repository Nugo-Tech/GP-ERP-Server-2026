import type { Prisma, RepairJobAction, RepairReceivedNoteStatus, RepairStatus } from "#generated/prisma/client.js"
import { NotFoundError } from "#http/errors.js"
import type { Actor } from "#security/auth.plugin.js"
import { recordJobEvent } from "#modules/after-sales/repair-received-notes/repair-received-notes.service.history.js"
import { LIVE_STATUSES } from "./repair-invoices.rules.js"

// The repair job behind a repair invoice and a repair quotation (modules/after-sales/repair-quotations): locked before
// its document (note, repair, quotation, invoice), and every step written to its history.

export type Tx = Prisma.TransactionClient

export interface Job {
  note: { id: number; status: RepairReceivedNoteStatus; customerId: string | null; isNonGp: boolean }
  repair: { id: number; repairNumber: string; status: RepairStatus; serviceCharge: Prisma.Decimal | null }
}

/** Locks the repair's note, then the repair (the order every repair job change locks them in), and returns both. */
export async function lockJob(tx: Tx, repairId: number): Promise<Job> {
  const found = await tx.repair.findUnique({ where: { id: repairId }, select: { repairReceivedNoteId: true, isDeleted: true } })
  if (!found || found.isDeleted) throw new NotFoundError("Repair", String(repairId))
  await tx.$executeRaw`SELECT 1 FROM "RepairReceivedNote" WHERE id = ${found.repairReceivedNoteId} FOR UPDATE`
  await tx.$executeRaw`SELECT 1 FROM "Repair" WHERE id = ${repairId} FOR UPDATE`
  const note = await tx.repairReceivedNote.findUniqueOrThrow({
    where: { id: found.repairReceivedNoteId },
    select: { id: true, status: true, customerId: true, isNonGp: true },
  })
  const repair = await tx.repair.findUniqueOrThrow({ where: { id: repairId }, select: { id: true, repairNumber: true, status: true, serviceCharge: true } })
  return { note, repair }
}

/** The repair's invoice that isn't cancelled (at most one, Invoice_repairId_live_key), or null. */
export function findLiveInvoice(tx: Tx, repairId: number) {
  return tx.invoice.findFirst({ where: { repairId, status: { in: [...LIVE_STATUSES] } }, select: { draftNumber: true, invoiceNumber: true } })
}

/**
 * Moves the repair and its note to their new statuses (the same ones when the step doesn't change them, which still
 * tells open pages through their live events) and writes the step to the job's history.
 */
export async function recordJobStep(
  tx: Tx,
  { note, repair }: Job,
  action: RepairJobAction,
  to: { note: RepairReceivedNoteStatus; repair: RepairStatus },
  actor: Actor,
  reason?: string,
) {
  const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
  await tx.repair.update({ where: { id: repair.id }, data: { status: to.repair, ...modified } })
  await tx.repairReceivedNote.update({ where: { id: note.id }, data: { status: to.note, ...modified } })
  await recordJobEvent(tx, { repairReceivedNoteId: note.id, repairId: repair.id, action, fromStatus: note.status, toStatus: to.note, reason }, actor)
}
