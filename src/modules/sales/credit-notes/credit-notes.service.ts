import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { NotFoundError } from "#http/errors.js"
import { paginate, searchWords } from "#http/pagination.js"
import { documentMadeWith } from "#http/requestKey.js"
import { checkExpectedTotal } from "#money/cents.js"
import type { Actor } from "#security/auth.plugin.js"
import { approveOnSave, listApprovals, recordApproval, savedStatus } from "#modules/admin/approvals/approvals.service.js"
import { nextDocumentNumber } from "#modules/system/numbers/numbers.service.js"
import { pickedWarehouse } from "#modules/warehouse/warehouses/warehouses.service.js"
import { CreditNoteInvoiceError, CreditNoteNotCancellableError, CreditNoteNotEditableError, CreditNoteNotPendingError } from "./credit-notes.errors.js"
import { assertCreditable, assertReturnedUnits, creditLines, editableCreditNoteStatuses, goodsReturnProblem } from "./credit-notes.rules.js"
import type { CreateCreditNoteBody, ListCreditNotesQuery, UpdateCreditNoteBody } from "./credit-notes.schema.js"
import { lockCreditedInvoice } from "./credit-notes.service.invoice.js"
import { returnGoods } from "./credit-notes.service.return.js"

// What a customer gets back on one finalized invoice (docs/decisions/credit-notes.md): goods that come back into a
// warehouse, or an amount only. Its amounts are shares of the invoice's stored ones (credit-notes.rules.ts). A note
// starts pending, or approved when Admin → Approvals says so; approving it is its last step: the goods go into stock,
// their units are free again and the reports count it. Until then it can be corrected or cancelled; after that nothing
// changes it. Every write locks the invoice first, then the note, so two notes can't credit the same goods or money.
// Imported old notes are approved or cancelled, so no write here reaches them.

type Tx = Prisma.TransactionClient

const APPROVAL_SCREEN = "CREDIT_NOTES"

const person = { select: { id: true, name: true } } as const

const summaryInclude = {
  invoice: { select: { id: true, invoiceNumber: true, draftNumber: true } },
  customer: { select: { id: true, code: true, name: true } },
  creator: person,
} satisfies Prisma.CreditNoteInclude

// The detail also carries what the printed credit note shows.
const detailInclude = {
  ...summaryInclude,
  invoice: { select: { ...summaryInclude.invoice.select, finalizedAt: true, grandTotal: true, isImported: true } },
  customer: {
    select: {
      id: true,
      code: true,
      name: true,
      email: true,
      phones: true,
      houseNumber: true,
      street: true,
      city: true,
      district: true,
      country: true,
      contactPerson: true,
      contactPhones: true,
      vatNumber: true,
      tinNumber: true,
    },
  },
  items: {
    where: { isDeleted: false },
    orderBy: { lineNo: "asc" },
    include: {
      product: { select: { sku: true, title: true, description: true, imageUrl: true, category: { select: { name: true } } } },
      serialItems: {
        where: { isDeleted: false },
        orderBy: { id: "asc" },
        select: {
          serialItem: {
            select: {
              id: true,
              serialNumber: true,
              palletNumber: true,
              accessories: { where: { isDeleted: false }, select: { serialNumber: true, accessory: { select: { name: true } } } },
            },
          },
        },
      },
    },
  },
  approver: person,
  canceller: person,
} satisfies Prisma.CreditNoteInclude

type NewLine = ReturnType<typeof creditLines>["lines"][number] & { units: { serialItemId: number; invoiceSerialItemId: number | null }[] }

/** Locks the note's invoice, then the note, and returns the note. 404 when it doesn't exist. */
async function lockCreditNote(tx: Tx, id: number) {
  const found = await tx.creditNote.findUnique({ where: { id }, select: { invoiceId: true, isDeleted: true } })
  if (!found || found.isDeleted) throw new NotFoundError("Credit note", String(id))
  await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${found.invoiceId} FOR UPDATE`
  await tx.$executeRaw`SELECT 1 FROM "CreditNote" WHERE id = ${id} FOR UPDATE`
  return tx.creditNote.findUniqueOrThrow({ where: { id }, select: { creditNoteNumber: true, status: true, invoiceId: true } })
}

/** Locks the invoice and works out the note's lines and amounts from what it still has to credit, the note itself left out. */
async function buildNote(tx: Tx, invoiceId: number, body: UpdateCreditNoteBody, noteId?: number) {
  const { invoice, targets, left, units } = await lockCreditedInvoice(tx, invoiceId, noteId)
  assertCreditable(invoice)
  if (body.type === "goodsReturn") {
    const problem = goodsReturnProblem(invoice)
    if (problem) throw new CreditNoteInvoiceError(problem)
  }
  const { lines, totals } = creditLines(invoice.number, targets, left, body)
  checkExpectedTotal("credit note", body.expectedGrandTotal, { lines, totals })
  if (body.type === "goodsReturn") {
    assertReturnedUnits(invoice.number, targets, units, body.items)
    await pickedWarehouse(tx, body.warehouseId)
  }
  const withUnits: NewLine[] = lines.map((line, index) => ({
    ...line,
    units: (body.type === "goodsReturn" ? body.items[index]!.serialItemIds : []).map((serialItemId) => ({
      serialItemId,
      invoiceSerialItemId: units.find((unit) => unit.id === serialItemId)?.pickId ?? null,
    })),
  }))
  return {
    customerId: invoice.customerId,
    lines: withUnits,
    header: { type: body.type, warehouseId: body.type === "goodsReturn" ? body.warehouseId : null, reason: body.reason, ...totals },
  }
}

async function saveLines(tx: Tx, creditNoteId: number, lines: readonly NewLine[], actor: Actor) {
  const items = await tx.creditNoteItem.createManyAndReturn({
    data: lines.map(({ units: _, ...line }) => ({ ...line, creditNoteId, createdBy: actor.id })),
    select: { id: true, lineNo: true },
  })
  const idOf = new Map(items.map((item) => [item.lineNo, item.id]))
  await tx.creditNoteSerialItem.createMany({
    data: lines.flatMap((line) => line.units.map((unit) => ({ ...unit, creditNoteItemId: idOf.get(line.lineNo)!, createdBy: actor.id }))),
  })
}

/** The last step of a pending note whose invoice is locked: its goods come back and it counts from now on. */
async function applyApproval(tx: Tx, id: number, actor: Actor) {
  const now = new Date()
  const note = await tx.creditNote.update({
    where: { id },
    data: { status: "approved", approvedBy: actor.id, approvedAt: now, modifiedBy: actor.id, modifiedAt: now },
    select: { id: true, creditNoteNumber: true, type: true, invoiceId: true, warehouseId: true },
  })
  if (note.type === "goodsReturn") await returnGoods(tx, note, actor)
}

/** Approves a note just saved when Admin → Approvals doesn't ask for approval of credit notes. */
async function approveUnlessRequired(tx: Tx, id: number, actor: Actor) {
  if ((await savedStatus(APPROVAL_SCREEN, tx)) !== "approved") return
  await approveOnSave(tx, APPROVAL_SCREEN, id, actor)
  await applyApproval(tx, id, actor)
}

export function listCreditNotes({ q, since, status, type, customerId, invoiceId, ...page }: ListCreditNotesQuery) {
  const where: Prisma.CreditNoteWhereInput = {
    AND: [
      // Every word must match one of these.
      ...searchWords(q).map((word) => {
        const contains = { contains: word, mode: "insensitive" as const }
        return {
          OR: [
            { creditNoteNumber: contains },
            { invoice: { invoiceNumber: contains } },
            { customer: { code: contains } },
            { customer: { name: contains } },
          ],
        }
      }),
      // A pending one still needs someone, so it stays in a list however old it is.
      since ? { OR: [{ createdAt: { gte: since } }, { status: "pending" }] } : {},
    ],
    ...(status && { status }),
    ...(type && { type }),
    ...(customerId && { customerId }),
    ...(invoiceId && { invoiceId }),
    isDeleted: false,
  }
  return paginate(
    page,
    (args) => db.creditNote.findMany({ where, include: summaryInclude, orderBy: { id: "desc" }, ...args }),
    () => db.creditNote.count({ where }),
  )
}

/** List rows of just these credit notes, e.g. the ones a live `creditNote` event named. */
export function listCreditNotesByIds(ids: number[]) {
  return db.creditNote.findMany({ where: { id: { in: ids }, isDeleted: false }, include: summaryInclude, orderBy: { id: "desc" } })
}

export async function getCreditNote(id: number) {
  const [note, approvals] = await Promise.all([db.creditNote.findUnique({ where: { id }, include: detailInclude }), listApprovals(APPROVAL_SCREEN, id)])
  if (!note || note.isDeleted) throw new NotFoundError("Credit note", String(id))
  return { ...note, approvals }
}

export async function createCreditNote({ invoiceId, ...body }: CreateCreditNoteBody, actor: Actor, requestKey?: string) {
  const id = await db.$transaction(async (tx) => {
    const existingNoteId = await documentMadeWith(tx, "CreditNote", requestKey)
    if (existingNoteId) return existingNoteId
    const { customerId, lines, header } = await buildNote(tx, invoiceId, body)
    const note = await tx.creditNote.create({
      data: {
        ...header,
        creditNoteNumber: await nextDocumentNumber(tx, "CN", actor.branchId),
        status: "pending",
        invoiceId,
        customerId,
        requestKey,
        branchId: actor.branchId,
        createdBy: actor.id,
      },
      select: { id: true },
    })
    await saveLines(tx, note.id, lines, actor)
    await approveUnlessRequired(tx, note.id, actor)
    return note.id
  })
  return getCreditNote(id)
}

/** Pending and rejected only. Replaces every line; saving a rejected note submits it again. */
export async function updateCreditNote(id: number, body: UpdateCreditNoteBody, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockCreditNote(tx, id)
    if (!editableCreditNoteStatuses.includes(note.status)) throw new CreditNoteNotEditableError(note.creditNoteNumber, note.status)
    const { lines, header } = await buildNote(tx, note.invoiceId, body, id)

    const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
    await tx.creditNoteSerialItem.updateMany({ where: { creditNoteItem: { creditNoteId: id }, isDeleted: false }, data: { isDeleted: true, ...modified } })
    await tx.creditNoteItem.updateMany({ where: { creditNoteId: id, isDeleted: false }, data: { isDeleted: true, ...modified } })
    await saveLines(tx, id, lines, actor)
    await tx.creditNote.update({ where: { id }, data: { ...header, status: "pending", ...modified } })
    await approveUnlessRequired(tx, id, actor)
  })
  return getCreditNote(id)
}

export async function approveCreditNote(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockCreditNote(tx, id)
    if (note.status !== "pending") throw new CreditNoteNotPendingError(note.creditNoteNumber, note.status)
    await recordApproval(tx, { screen: APPROVAL_SCREEN, documentId: id, decision: "approved" }, actor)
    await applyApproval(tx, id, actor)
  })
  return getCreditNote(id)
}

/** What it held of the invoice is free for another note again; it can be corrected and submitted again. */
export async function rejectCreditNote(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockCreditNote(tx, id)
    if (note.status !== "pending") throw new CreditNoteNotPendingError(note.creditNoteNumber, note.status)
    await tx.creditNote.update({ where: { id }, data: { status: "rejected", modifiedBy: actor.id, modifiedAt: new Date() } })
    await recordApproval(tx, { screen: APPROVAL_SCREEN, documentId: id, decision: "rejected", reason }, actor)
  })
  return getCreditNote(id)
}

/** Only while nothing has moved: pending or rejected. */
export async function cancelCreditNote(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockCreditNote(tx, id)
    if (!editableCreditNoteStatuses.includes(note.status)) throw new CreditNoteNotCancellableError(note.creditNoteNumber, note.status)
    const now = new Date()
    await tx.creditNote.update({
      where: { id },
      data: { status: "cancelled", cancelReason: reason, cancelledBy: actor.id, cancelledAt: now, modifiedBy: actor.id, modifiedAt: now },
    })
  })
  return getCreditNote(id)
}
