import { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { paginate, searchWords } from "#http/pagination.js"
import { documentMadeWith } from "#http/requestKey.js"
import type { Actor } from "#security/auth.plugin.js"
import type { PermissionKey } from "#security/permissions.js"
import { getSettings, today } from "#modules/admin/settings/settings.service.js"
import { nextDocumentNumber } from "#modules/system/numbers/numbers.service.js"
import { sameGoods } from "#modules/sales/invoices/invoices.rules.js"
import { assertActiveCustomer } from "#modules/sales/invoices/invoices.service.js"
import { cancelledStatusOf, openQuotationStatuses } from "#modules/sales/quotations/quotations.rules.js"
import { assertInvoicesCancelled, assertValidUntil } from "#modules/sales/quotations/quotations.service.js"
import { ConfirmationMismatchError, RepairInvoiceExistsError } from "#modules/after-sales/repair-invoices/repair-invoices.errors.js"
import { repairInvoiceTotals, type PartPrice } from "#modules/after-sales/repair-invoices/repair-invoices.rules.js"
import { findLiveInvoice, lockJob, recordJobStep, type Job, type Tx } from "#modules/after-sales/repair-invoices/repair-invoices.service.jobs.js"
import { partsOf, priceParts, type PriceGuard } from "#modules/after-sales/repair-invoices/repair-invoices.service.lines.js"
import { RepairStatusError } from "#modules/after-sales/repairs/repairs.errors.js"
import { makesFree } from "#modules/after-sales/repairs/repairs.rules.js"
import { assertChargeAllowed } from "#modules/after-sales/repairs/repairs.service.js"
import { PartsChangedError, QuotationWithoutDocumentError } from "./repair-quotations.errors.js"
import { keptCharge } from "./repair-quotations.rules.js"
import type { CreateRepairQuotationBody, ListRepairQuotationsQuery, UpdateRepairQuotationBody } from "./repair-quotations.schema.js"
import { assertNoOpenQuotation, assertQuotationStatus } from "./repair-quotations.service.invoice.js"

// Repair quotations (docs/plans/after-sales-quotations.md): what a repair will cost, given to the customer before its
// invoice, a `Quotation` of type service with `repairId`, numbered like every quotation and without a sales order. Its
// lines are the repair's spare parts and its charge the repair's, priced by the same functions as the repair invoice
// (repair-invoices.service.lines.ts, repairInvoiceTotals), so the invoice made from it is equal to the cent. When the
// repair's parts change, it is updated by editing it. A confirmed or free one is invoiced by POST /repair-invoices
// (repair-quotations.service.invoice.ts), its own last step. It moves no stock. Every step is written to the job's
// history, in one transaction (D9). Locks, in this order: the note, the repair, the quotation, its invoices.

const person = { select: { id: true, name: true } } as const
const noteItems = { where: { isDeleted: false }, orderBy: { lineNo: "asc" }, select: { model: true, serialNumber: true } } as const
// As the printed document shows them.
const printedNoteItems = {
  ...noteItems,
  select: { ...noteItems.select, category: true, product: { select: { sku: true } } },
} as const

const noteSummary = {
  id: true,
  repairReceivedNoteNumber: true,
  status: true,
  isNonGp: true,
  customerName: true,
  items: noteItems,
} satisfies Prisma.RepairReceivedNoteSelect

const quotationSummaryInclude = {
  customer: { select: { id: true, code: true, name: true } },
  repair: { select: { id: true, repairNumber: true, status: true, repairReceivedNote: { select: noteSummary } } },
  confirmedBy: person,
  creator: person,
} satisfies Prisma.QuotationInclude

// The detail also carries what the printed quotation shows: the customer's address, the repair and the item repaired.
const quotationDetailInclude = {
  ...quotationSummaryInclude,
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
    include: { product: { select: { sku: true, description: true, imageUrl: true, warrantyMonths: true, category: { select: { name: true } } } } },
  },
  repair: {
    select: {
      id: true,
      repairNumber: true,
      status: true,
      reportDate: true,
      technician: person,
      errorDescription: true,
      repairTypes: true,
      serviceCharge: true,
      repairReceivedNote: { select: { ...noteSummary, items: printedNoteItems, receivedAt: true, customerPhone: true, requesterName: true } },
      parts: {
        where: { isDeleted: false },
        orderBy: { lineNo: "asc" },
        select: { productId: true, quantity: true, product: { select: { sku: true, title: true, price: true } } },
      },
    },
  },
  canceller: person,
  invoices: {
    where: { isDeleted: false },
    orderBy: { id: "desc" },
    select: { id: true, draftNumber: true, invoiceNumber: true, status: true },
  },
} satisfies Prisma.QuotationInclude

/** Locks the quotation's job (null when an imported one names no repair), then the quotation. 404 for any other quotation. */
async function lockQuotation(tx: Tx, id: number) {
  const found = await tx.quotation.findUnique({ where: { id }, select: { type: true, repairId: true, isDeleted: true } })
  if (!found || found.isDeleted || found.type !== "service") throw new NotFoundError("Repair quotation", String(id))
  const job = found.repairId === null ? null : await lockJob(tx, found.repairId)
  await tx.$executeRaw`SELECT 1 FROM "Quotation" WHERE id = ${id} FOR UPDATE`
  const quotation = await tx.quotation.findUniqueOrThrow({
    where: { id },
    select: { status: true, quotationNumber: true, customerId: true, quotationDate: true, validUntil: true, serviceCharge: true, grandTotal: true },
  })
  return { job, quotation }
}

/** The quotation's job: 409 QUOTATION_WITHOUT_DOCUMENT when an imported one names no repair. */
function requireJob(job: Job | null, quotation: { quotationNumber: string }): Job {
  if (job === null) throw new QuotationWithoutDocumentError(quotation.quotationNumber, "repair")
  return job
}

/**
 * The quotation's lines and header amounts, as its invoice would have them (priceParts, repairInvoiceTotals). A part
 * already on it keeps the list price it was quoted against, as on a sales quotation.
 */
async function priceQuotation(
  tx: Tx,
  repairId: number,
  prices: readonly PartPrice[],
  current: readonly (PartPrice & { listPrice: Prisma.Decimal | null })[],
  vatRate: number,
  guard: Omit<PriceGuard, "key">,
) {
  const taxRate = new Prisma.Decimal(vatRate)
  const priced = await priceParts(tx, repairId, prices, current, taxRate, { ...guard, key: "REPAIR_QUOTATIONS.CHANGE_PRICES" })
  const lines = priced.map(({ part, line }) => {
    const currentLine = current.find((candidate) => candidate.productId === part.productId)
    return { ...line, listPrice: currentLine ? currentLine.listPrice : part.product.price }
  })
  const charge = guard.charge ?? guard.keptCharge
  return { lines, header: { serviceCharge: charge, serviceTaxRate: taxRate, ...repairInvoiceTotals(lines, charge, taxRate) } }
}

/** Writes a step of the quotation to the job's history, whose statuses it doesn't change; nothing without a job. */
async function recordStep(tx: Tx, job: Job | null, action: Parameters<typeof recordJobStep>[2], actor: Actor, reason?: string) {
  if (job) await recordJobStep(tx, job, action, { note: job.note.status, repair: job.repair.status }, actor, reason)
}

export function listRepairQuotations({ q, since, status, ...page }: ListRepairQuotationsQuery) {
  const where: Prisma.QuotationWhereInput = {
    AND: [
      // Every word must match one of these.
      ...searchWords(q).map((word) => {
        const contains = { contains: word, mode: "insensitive" as const }
        return {
          OR: [
            { quotationNumber: contains },
            { customer: { OR: [{ code: contains }, { name: contains }] } },
            { repair: { is: { repairNumber: contains } } },
            { repair: { is: { repairReceivedNote: { repairReceivedNoteNumber: contains } } } },
          ],
        }
      }),
      // An open one still needs someone, so it stays in a list however old it is.
      since ? { OR: [{ createdAt: { gte: since } }, { status: { in: openQuotationStatuses } }] } : {},
    ],
    type: "service",
    ...(status && { status }),
    isDeleted: false,
  }
  return paginate(
    page,
    (args) => db.quotation.findMany({ where, include: quotationSummaryInclude, orderBy: { id: "desc" }, ...args }),
    () => db.quotation.count({ where }),
  )
}

/** List rows of just these repair quotations, e.g. the ones a live `repairQuotation` event named (others are left out). */
export function listRepairQuotationsByIds(ids: number[]) {
  return db.quotation.findMany({
    where: { id: { in: ids }, type: "service", isDeleted: false },
    include: quotationSummaryInclude,
    orderBy: { id: "desc" },
  })
}

export async function getRepairQuotation(id: number) {
  const quotation = await db.quotation.findUnique({ where: { id }, include: quotationDetailInclude })
  if (!quotation || quotation.isDeleted || quotation.type !== "service") throw new NotFoundError("Repair quotation", String(id))
  const isOpen = openQuotationStatuses.includes(quotation.status)
  return { ...quotation, partsChanged: isOpen && quotation.repair !== null && !sameGoods(quotation.items, quotation.repair.parts) }
}

/**
 * An active quotation for a repair in progress or completed (409 REPAIR_STATUS) without an open one (409 QUOTATION_OPEN)
 * or an invoice that isn't cancelled (409 REPAIR_INVOICE_EXISTS). The customer is the note's when not sent (a non-GP note
 * has none: 400); the parts and the charge are priced as the repair invoice prices them.
 */
export async function createRepairQuotation(
  { repairId, customerId, prices, serviceCharge, quotationDate, ...fields }: CreateRepairQuotationBody,
  actor: Actor,
  granted: readonly PermissionKey[],
  requestKey?: string,
) {
  const settings = await getSettings()
  const day = quotationDate ?? today(settings.timezone)
  assertValidUntil(day, fields.validUntil)
  const { id } = await db.$transaction(async (tx) => {
    const existingQuotationId = await documentMadeWith(tx, "Quotation", requestKey)
    if (existingQuotationId) return { id: existingQuotationId }
    const job = await lockJob(tx, repairId)
    const { note, repair } = job
    if (repair.status !== "inProgress" && repair.status !== "completed") throw new RepairStatusError(repair.repairNumber, repair.status, "quoted")
    await assertNoOpenQuotation(tx, { repairId }, repair.repairNumber, "edit or cancel it instead")
    const liveInvoice = await findLiveInvoice(tx, repairId)
    if (liveInvoice) throw new RepairInvoiceExistsError(repair.repairNumber, liveInvoice.invoiceNumber ?? liveInvoice.draftNumber)
    const payingCustomerId = customerId ?? note.customerId
    if (!payingCustomerId) {
      throw new BadRequestError("Pick the customer to bill: an item that isn't Gunda Power's has no customer record", { fields: { customerId: "Required" } })
    }
    await assertActiveCustomer(payingCustomerId, tx)

    const kept = keptCharge(repair.serviceCharge, serviceCharge)
    if (kept === null) {
      throw new BadRequestError("Enter the service charge: the repair has none yet (0 when there is no charge)", { fields: { serviceCharge: "Required" } })
    }
    if (repair.serviceCharge === null) assertChargeAllowed(makesFree(note.isNonGp, null, kept), granted)
    const priced = await priceQuotation(tx, repairId, prices, [], settings.vatRate, { charge: serviceCharge, keptCharge: kept, granted })
    const quotation = await tx.quotation.create({
      data: {
        ...fields,
        quotationNumber: await nextDocumentNumber(tx, "QT", actor.branchId),
        requestKey,
        type: "service",
        repairId,
        customerId: payingCustomerId,
        salesManagerId: actor.id, // as on the repair invoice (D22): who makes it
        quotationDate: day,
        ...priced.header,
        branchId: actor.branchId,
        createdBy: actor.id,
      },
    })
    await tx.quotationItem.createMany({ data: priced.lines.map((line) => ({ ...line, quotationId: quotation.id, createdBy: actor.id })) })
    await recordStep(tx, job, "quotationCreated", actor)
    return quotation
  })
  return getRepairQuotation(id)
}

/**
 * Active or expired only. Sending `prices` or `serviceCharge` (an empty `prices` will do) reads the lines again from the
 * repair's parts and prices every one with the current product cost and VAT rate; a part whose price isn't sent keeps
 * its own.
 */
export async function updateRepairQuotation(
  id: number,
  { prices, serviceCharge, ...fields }: UpdateRepairQuotationBody,
  actor: Actor,
  granted: readonly PermissionKey[],
) {
  const { vatRate } = await getSettings()
  await db.$transaction(async (tx) => {
    const { job, quotation } = await lockQuotation(tx, id)
    assertQuotationStatus(quotation, "edit", "edited")
    const { note, repair } = requireJob(job, quotation)
    assertValidUntil(fields.quotationDate ?? quotation.quotationDate, fields.validUntil === undefined ? quotation.validUntil : fields.validUntil)
    if (fields.customerId !== undefined && fields.customerId !== quotation.customerId) await assertActiveCustomer(fields.customerId, tx)

    const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
    let header = {}
    if (prices !== undefined || serviceCharge !== undefined) {
      const currentLines = await tx.quotationItem.findMany({
        where: { quotationId: id, isDeleted: false },
        select: { productId: true, unitPrice: true, listPrice: true },
      })
      if (repair.serviceCharge === null) assertChargeAllowed(makesFree(note.isNonGp, quotation.serviceCharge, serviceCharge), granted)
      const kept = keptCharge(repair.serviceCharge, serviceCharge, quotation.serviceCharge)!
      const priced = await priceQuotation(tx, repair.id, prices ?? [], currentLines, vatRate, { charge: serviceCharge, keptCharge: kept, granted })
      await tx.quotationItem.updateMany({ where: { quotationId: id, isDeleted: false }, data: { isDeleted: true, ...modified } })
      await tx.quotationItem.createMany({ data: priced.lines.map((line) => ({ ...line, quotationId: id, createdBy: actor.id })) })
      header = priced.header
    }
    await tx.quotation.update({ where: { id }, data: { ...fields, ...header, ...modified } })
  })
  return getRepairQuotation(id)
}

/**
 * The customer paid, or was given credit: refused (409 PARTS_CHANGED) while the repair's parts aren't the ones quoted. A
 * 0.00 one has nothing to confirm (409 CONFIRMATION_MISMATCH).
 */
export async function confirmRepairQuotation(id: number, kind: "payment" | "credit", actor: Actor) {
  await db.$transaction(async (tx) => {
    const { job, quotation } = await lockQuotation(tx, id)
    assertQuotationStatus(quotation, "confirm", `${kind} confirmed`)
    const { repair } = requireJob(job, quotation)
    if (quotation.grandTotal.isZero()) throw new ConfirmationMismatchError("It is 0.00, so there's nothing to pay: make its invoice")
    const lines = await tx.quotationItem.findMany({ where: { quotationId: id, isDeleted: false }, select: { productId: true, quantity: true } })
    if (!sameGoods(lines, await partsOf(tx, repair.id))) throw new PartsChangedError(repair.repairNumber, quotation.quotationNumber, false)

    const now = new Date()
    await tx.quotation.update({
      where: { id },
      data: { status: `${kind}Confirmed`, confirmedById: actor.id, confirmedAt: now, modifiedBy: actor.id, modifiedAt: now },
    })
    await recordStep(tx, job, kind === "payment" ? "quotationPaymentConfirmed" : "quotationCreditConfirmed", actor)
  })
  return getRepairQuotation(id)
}

/** A confirmed quotation back to active, so it can be edited. */
export async function undoRepairQuotationConfirmation(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    const { job, quotation } = await lockQuotation(tx, id)
    assertQuotationStatus(quotation, "undoConfirmation", "undone")
    await tx.quotation.update({
      where: { id },
      data: { status: "active", confirmedById: null, confirmedAt: null, modifiedBy: actor.id, modifiedAt: new Date() },
    })
    await recordStep(tx, job, "quotationConfirmationUndone", actor)
  })
  return getRepairQuotation(id)
}

/**
 * Cancels it at the stage it is at (cancelledStatusOf), with a reason kept in the job's history too. One that was
 * invoiced only once that invoice is cancelled (409 INVOICE_NOT_CANCELLED). There is no reopening: a new one is made.
 */
export async function cancelRepairQuotation(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const { job, quotation } = await lockQuotation(tx, id)
    assertQuotationStatus(quotation, "cancel", "cancelled")
    if (quotation.status === "invoiceCreated") await assertInvoicesCancelled(tx, id)
    const now = new Date()
    await tx.quotation.update({
      where: { id },
      data: {
        status: cancelledStatusOf(quotation.status),
        cancelReason: reason,
        cancelledBy: actor.id,
        cancelledAt: now,
        modifiedBy: actor.id,
        modifiedAt: now,
      },
    })
    await recordStep(tx, job, "quotationCancelled", actor, reason)
  })
  return getRepairQuotation(id)
}
