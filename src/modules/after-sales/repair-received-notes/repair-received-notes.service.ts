import type { Prisma, RepairReceivedNoteStatus, RepairStatus } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, ForbiddenError, NotFoundError } from "#http/errors.js"
import { paginate, searchWords } from "#http/pagination.js"
import { documentMadeWith } from "#http/requestKey.js"
import type { Actor } from "#security/auth.plugin.js"
import type { PermissionKey } from "#security/permissions.js"
import { dropdownUsers } from "#modules/admin/dropdowns/dropdowns.service.js"
import { nextDocumentNumber } from "#modules/system/numbers/numbers.service.js"
import { assertReferencesFit, referenceNumbers, unitSaleProblem } from "#modules/sales/quotations/quotations.service.references.js"
import { holdParts, releaseParts, releasePicks, repairParts, returnParts, type RepairRef } from "#modules/after-sales/repairs/repairs.service.parts.js"
import { assertNotInvoiced, assertTechnician } from "#modules/after-sales/repairs/repairs.service.js"
import { assertNoOpenQuotation } from "#modules/after-sales/repair-quotations/repair-quotations.service.invoice.js"
import { lockUnitRows } from "#modules/warehouse/serial-items/serial-items.service.units.js"
import { ItemAlreadyInRepairError, RepairReceivedNoteStatusError } from "./repair-received-notes.errors.js"
import { jobHistory, recordJobEvent, statusCancelledAt } from "./repair-received-notes.service.history.js"
import { allows, customerProblems, OPEN_STATUSES, reopenStatus, requesterProblems, type RepairReceivedNoteAction } from "./repair-received-notes.rules.js"
import type {
  CreateRepairReceivedNoteBody,
  ListRepairReceivedNotesQuery,
  RepairReceivedNoteItemInput,
  UpdateRepairReceivedNoteBody,
} from "./repair-received-notes.schema.js"

// Repair received notes (docs/plans/after-sales.md, steps 1 and 3): an item a customer brings in for repair, the old RRN.
// Saved as received; Confirm Repair makes it repairConfirmed; making its repair (modules/after-sales/repairs) repairCreated, and
// completing it repairCompleted. The note is the head of the repair job (plan D20): cancelling it cancels the whole job
// (its repair too, giving the parts back), and reopening brings the job back where it was. Its status changes only in
// the transaction that causes it (D9), and every step is written to the job's history. An item's serial that the
// system knows links its unit, which fills the product and shows the invoice, customer and warranty it was sold with.
// Locks, in this order: the note, its repair, the products (stock), then units.

type Tx = Prisma.TransactionClient
type UnitWithSale = Prisma.SerialItemGetPayload<{ select: typeof unitWithSaleSelect }>

// A clock a little ahead on the user's computer isn't a time in the future.
const CLOCK_SLACK_MS = 5 * 60_000

const person = { select: { id: true, name: true } } as const
// The phone and email are printed.
const technician = { select: { id: true, name: true, phone: true, email: true } } as const
const customerSummary = { select: { id: true, code: true, name: true } } as const

const noteSummaryInclude = {
  customer: customerSummary,
  receivedBy: technician,
  creator: person,
  items: { where: { isDeleted: false }, orderBy: { lineNo: "asc" }, select: { model: true, serialNumber: true } },
} satisfies Prisma.RepairReceivedNoteInclude

// A unit with what a repair needs to know: its product, and the invoice (with customer and warranty) it was sold on.
const unitWithSaleSelect = {
  id: true,
  serialNumber: true,
  status: true,
  productId: true,
  product: { select: { id: true, sku: true, title: true } },
  invoice: {
    select: {
      id: true,
      invoiceNumber: true,
      customer: customerSummary,
      items: { where: { isDeleted: false }, select: { productId: true, warrantyEndsAt: true } },
    },
  },
} satisfies Prisma.SerialItemSelect

const noteDetailInclude = {
  ...noteSummaryInclude,
  // What the printed note shows of a GP customer.
  customer: { select: { ...customerSummary.select, phones: true, email: true, houseNumber: true, street: true, city: true, district: true } },
  items: {
    where: { isDeleted: false },
    orderBy: { lineNo: "asc" },
    include: { product: { select: { sku: true, title: true } }, serialItem: { select: unitWithSaleSelect } },
  },
  confirmer: person,
  canceller: person,
  repair: { select: { id: true, repairNumber: true, status: true } },
  events: jobHistory,
} satisfies Prisma.RepairReceivedNoteInclude

// What assertUnitsFit needs to know of a unit's sale.
const unitSaleSelect = {
  serialNumber: true,
  status: true,
  invoiceId: true,
  invoice: { select: { invoiceNumber: true, status: true, customerId: true } },
} satisfies Prisma.SerialItemSelect

/** Who a note's item belongs to: the note's customer and the invoice it was sold on. */
interface Owner {
  isNonGp: boolean
  customerId: string | null
  oldInvoiceId: number | null
}

/** The unit as the API shows it: its invoice without the lines, and the warranty end of its product's line. */
function toSerialUnit({ invoice, productId, ...unit }: UnitWithSale) {
  const warrantyEnds = (invoice?.items ?? []).flatMap((line) => (line.productId === productId && line.warrantyEndsAt ? [line.warrantyEndsAt.getTime()] : []))
  return {
    ...unit,
    invoice: invoice && { id: invoice.id, invoiceNumber: invoice.invoiceNumber, customer: invoice.customer },
    warrantyEndsAt: warrantyEnds.length > 0 ? new Date(Math.max(...warrantyEnds)) : null,
  }
}

/** Locks the note row and returns it. */
async function lockNote(tx: Tx, id: number) {
  await tx.$executeRaw`SELECT 1 FROM "RepairReceivedNote" WHERE id = ${id} FOR UPDATE`
  const note = await tx.repairReceivedNote.findUnique({ where: { id } })
  if (!note || note.isDeleted) throw new NotFoundError("Repair received note", String(id))
  return note
}

/** The note's repair, locked (after the note), or null when it has none. */
async function lockRepairOf(tx: Tx, repairReceivedNoteId: number) {
  const [lockedRepair] = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM "Repair" WHERE "repairReceivedNoteId" = ${repairReceivedNoteId} FOR UPDATE`
  if (!lockedRepair) return null
  return tx.repair.findUniqueOrThrow({ where: { id: lockedRepair.id }, select: { id: true, repairNumber: true, status: true } })
}

/** When the item came in: the time given (not in the future), or now. */
function receivedTime(receivedAt: Date | undefined) {
  const now = new Date()
  if (!receivedAt) return now
  if (receivedAt.getTime() > now.getTime() + CLOCK_SLACK_MS) throw new BadRequestError("The item can't be received in the future")
  return receivedAt
}

/** The units on the note's items. */
async function unitIdsOnNote(tx: Tx, noteId: number) {
  const items = await tx.repairReceivedNoteItem.findMany({
    where: { repairReceivedNoteId: noteId, isDeleted: false, serialItemId: { not: null } },
    select: { serialItemId: true },
  })
  return items.map((item) => item.serialItemId!)
}

/**
 * The unit each item's serial belongs to, locked, or null for an item without a serial the system knows (`noteId`: the
 * note being edited, null on create). A unit must have been sold to the note's customer on its invoice (assertUnitsFit)
 * and must not be in for repair on another open note (409).
 */
async function lockItemUnits(tx: Tx, items: readonly RepairReceivedNoteItemInput[], noteId: number | null, owner: Owner) {
  const itemUnitIds = await Promise.all(items.map(async (item) => (item.serialNumber === null ? null : await findUnitId(tx, item.serialNumber))))
  const knownUnitIds = itemUnitIds.filter((unitId) => unitId !== null)
  const unitIds = [...new Set(knownUnitIds)].toSorted((a, b) => a - b)
  await lockUnitRows(tx, unitIds)
  if (unitIds.length !== knownUnitIds.length) throw new BadRequestError("The same unit is on two items")
  await assertUnitsFit(tx, unitIds, owner)
  const units = await tx.serialItem.findMany({ where: { id: { in: unitIds } }, select: { id: true, serialNumber: true, productId: true } })
  await assertNotInRepairElsewhere(tx, unitIds, noteId)
  return itemUnitIds.map((unitId) => units.find((unit) => unit.id === unitId) ?? null)
}

/**
 * The rows to save for the items (`noteId`: the note being edited, null on create). A known serial links its unit
 * (lockItemUnits), whose product the item then is (400 if another product was picked). A product's title and category
 * are copied into model and category.
 */
async function itemRows(tx: Tx, items: readonly RepairReceivedNoteItemInput[], noteId: number | null, owner: Owner) {
  const itemUnits = await lockItemUnits(tx, items, noteId, owner)

  const productIds = [...items.map((item) => item.productId), ...itemUnits.map((unit) => unit?.productId ?? null)].filter((productId) => productId !== null)
  const products = await tx.product.findMany({
    where: { id: { in: [...new Set(productIds)] } },
    select: { id: true, sku: true, title: true, isDeleted: true, category: { select: { name: true } } },
  })

  return items.map((item, index) => {
    const unit = itemUnits[index] ?? null
    if (unit && item.productId !== null && item.productId !== unit.productId) {
      const sku = products.find((product) => product.id === unit.productId)?.sku ?? unit.productId
      throw new BadRequestError(`Serial ${unit.serialNumber} is a ${sku}, not the product picked`)
    }
    const productId = unit?.productId ?? item.productId
    if (productId === null && item.model === null) {
      throw new BadRequestError(`Serial ${item.serialNumber} isn't a unit the system knows: pick the product or type the model`)
    }
    const product = productId === null ? null : products.find((candidate) => candidate.id === productId)
    // A unit's product is what it is, even if deleted since; a product picked by hand must be a current one.
    if (productId !== null && (!product || (!unit && product.isDeleted))) throw new BadRequestError(`Product ${productId} doesn't exist or is deleted`)
    return {
      lineNo: index + 1,
      productId,
      model: product ? product.title : item.model!,
      category: product ? product.category.name : item.category,
      serialItemId: unit?.id ?? null,
      serialNumber: unit?.serialNumber ?? item.serialNumber,
      accessoriesReceived: item.accessoriesReceived,
    }
  })
}

/**
 * Cancels the job's repair: a completed one's used parts come back on hand first; then every held part is given back and
 * its scanned units are freed.
 */
async function cancelRepair(tx: Tx, repair: RepairRef & { status: RepairStatus }, now: Date, actor: Actor) {
  if (repair.status === "completed") await returnParts(tx, repair, "Repair cancelled", actor)
  const parts = await repairParts(tx, repair.id)
  await releaseParts(tx, repair, parts, "Repair cancelled", actor)
  await releasePicks(tx, repair.id, actor)
  await tx.repair.update({
    where: { id: repair.id },
    data: { status: "cancelled", completedBy: null, completedAt: null, modifiedBy: actor.id, modifiedAt: now },
  })
}

export function listRepairReceivedNotes({ q, since, status, ...page }: ListRepairReceivedNotesQuery) {
  const where: Prisma.RepairReceivedNoteWhereInput = {
    AND: [
      ...searchWords(q).map((word) => {
        const contains = { contains: word, mode: "insensitive" as const }
        return {
          OR: [
            { repairReceivedNoteNumber: contains },
            { customerName: contains },
            // Who brought it in, so every claim one person made can be found.
            { requesterName: contains },
            { requesterPhone: contains },
            { customer: { OR: [{ code: contains }, { name: contains }] } },
            { items: { some: { isDeleted: false, OR: [{ model: contains }, { serialNumber: contains }] } } },
          ],
        }
      }),
      since ? { OR: [{ createdAt: { gte: since } }, { status: { in: OPEN_STATUSES } }] } : {},
    ],
    ...(status && { status }),
    isDeleted: false,
  }
  return paginate(
    page,
    (args) => db.repairReceivedNote.findMany({ where, include: noteSummaryInclude, orderBy: { id: "desc" }, ...args }),
    () => db.repairReceivedNote.count({ where }),
  )
}

/** List rows of just these notes, e.g. the ones a live `repairReceivedNote` event named. */
export function listRepairReceivedNotesByIds(ids: number[]) {
  return db.repairReceivedNote.findMany({
    where: { id: { in: ids }, isDeleted: false },
    include: noteSummaryInclude,
    orderBy: { id: "desc" },
  })
}

export async function getRepairReceivedNote(id: number) {
  const note = await db.repairReceivedNote.findUnique({ where: { id }, include: noteDetailInclude })
  if (!note || note.isDeleted) throw new NotFoundError("Repair received note", String(id))
  return { ...note, items: note.items.map(({ serialItem, ...item }) => ({ ...item, serialItem: serialItem && toSerialUnit(serialItem) })) }
}

/** The users who can take items in (Admin → Dropdowns, TECHNICIAN). */
export const listTechnicians = () => dropdownUsers("TECHNICIAN")

/** The unit with this serial, or with an accessory of this serial (ignoring case); null when there is none. Also used by troubleshoots. */
export async function findUnitId(reader: Tx | typeof db, serialNumber: string) {
  const key = serialNumber.toUpperCase()
  const [row] = await reader.$queryRaw<{ id: number }[]>`
    SELECT s.id FROM "SerialItem" s WHERE NOT s."isDeleted" AND upper(s."serialNumber") = ${key}
    UNION
    SELECT a."serialItemId" AS id FROM "SerialItemAccessory" a WHERE NOT a."isDeleted" AND upper(a."serialNumber") = ${key}
    LIMIT 1`
  return row?.id ?? null
}

/** The unit a serial (or an accessory's serial) belongs to, for the form to fill the product, customer and invoice. */
export async function lookUpSerial(serialNumber: string) {
  const unitId = await findUnitId(db, serialNumber)
  const unit = unitId === null ? null : await db.serialItem.findUnique({ where: { id: unitId }, select: unitWithSaleSelect })
  if (!unit) throw new NotFoundError("Serial number", serialNumber)
  return toSerialUnit(unit)
}

/** Saved as received. */
export async function createRepairReceivedNote({ items, receivedAt, ...fields }: CreateRepairReceivedNoteBody, actor: Actor, requestKey?: string) {
  const { id } = await db.$transaction(async (tx) => {
    const existingNoteId = await documentMadeWith(tx, "RepairReceivedNote", requestKey)
    if (existingNoteId) return { id: existingNoteId }
    await assertTechnician(tx, fields.receivedById)
    const owner = { isNonGp: fields.isNonGp, customerId: fields.customerId, oldInvoiceId: fields.oldInvoiceId }
    await assertInvoiceFits(tx, owner)
    const rows = await itemRows(tx, items, null, owner)
    const note = await tx.repairReceivedNote.create({
      data: {
        ...fields,
        ...(await referenceNumbers({ oldInvoiceId: fields.oldInvoiceId }, tx)),
        repairReceivedNoteNumber: await nextDocumentNumber(tx, "RN", actor.branchId),
        requestKey,
        receivedAt: receivedTime(receivedAt),
        branchId: actor.branchId,
        createdBy: actor.id,
      },
    })
    await tx.repairReceivedNoteItem.createMany({ data: rows.map((row) => ({ ...row, repairReceivedNoteId: note.id, createdBy: actor.id })) })
    await recordJobEvent(tx, { repairReceivedNoteId: note.id, action: "received", fromStatus: null, toStatus: "received" }, actor)
    return note
  })
  return getRepairReceivedNote(id)
}

/** While received only. `items` replaces every item. The customer rules are checked against the note as it will be. */
export async function updateRepairReceivedNote(id: number, { items, receivedAt, ...fields }: UpdateRepairReceivedNoteBody, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockNote(tx, id)
    assertStatus(note, "edit", "edited")
    const noteAfter = { ...note, ...fields }
    const owner = { isNonGp: noteAfter.isNonGp, customerId: noteAfter.customerId, oldInvoiceId: noteAfter.oldInvoiceId }
    const problems = { ...customerProblems(noteAfter), ...requesterProblems(noteAfter) }
    if (Object.keys(problems).length > 0) throw new BadRequestError(Object.values(problems).join(". "), problems)
    if (fields.receivedById !== undefined && fields.receivedById !== note.receivedById) await assertTechnician(tx, fields.receivedById)
    // Who the item belongs to changed: the invoice, and the units already on the note, must still fit.
    const isOwnerChanged = owner.isNonGp !== note.isNonGp || owner.customerId !== note.customerId || owner.oldInvoiceId !== note.oldInvoiceId
    if (isOwnerChanged) {
      await assertInvoiceFits(tx, owner)
      if (!items) await assertUnitsFit(tx, await unitIdsOnNote(tx, id), owner)
    }

    const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
    if (items) {
      const rows = await itemRows(tx, items, id, owner)
      await tx.repairReceivedNoteItem.updateMany({ where: { repairReceivedNoteId: id, isDeleted: false }, data: { isDeleted: true, ...modified } })
      await tx.repairReceivedNoteItem.createMany({ data: rows.map((row) => ({ ...row, repairReceivedNoteId: id, createdBy: actor.id })) })
    }
    await tx.repairReceivedNote.update({
      where: { id },
      data: {
        ...fields,
        ...(await referenceNumbers({ oldInvoiceId: fields.oldInvoiceId }, tx)),
        ...(receivedAt && { receivedAt: receivedTime(receivedAt) }),
        ...modified,
      },
    })
  })
  return getRepairReceivedNote(id)
}

/** Confirm Repair: the item will be repaired. */
export async function confirmRepair(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockNote(tx, id)
    assertStatus(note, "confirm", "confirmed")
    const now = new Date()
    await tx.repairReceivedNote.update({
      where: { id },
      data: { status: "repairConfirmed", confirmedBy: actor.id, confirmedAt: now, modifiedBy: actor.id, modifiedAt: now },
    })
    await recordJobEvent(tx, { repairReceivedNoteId: id, action: "confirmed", fromStatus: note.status, toStatus: "repairConfirmed" }, actor)
  })
  return getRepairReceivedNote(id)
}

/**
 * Cancels the whole job, with a reason (plan D20): the note, and its repair if made (cancelRepair). A job whose repair
 * has an invoice that isn't cancelled is refused (409 REPAIR_INVOICED): the invoice is cancelled first; so is one whose
 * repair has an open quotation (409 QUOTATION_OPEN), which the customer may have paid. Cancelling one whose repair is
 * completed (its parts already left stock) is a guard (REPAIR_RECEIVED_NOTES.CANCEL_COMPLETED, D27).
 */
export async function cancelJob(id: number, reason: string, actor: Actor, granted: readonly PermissionKey[]) {
  await db.$transaction(async (tx) => {
    const note = await lockNote(tx, id)
    assertStatus(note, "cancel", "cancelled")
    const repair = await lockRepairOf(tx, id)
    if (repair) {
      await assertNotInvoiced(tx, repair)
      await assertNoOpenQuotation(tx, { repairId: repair.id }, repair.repairNumber, "cancel the quotation first")
    }
    if (repair?.status === "completed" && !granted.includes("REPAIR_RECEIVED_NOTES.CANCEL_COMPLETED")) {
      throw new ForbiddenError(
        "REPAIR_RECEIVED_NOTES.CANCEL_COMPLETED",
        "You may not cancel a job whose repair is completed (its spare parts have left stock): ask someone who may",
      )
    }
    const now = new Date()
    if (repair && repair.status !== "cancelled") await cancelRepair(tx, repair, now, actor)
    await tx.repairReceivedNote.update({
      where: { id },
      data: { status: "cancelled", cancelReason: reason, cancelledBy: actor.id, cancelledAt: now, modifiedBy: actor.id, modifiedAt: now },
    })
    await recordJobEvent(tx, { repairReceivedNoteId: id, repairId: repair?.id, action: "cancelled", fromStatus: note.status, toStatus: "cancelled", reason }, actor)
  })
  return getRepairReceivedNote(id)
}

/**
 * Reopens a cancelled job, with a reason, back to the step it was cancelled at (reopenStatus): a repair comes back in
 * progress with its parts held again (409 NOT_ENOUGH_STOCK naming the part when one was sold meanwhile); its units are
 * scanned again. The item must still fit the note (its invoice, and not in for repair on another open note).
 */
export async function reopenJob(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockNote(tx, id)
    assertStatus(note, "reopen", "reopened")
    const repair = await lockRepairOf(tx, id)
    // A job that had a repair always comes back with it in progress (one repair per note, ever).
    const reopenedStatus = repair ? "repairCreated" : reopenStatus(await statusCancelledAt(tx, id), note.confirmedAt !== null)

    const now = new Date()
    if (repair) {
      const parts = await repairParts(tx, repair.id)
      await holdParts(tx, repair, parts, "Repair reopened", actor)
      await tx.repair.update({ where: { id: repair.id }, data: { status: "inProgress", modifiedBy: actor.id, modifiedAt: now } })
    }
    // The item must still fit the note. Its units are locked after the products the parts locked, as everywhere.
    const owner = { isNonGp: note.isNonGp, customerId: note.customerId, oldInvoiceId: note.oldInvoiceId }
    await assertInvoiceFits(tx, owner)
    const unitIds = await unitIdsOnNote(tx, id)
    await lockUnitRows(tx, unitIds)
    await assertUnitsFit(tx, unitIds, owner)
    await assertNotInRepairElsewhere(tx, unitIds, id)

    await tx.repairReceivedNote.update({
      where: { id },
      data: { status: reopenedStatus, cancelReason: null, cancelledBy: null, cancelledAt: null, modifiedBy: actor.id, modifiedAt: now },
    })
    await recordJobEvent(tx, { repairReceivedNoteId: id, repairId: repair?.id, action: "reopened", fromStatus: "cancelled", toStatus: reopenedStatus, reason }, actor)
  })
  return getRepairReceivedNote(id)
}

/** 409 REPAIR_RECEIVED_NOTE_STATUS unless the note is in a status the action is allowed from (STATUSES_FOR). */
function assertStatus(note: { repairReceivedNoteNumber: string; status: RepairReceivedNoteStatus }, action: RepairReceivedNoteAction, words: string) {
  if (!allows(action, note.status)) throw new RepairReceivedNoteStatusError(note.repairReceivedNoteNumber, note.status, words)
}

/** Refuses an invoice the item can't have been sold on to the note's customer (400, assertReferencesFit). */
async function assertInvoiceFits(tx: Tx, owner: Owner) {
  await assertReferencesFit({ buyerId: owner.customerId ?? undefined, oldInvoiceId: owner.oldInvoiceId, oldSerialItemId: null }, tx)
}

/**
 * Refuses a unit that the note's customer didn't buy on the note's invoice (400): one not sold, sold to someone else, a
 * GP unit on a non-GP note, or one on another invoice. One note is about one invoice, so a GP note with a unit must
 * link the invoice it was sold on (Find the purchase sets both). The customer is always the buyer; someone else who
 * brings it in (an end user of a dealer's sale) is recorded as the requester.
 */
async function assertUnitsFit(tx: Tx, unitIds: number[], owner: Owner) {
  if (unitIds.length === 0) return
  const units = await tx.serialItem.findMany({ where: { id: { in: unitIds } }, select: unitSaleSelect })
  for (const unit of units) {
    const problem =
      unitSaleProblem(unit, { buyerId: owner.customerId ?? undefined, invoiceId: owner.oldInvoiceId }) ??
      (owner.isNonGp
        ? `Serial ${unit.serialNumber} was sold by Gunda Power on invoice ${unit.invoice!.invoiceNumber}: take it in as a GP item, with that invoice's customer`
        : null) ??
      (owner.oldInvoiceId === null
        ? `Serial ${unit.serialNumber} was sold on invoice ${unit.invoice!.invoiceNumber}: find the purchase, so the note is for that invoice`
        : null)
    if (problem) throw new BadRequestError(problem)
  }
}

/** Refuses (409) a unit that is in for repair on another open note than `noteId` (null: a new note). */
async function assertNotInRepairElsewhere(tx: Tx, unitIds: readonly number[], noteId: number | null) {
  if (unitIds.length === 0) return
  const inRepair = await tx.repairReceivedNoteItem.findFirst({
    where: {
      serialItemId: { in: [...unitIds] },
      isDeleted: false,
      repairReceivedNote: { status: { in: OPEN_STATUSES }, isDeleted: false, ...(noteId !== null && { id: { not: noteId } }) },
    },
    select: { serialNumber: true, repairReceivedNote: { select: { repairReceivedNoteNumber: true } } },
  })
  if (inRepair) throw new ItemAlreadyInRepairError(inRepair.serialNumber!, inRepair.repairReceivedNote.repairReceivedNoteNumber)
}
