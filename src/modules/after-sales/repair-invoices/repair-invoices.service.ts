import { Prisma, type InvoicePaymentMethod, type InvoiceStatus } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { paginate, searchWords } from "#http/pagination.js"
import { documentMadeWith } from "#http/requestKey.js"
import type { Actor } from "#security/auth.plugin.js"
import type { PermissionKey } from "#security/permissions.js"
import { addMonths, assertPayment } from "#modules/sales/invoices/invoices.rules.js"
import { assertActiveCustomer } from "#modules/sales/invoices/invoices.service.js"
import { nextDocumentNumber } from "#modules/system/numbers/numbers.service.js"
import { QuotedInvoiceError } from "#modules/after-sales/repair-quotations/repair-quotations.errors.js"
import { changesAgreed } from "#modules/after-sales/repair-quotations/repair-quotations.rules.js"
import { assertNoOpenQuotation, markInvoiced, quotationToInvoice, quotedPartLines } from "#modules/after-sales/repair-quotations/repair-quotations.service.invoice.js"
import { RepairStatusError } from "#modules/after-sales/repairs/repairs.errors.js"
import { heldPickWhere } from "#modules/after-sales/repairs/repairs.service.parts.js"
import { getSettings, today } from "#modules/admin/settings/settings.service.js"
import { ConfirmationMismatchError, RepairInvoiceExistsError, RepairInvoiceStatusError } from "./repair-invoices.errors.js"
import { ALLOWED_FROM, canFinalize, confirmationProblem, lacksMethod, OPEN_STATUSES, repairInvoiceTotals, type PartPrice } from "./repair-invoices.rules.js"
import { findLiveInvoice, lockJob, recordJobStep, type Job, type Tx } from "./repair-invoices.service.jobs.js"
import { buildLines, type PriceGuard } from "./repair-invoices.service.lines.js"
import type { CreateRepairInvoiceBody, ListRepairInvoicesQuery, UpdateRepairInvoiceBody } from "./repair-invoices.schema.js"

// Repair invoices (docs/plans/after-sales.md step 5, D22): the invoice of a completed repair, an `Invoice` of type
// service with `repairId`, numbered like every invoice. Its lines are the repair's spare parts (priced from the product,
// editable on the draft, no discounts) and its service charge (the repair's, editable on the draft), each with VAT. It
// moves no stock: the parts left stock when the repair was completed (D19), so it has no delivery note and no serial
// scans (the repair's units are shown with it). Its draft is the customer's price; once paid, or credit is agreed, it is
// confirmed (payment or credit; undone back to draft; a free one, 0.00, has nothing to confirm), then finalizing it
// issues the job (repair and note `issued`), and cancelling a finalized one takes the job back to completed /
// repairCompleted. Every change is written to the job's history, in one transaction (D9). It may be made from the
// repair's quotation (docs/plans/after-sales-quotations.md), whose customer, lines, charge and confirmation it then
// takes as they are.
// Locks, in this order: the note, the repair, the quotation, the invoice.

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

const invoiceSummaryInclude = {
  customer: { select: { id: true, code: true, name: true } },
  repair: { select: { id: true, repairNumber: true, status: true, repairReceivedNote: { select: noteSummary } } },
  quotation: { select: { id: true, quotationNumber: true, status: true } },
  creator: person,
} satisfies Prisma.InvoiceInclude

// The detail also carries what the printed invoice shows: the customer's address, the repair and the item repaired.
const invoiceDetailInclude = {
  ...invoiceSummaryInclude,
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
      vatNumber: true,
      tinNumber: true,
    },
  },
  items: {
    where: { isDeleted: false },
    orderBy: { lineNo: "asc" },
    include: { product: { select: { sku: true, title: true, description: true, imageUrl: true, warrantyMonths: true, trackingType: true, category: { select: { name: true } } } } },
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
      completedAt: true,
      repairReceivedNote: { select: { ...noteSummary, items: printedNoteItems, oldInvoiceNumber: true, receivedAt: true, customerPhone: true, requesterName: true } },
      picks: { where: heldPickWhere, orderBy: { id: "asc" }, select: { productId: true, serialItem: { select: { serialNumber: true } } } },
    },
  },
  confirmer: person,
  finalizer: person,
  canceller: person,
} satisfies Prisma.InvoiceInclude

// Repair invoices only: every other invoice has no repair.
const repairInvoiceWhere = { repairId: { not: null } } satisfies Prisma.InvoiceWhereInput

/** A list row as the API shows it: a repair invoice always has its repair. */
function toRepairInvoice<T extends { repairId: number | null; repair: object | null }>(invoice: T) {
  return { ...invoice, repairId: invoice.repairId!, repair: invoice.repair! }
}

/** Locks the invoice's job, then the invoice, and returns all three. 404 for an invoice that isn't a repair invoice. */
async function lockInvoice(tx: Tx, id: number) {
  const found = await tx.invoice.findUnique({ where: { id }, select: { repairId: true, isDeleted: true } })
  if (!found || found.isDeleted || found.repairId === null) throw new NotFoundError("Repair invoice", String(id))
  const job = await lockJob(tx, found.repairId)
  await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${id} FOR UPDATE`
  const invoice = await tx.invoice.findUniqueOrThrow({
    where: { id },
    select: {
      status: true,
      draftNumber: true,
      invoiceNumber: true,
      repairId: true,
      quotation: { select: { quotationNumber: true } },
      customerId: true,
      branchId: true,
      serviceCharge: true,
      grandTotal: true,
      paymentMethod: true,
      paymentDetails: true,
    },
  })
  return { ...job, invoice: { ...invoice, repairId: found.repairId } }
}

/** The invoice's lines and header amounts, from the repair's parts and the charge (buildLines, repairInvoiceTotals). */
async function priceInvoice(
  tx: Tx,
  repairId: number,
  prices: readonly PartPrice[],
  current: readonly PartPrice[],
  vatRate: number,
  guard: Omit<PriceGuard, "key">,
) {
  const taxRate = new Prisma.Decimal(vatRate)
  const lines = await buildLines(tx, repairId, prices, current, taxRate, { ...guard, key: "REPAIR_INVOICES.CHANGE_PRICES" })
  const charge = guard.charge ?? guard.keptCharge
  return { lines, header: { serviceCharge: charge, serviceTaxRate: taxRate, ...repairInvoiceTotals(lines, charge, taxRate) } }
}

/** What a new invoice made without a quotation starts with: refused while the repair has an open one. */
async function priceFromRepair(
  tx: Tx,
  { note, repair }: Job,
  { customerId, prices, serviceCharge }: Pick<CreateRepairInvoiceBody, "customerId" | "prices" | "serviceCharge">,
  vatRate: number,
  granted: readonly PermissionKey[],
) {
  await assertNoOpenQuotation(tx, { repairId: repair.id }, repair.repairNumber, "make the invoice from it, or cancel it first")
  const payingCustomerId = customerId ?? note.customerId
  if (!payingCustomerId) {
    throw new BadRequestError("Pick the customer to bill: an item that isn't Gunda Power's has no customer record", { fields: { customerId: "Required" } })
  }
  await assertActiveCustomer(payingCustomerId, tx)

  // Repair_complete_check: a completed repair always has its charge.
  const guard = { charge: serviceCharge, keptCharge: repair.serviceCharge!, granted }
  const { lines, header } = await priceInvoice(tx, repair.id, prices, [], vatRate, guard)
  return { lines, header: { customerId: payingCustomerId, ...header } }
}

/** What a new invoice made from a quotation starts with: its customer, lines, charge, totals and confirmation as they are. */
async function takeFromQuotation(tx: Tx, repair: Job["repair"], quotationId: number, paymentMethod: InvoicePaymentMethod | null) {
  const quoted = await quotationToInvoice(tx, quotationId, { repairId: repair.id }, repair.repairNumber, paymentMethod)
  const lines = await quotedPartLines(tx, repair, quoted)
  return { lines, header: { ...quoted.header, serviceCharge: quoted.header.serviceCharge! } } // Quotation_service_charge_check
}

export async function listRepairInvoices({ q, since, status, ...page }: ListRepairInvoicesQuery) {
  const where: Prisma.InvoiceWhereInput = {
    AND: [
      // Every word must match one of these.
      ...searchWords(q).map((word) => {
        const contains = { contains: word, mode: "insensitive" as const }
        return {
          OR: [
            { invoiceNumber: contains },
            { draftNumber: contains },
            { customer: { OR: [{ code: contains }, { name: contains }] } },
            { repair: { is: { repairNumber: contains } } },
            { repair: { is: { repairReceivedNote: { repairReceivedNoteNumber: contains } } } },
            { quotation: { is: { quotationNumber: contains } } },
          ],
        }
      }),
      // One not finalized yet still needs someone, so it stays in a list however old it is.
      since ? { OR: [{ createdAt: { gte: since } }, { status: { in: [...OPEN_STATUSES] } }] } : {},
    ],
    ...repairInvoiceWhere,
    ...(status && { status }),
    isDeleted: false,
  }
  const { data: invoices, total } = await paginate(
    page,
    (args) => db.invoice.findMany({ where, include: invoiceSummaryInclude, orderBy: { id: "desc" }, ...args }),
    () => db.invoice.count({ where }),
  )
  return { data: invoices.map(toRepairInvoice), total }
}

/** List rows of just these repair invoices, e.g. the ones a live `repairInvoice` event named (other invoices are left out). */
export async function listRepairInvoicesByIds(ids: number[]) {
  const invoices = await db.invoice.findMany({
    where: { id: { in: ids }, ...repairInvoiceWhere, isDeleted: false },
    include: invoiceSummaryInclude,
    orderBy: { id: "desc" },
  })
  return invoices.map(toRepairInvoice)
}

export async function getRepairInvoice(id: number) {
  const invoice = await db.invoice.findUnique({ where: { id }, include: invoiceDetailInclude })
  if (!invoice || invoice.isDeleted || !invoice.repair) throw new NotFoundError("Repair invoice", String(id))
  const { picks, ...repair } = invoice.repair
  return {
    ...toRepairInvoice({ ...invoice, repair }),
    repair: { ...repair, units: picks.map((pick) => ({ productId: pick.productId, serialNumber: pick.serialItem.serialNumber })) },
  }
}

/**
 * A draft invoice for a completed repair without one (409 REPAIR_STATUS, REPAIR_INVOICE_EXISTS). The customer is the
 * note's when not sent (a non-GP note has none: 400); the parts and the charge are priced as D22 says. With
 * `quotationId` they are the quotation's, and it starts confirmed as the quotation was; without, the repair can't have
 * an open quotation (409 QUOTATION_OPEN), so a paid one is never forgotten and charged again.
 */
export async function createRepairInvoice(
  { repairId, quotationId, customerId, prices, serviceCharge, dueDate, ...fields }: CreateRepairInvoiceBody,
  actor: Actor,
  granted: readonly PermissionKey[],
  requestKey?: string,
) {
  const settings = await getSettings()
  const { id } = await db.$transaction(async (tx) => {
    const existingInvoiceId = await documentMadeWith(tx, "Invoice", requestKey)
    if (existingInvoiceId) return { id: existingInvoiceId }
    const job = await lockJob(tx, repairId)
    const { note, repair } = job
    if (repair.status !== "completed") throw new RepairStatusError(repair.repairNumber, repair.status, "invoiced")
    const liveInvoice = await findLiveInvoice(tx, repairId)
    if (liveInvoice) throw new RepairInvoiceExistsError(repair.repairNumber, liveInvoice.invoiceNumber ?? liveInvoice.draftNumber)

    const { header, lines } =
      quotationId === undefined
        ? await priceFromRepair(tx, job, { customerId, prices, serviceCharge }, settings.vatRate, granted)
        : await takeFromQuotation(tx, repair, quotationId, fields.paymentMethod)
    assertMethod(header.grandTotal, fields.paymentMethod)
    const invoice = await tx.invoice.create({
      data: {
        ...fields,
        draftNumber: await nextDocumentNumber(tx, "IN", actor.branchId, { draft: true }),
        requestKey,
        type: "service",
        repairId,
        salesManagerId: actor.id, // D22: who makes it
        dueDate: dueDate ?? today(settings.timezone),
        ...header,
        branchId: actor.branchId,
        createdBy: actor.id,
      },
    })
    await tx.invoiceItem.createMany({ data: lines.map((line) => ({ ...line, invoiceId: invoice.id, createdBy: actor.id })) })
    if (quotationId !== undefined) await markInvoiced(tx, quotationId, actor)
    await recordJobStep(tx, job, "invoiceCreated", { note: note.status, repair: repair.status }, actor)
    return invoice
  })
  return getRepairInvoice(id)
}

/**
 * Drafts only. Sending `prices` or `serviceCharge` prices every line again with the current product cost and VAT rate;
 * a part whose price isn't sent keeps its own. One made from a quotation keeps its customer, prices and charge (409
 * QUOTED_INVOICE): sending the ones it has isn't a change, and never works them out again.
 */
export async function updateRepairInvoice(
  id: number,
  { prices, serviceCharge, ...fields }: UpdateRepairInvoiceBody,
  actor: Actor,
  granted: readonly PermissionKey[],
) {
  const { vatRate } = await getSettings()
  if (fields.customerId !== undefined) await assertActiveCustomer(fields.customerId)

  await db.$transaction(async (tx) => {
    const { invoice } = await lockInvoice(tx, id)
    assertStatus(invoice, "edit", "edited (undo its confirmation first)")
    const paymentMethod = fields.paymentMethod === undefined ? invoice.paymentMethod : fields.paymentMethod
    const paymentDetails = fields.paymentDetails === undefined ? invoice.paymentDetails : fields.paymentDetails
    assertPayment("service", paymentMethod, paymentDetails)

    const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
    const currentLines = await tx.invoiceItem.findMany({ where: { invoiceId: id, isDeleted: false }, select: { productId: true, unitPrice: true } })
    if (invoice.quotation && changesAgreed({ customerId: fields.customerId, serviceCharge, prices }, { ...invoice, lines: currentLines })) {
      throw new QuotedInvoiceError(invoice.draftNumber, invoice.quotation.quotationNumber)
    }
    let header
    if (!invoice.quotation && (prices !== undefined || serviceCharge !== undefined)) {
      const guard = { charge: serviceCharge, keptCharge: invoice.serviceCharge!, granted }
      const priced = await priceInvoice(tx, invoice.repairId, prices ?? [], currentLines, vatRate, guard)
      await tx.invoiceItem.updateMany({ where: { invoiceId: id, isDeleted: false }, data: { isDeleted: true, ...modified } })
      await tx.invoiceItem.createMany({ data: priced.lines.map((line) => ({ ...line, invoiceId: id, createdBy: actor.id })) })
      header = priced.header
    }
    assertMethod(header?.grandTotal ?? invoice.grandTotal, paymentMethod)
    await tx.invoice.update({ where: { id }, data: { ...fields, ...header, ...modified } })
  })
  return getRepairInvoice(id)
}

/** A draft's payment or credit confirmed, when its payment method fits it (confirmationProblem). A 0.00 one has nothing to confirm. */
export async function confirmRepairInvoice(id: number, kind: "payment" | "credit", actor: Actor) {
  await db.$transaction(async (tx) => {
    const { note, repair, invoice } = await lockInvoice(tx, id)
    assertStatus(invoice, "confirm", `${kind} confirmed`)
    if (invoice.grandTotal.isZero()) throw new ConfirmationMismatchError("It is 0.00, so there's nothing to pay: finalize it")
    const problem = confirmationProblem(kind, invoice.paymentMethod)
    if (problem) throw new ConfirmationMismatchError(problem)

    const now = new Date()
    await tx.invoice.update({
      where: { id },
      data: { status: `${kind}Confirmed`, confirmedBy: actor.id, confirmedAt: now, modifiedBy: actor.id, modifiedAt: now },
    })
    await recordJobStep(tx, { note, repair }, `${kind}Confirmed`, { note: note.status, repair: repair.status }, actor)
  })
  return getRepairInvoice(id)
}

/** A confirmed invoice back to draft, so it can be edited. */
export async function undoRepairInvoiceConfirmation(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    const { note, repair, invoice } = await lockInvoice(tx, id)
    assertStatus(invoice, "undoConfirmation", "undone")
    await tx.invoice.update({
      where: { id },
      data: { status: "draft", confirmedBy: null, confirmedAt: null, modifiedBy: actor.id, modifiedAt: new Date() },
    })
    await recordJobStep(tx, { note, repair }, "confirmationUndone", { note: note.status, repair: repair.status }, actor)
  })
  return getRepairInvoice(id)
}

/** Gives a confirmed or free invoice its number and starts each part's warranty; the repair and its note become issued. */
export async function finalizeRepairInvoice(id: number, actor: Actor) {
  const settings = await getSettings()
  await db.$transaction(async (tx) => {
    const { note, repair, invoice } = await lockInvoice(tx, id)
    if (!canFinalize(invoice.status, invoice.grandTotal)) {
      const words = invoice.status === "draft" ? "finalized before its payment or credit is confirmed" : "finalized"
      throw new RepairInvoiceStatusError(invoice.invoiceNumber ?? invoice.draftNumber, invoice.status, words)
    }
    if (repair.status !== "completed") throw new RepairStatusError(repair.repairNumber, repair.status, "issued")
    assertPayment("service", invoice.paymentMethod, invoice.paymentDetails)

    // In the invoice's branch, so the number matches the document whoever finalizes it.
    const invoiceNumber = await nextDocumentNumber(tx, "IN", invoice.branchId)
    const day = today(settings.timezone)
    const items = await tx.invoiceItem.findMany({ where: { invoiceId: id, isDeleted: false }, select: { id: true, warrantyMonths: true } })
    for (const item of items) {
      await tx.invoiceItem.update({ where: { id: item.id }, data: { warrantyEndsAt: item.warrantyMonths > 0 ? addMonths(day, item.warrantyMonths) : null } })
    }
    const now = new Date()
    await tx.invoice.update({
      where: { id },
      data: { status: "finalized", invoiceNumber, finalizedBy: actor.id, finalizedAt: now, modifiedBy: actor.id, modifiedAt: now },
    })
    await recordJobStep(tx, { note, repair }, "issued", { note: "issued", repair: "issued" }, actor)
  })
  return getRepairInvoice(id)
}

/**
 * Cancels a draft or confirmed invoice (→ cancelled) or a finalized one (→ cancelledAfterFinalized), with a reason kept
 * in the job's history. A finalized one takes the repair back to completed and its note to repairCompleted, so the
 * repair can be invoiced again, reopened or its job cancelled. No stock moves: the parts stay used by the repair.
 */
export async function cancelRepairInvoice(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const { note, repair, invoice } = await lockInvoice(tx, id)
    assertStatus(invoice, "cancel", "cancelled")
    const wasFinalized = invoice.status === "finalized"

    const now = new Date()
    await tx.invoice.update({
      where: { id },
      data: {
        status: wasFinalized ? "cancelledAfterFinalized" : "cancelled",
        cancelledBy: actor.id,
        cancelledAt: now,
        modifiedBy: actor.id,
        modifiedAt: now,
      },
    })
    const statuses = wasFinalized ? ({ note: "repairCompleted", repair: "completed" } as const) : { note: note.status, repair: repair.status }
    await recordJobStep(tx, { note, repair }, "invoiceCancelled", statuses, actor, reason)
  })
  return getRepairInvoice(id)
}

/** 409 REPAIR_INVOICE_STATUS unless the invoice is in a status the action is allowed from (ALLOWED_FROM). */
function assertStatus(
  invoice: { status: InvoiceStatus; draftNumber: string; invoiceNumber: string | null },
  action: keyof typeof ALLOWED_FROM,
  words: string,
) {
  if (!(ALLOWED_FROM[action] as readonly InvoiceStatus[]).includes(invoice.status)) {
    throw new RepairInvoiceStatusError(invoice.invoiceNumber ?? invoice.draftNumber, invoice.status, words)
  }
}

/** 400 when there is something to pay and no payment method. */
function assertMethod(grandTotal: Prisma.Decimal, method: InvoicePaymentMethod | null) {
  if (lacksMethod(grandTotal, method)) throw new BadRequestError("Choose the payment method", { fields: { paymentMethod: "Choose the payment method" } })
}
