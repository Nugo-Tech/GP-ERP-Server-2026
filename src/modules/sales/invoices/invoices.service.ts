import { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { paginate, searchWords } from "#http/pagination.js"
import { documentMadeWith } from "#http/requestKey.js"
import { checkExpectedTotal } from "#money/cents.js"
import type { Actor } from "#security/auth.plugin.js"
import { listApprovals } from "#modules/admin/approvals/approvals.service.js"
import { dropdownUsers, isDropdownUser } from "#modules/admin/dropdowns/dropdowns.service.js"
import { getSettings, today } from "#modules/admin/settings/settings.service.js"
import { updateCustomerInvoiceTotals } from "#modules/master-data/customers/customers.service.activity.js"
import { liveCreditNoteStatuses } from "#modules/sales/credit-notes/credit-notes.rules.js"
import { RepairQuotationError, WarrantyQuotationError } from "#modules/sales/quotations/quotations.errors.js"
import { nextDocumentNumber } from "#modules/system/numbers/numbers.service.js"
import {
  DeliveryNoteExistsError,
  InvoiceCancelRequestedError,
  InvoiceExistsError,
  InvoiceImportedError,
  InvoiceNotFinalizedError,
  ItemPreparerRequiredError,
  QuotationNotConfirmedError,
} from "./invoices.errors.js"
import {
  addMonths,
  assertEditableInvoice,
  assertPayment,
  assertSalesInvoice,
  CANCEL_SCREEN,
  cancelledInvoiceStatuses,
  editableStatuses,
  liveDeliveryNotes,
  sameGoods,
  shownPicks,
} from "./invoices.rules.js"
import type { CreateDirectInvoiceBody, CreateInvoiceBody, ListInvoicesQuery, UpdateInvoiceBody } from "./invoices.schema.js"
import { buildLines, quotationVat, settingsVat, trackingTypesOnDraft, type NewInvoiceLine } from "./invoices.service.lines.js"
import { assertSerialsScanned, backToDraft, releasePicksBeyondLines } from "./invoices.service.serials.js"
import { assertStock, finalizeStock } from "./invoices.service.stock.js"

// A sales invoice is made as a draft from a confirmed quotation (or, with INVOICES.CREATE_DIRECT, without one). The
// header is the quotation's; the lines start as the quotation's and are priced like quotation lines
// (invoices.service.lines.ts), with the current product cost, so the invoice keeps its own prices next to the
// quotation's. Statuses and cancels follow docs/decisions/document-lifecycles.md: a draft becomes prepared when its item
// preparer is added (every serial-tracked unit scanned); both can be edited. Finalizing numbers it and commits its stock
// (sold, no longer available, still on the shelf until its delivery note is issued) and makes its draft delivery note
// (modules/sales/delivery-notes), whose issuing takes the goods out of the warehouse. Cancelling is in
// invoices.service.cancel.ts. Nothing can be invoiced beyond the available stock.
// Imported old service and warranty invoices are listed and read here too, but never changed (isImported).
//
// Serial-tracked lines need a scanned unit for every unit before finalizing, quantity-tracked ones may have some
// (invoices.service.serials.ts); finalizing sells them and starts each line's warranty. A repair invoice (repairId) is
// an invoice too, but it moves no stock and its job's statuses move with it, so it has its own list and actions
// (modules/after-sales/repair-invoices): these refuse it (409 REPAIR_INVOICE) and leave it out. So is a warranty claim's
// invoice (warrantyClaimId, modules/after-sales/warranty-invoices, 409 WARRANTY_INVOICE): it moves stock through
// finalizeStock and its own cancelStock (invoices.service.stock.ts).

const summaryInclude = {
  quotation: { select: { id: true, quotationNumber: true } },
  customer: { select: { id: true, code: true, name: true } },
  salesManager: { select: { id: true, name: true } },
} satisfies Prisma.InvoiceInclude

const person = { select: { id: true, name: true } } as const

// The detail also carries what the printed invoice shows, and the quotation's figures to compare the prices with.
const detailInclude = {
  ...summaryInclude,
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
  // The units scanned for the serial-tracked lines (picked on the draft, sold once finalized).
  serialPicks: {
    where: shownPicks,
    orderBy: { id: "asc" },
    select: {
      productId: true,
      releasedAt: true,
      serialItem: {
        select: {
          id: true,
          serialNumber: true,
          palletNumber: true,
          warehouseId: true,
          accessories: { where: { isDeleted: false }, select: { serialNumber: true, accessory: { select: { name: true } } } },
        },
      },
    },
  },
  quotation: {
    select: {
      id: true,
      quotationNumber: true,
      status: true,
      grandTotal: true,
      vatMethod: true,
      createdAt: true,
      items: {
        where: { isDeleted: false },
        orderBy: { lineNo: "asc" },
        select: { productId: true, quantity: true, unitPrice: true, unitCost: true, discountAmount: true, lineTotal: true, taxRate: true },
      },
    },
  },
  deliveryNotes: { orderBy: { id: "desc" }, select: { id: true, deliveryNoteNumber: true, status: true } },
  creditNotes: {
    where: { isDeleted: false },
    orderBy: { id: "asc" },
    select: { id: true, creditNoteNumber: true, type: true, status: true, grandTotal: true, createdAt: true, approvedAt: true },
  },
  creator: person,
  finalizer: person,
  canceller: person,
  cancelRequester: person,
  itemPreparer: person,
} satisfies Prisma.InvoiceInclude

/**
 * Locks a confirmed quotation that has no invoice yet, so two invoices for it can't be made at once (the partial unique
 * index also stops that), and its VAT rates can't change while the invoice's lines are worked out from them.
 */
async function lockQuotationToInvoice(tx: Prisma.TransactionClient, quotationId: number) {
  await tx.$executeRaw`SELECT 1 FROM "Quotation" WHERE id = ${quotationId} FOR UPDATE`
  const quotation = await tx.quotation.findUnique({ where: { id: quotationId } })
  if (!quotation || quotation.isDeleted) throw new NotFoundError("Quotation", String(quotationId))
  // A repair's or claim's quotation is invoiced with its job or claim (POST /repair-invoices, /warranty-invoices).
  if (quotation.type === "service") throw new RepairQuotationError(quotationId)
  if (quotation.type === "warranty") throw new WarrantyQuotationError(quotationId)
  const existingInvoice = await tx.invoice.findFirst({ where: { quotationId, status: { notIn: cancelledInvoiceStatuses } }, select: { id: true } })
  if (existingInvoice || quotation.status === "invoiceCreated") throw new InvoiceExistsError(quotationId)
  if (quotation.status !== "paymentConfirmed" && quotation.status !== "creditConfirmed") {
    throw new QuotationNotConfirmedError(quotationId)
  }
  return quotation
}

/**
 * Replaces an editable invoice's lines. A prepared invoice whose goods (products and quantities) change is a draft again:
 * the preparer prepared other goods.
 */
async function replaceInvoiceLines(
  tx: Prisma.TransactionClient,
  invoiceId: number,
  lines: readonly NewInvoiceLine[],
  modified: { modifiedBy: string; modifiedAt: Date },
  actor: Actor,
) {
  const oldLines = await tx.invoiceItem.findMany({ where: { invoiceId, isDeleted: false }, select: { productId: true, quantity: true } })
  await tx.invoiceItem.updateMany({ where: { invoiceId, isDeleted: false }, data: { isDeleted: true, ...modified } })
  await tx.invoiceItem.createMany({ data: lines.map((line) => ({ ...line, invoiceId, createdBy: actor.id })) })
  await releasePicksBeyondLines(tx, invoiceId, lines, actor)
  if (!sameGoods(oldLines, lines)) await backToDraft(tx, invoiceId, actor)
}

export function listInvoices({ q, since, status, type, customerId, quotationId, cancelRequested, ...page }: ListInvoicesQuery) {
  const waitsForCancelDecision = { cancelRequestedAt: { not: null }, status: { notIn: cancelledInvoiceStatuses } }
  const where: Prisma.InvoiceWhereInput = {
    AND: [
      // Every word must match one of these.
      ...searchWords(q).map((word) => {
        const contains = { contains: word, mode: "insensitive" as const }
        return {
          OR: [
            { invoiceNumber: contains },
            { draftNumber: contains },
            { quotation: { is: { quotationNumber: contains } } },
            { customer: { code: contains } },
            { customer: { name: contains } },
          ],
        }
      }),
      // A draft or a cancel request still needs someone, so it stays in a list however old it is.
      since ? { OR: [{ createdAt: { gte: since } }, { status: { in: editableStatuses } }, waitsForCancelDecision] } : {},
      cancelRequested ? waitsForCancelDecision : {},
    ],
    ...(status && { status }),
    ...(type && { type }),
    ...(customerId && { customerId }),
    ...(quotationId && { quotationId }),
    repairId: null, // repair invoices have their own list (GET /repair-invoices)
    warrantyClaimId: null, // and so have warranty claims' invoices (GET /warranty-invoices)
    isDeleted: false,
  }
  return paginate(
    page,
    (args) => db.invoice.findMany({ where, include: summaryInclude, orderBy: { id: "desc" }, ...args }),
    () => db.invoice.count({ where }),
  )
}

/** List rows of just these invoices, e.g. the ones a live `invoice` event named. */
export function listInvoicesByIds(ids: number[]) {
  return db.invoice.findMany({
    where: { id: { in: ids }, repairId: null, warrantyClaimId: null, isDeleted: false },
    include: summaryInclude,
    orderBy: { id: "desc" },
  })
}

export async function getInvoice(id: number) {
  const invoice = await db.invoice.findUnique({ where: { id }, include: detailInclude })
  assertSalesInvoice(invoice, id)
  const { deliveryNotes, serialPicks, ...invoiceFields } = invoice
  const credited = invoice.creditNotes.filter(({ status }) => liveCreditNoteStatuses.includes(status)).map((note) => note.grandTotal)
  const left = invoice.grandTotal.sub(Prisma.Decimal.sum(0, ...credited))
  return {
    ...invoiceFields,
    serialPicks: serialPicks.map(({ releasedAt, ...pick }) => ({ ...pick, isReturned: releasedAt !== null })),
    leftToCredit: left.isNegative() ? new Prisma.Decimal(0) : left,
    deliveryNote: deliveryNotes[0] ?? null,
    cancelApprovals: await listApprovals(CANCEL_SCREEN, id),
  }
}

/** The users who can be picked as the sales manager of an invoice made without a quotation (Admin → Dropdowns). */
export const listSalesManagers = () => dropdownUsers("SALES_MANAGER")

/** The users who can be picked as an invoice's item preparer (Admin → Dropdowns). */
export const listItemPreparers = () => dropdownUsers("ITEM_PREPARER")

export async function createInvoice({ quotationId, items, expectedGrandTotal, ...data }: CreateInvoiceBody, actor: Actor, requestKey?: string) {
  const settings = await getSettings()

  const { id } = await db.$transaction(async (tx) => {
    const existingInvoiceId = await documentMadeWith(tx, "Invoice", requestKey)
    if (existingInvoiceId) return { id: existingInvoiceId }
    const quotation = await lockQuotationToInvoice(tx, quotationId)
    const { lines, totals } = await buildLines(tx, items, await quotationVat(tx, quotationId, settings))
    checkExpectedTotal("invoice", expectedGrandTotal, { lines, totals })
    await assertStock(tx, lines)

    const invoice = await tx.invoice.create({
      data: {
        ...data,
        draftNumber: await nextDocumentNumber(tx, "IN", actor.branchId, { draft: true }),
        requestKey,
        quotationId,
        salesOrderId: quotation.salesOrderId,
        customerId: quotation.customerId,
        salesManagerId: quotation.salesManagerId,
        paymentTerms: quotation.paymentTerms,
        deliveryLocation: quotation.deliveryLocation,
        ...totals,
        branchId: actor.branchId,
        createdBy: actor.id,
      },
    })
    await tx.invoiceItem.createMany({ data: lines.map((line) => ({ ...line, invoiceId: invoice.id, createdBy: actor.id })) })
    // The quotation's own last step, taken from it (docs/decisions/document-lifecycles.md rule 2); it stays so even
    // when this invoice is cancelled.
    await tx.quotation.update({
      where: { id: quotationId },
      data: { status: "invoiceCreated", modifiedBy: actor.id, modifiedAt: new Date() },
    })
    return invoice
  })
  return getInvoice(id)
}

export async function createDirectInvoice({ items, expectedGrandTotal, ...data }: CreateDirectInvoiceBody, actor: Actor, requestKey?: string) {
  const settings = await getSettings()

  const { id } = await db.$transaction(async (tx) => {
    const existingInvoiceId = await documentMadeWith(tx, "Invoice", requestKey)
    if (existingInvoiceId) return { id: existingInvoiceId }
    await assertActiveCustomer(data.customerId, tx)
    if (!(await isDropdownUser("SALES_MANAGER", data.salesManagerId, tx))) {
      throw new BadRequestError(`User ${data.salesManagerId} isn't one of the sales managers (Admin → Dropdowns)`)
    }
    const { lines, totals } = await buildLines(tx, items, settingsVat(settings))
    checkExpectedTotal("invoice", expectedGrandTotal, { lines, totals })
    await assertStock(tx, lines)
    // Without a quotation, the invoice starts its own sales order, in its branch (modules/sales/sales-overview).
    const order = await tx.salesOrder.create({
      data: { orderNumber: await nextDocumentNumber(tx, "SO", actor.branchId), branchId: actor.branchId, createdBy: actor.id },
    })
    const invoice = await tx.invoice.create({
      data: {
        ...data,
        salesOrderId: order.id,
        draftNumber: await nextDocumentNumber(tx, "IN", actor.branchId, { draft: true }),
        requestKey,
        ...totals,
        branchId: actor.branchId,
        createdBy: actor.id,
      },
    })
    await tx.invoiceItem.createMany({ data: lines.map((line) => ({ ...line, invoiceId: invoice.id, createdBy: actor.id })) })
    return invoice
  })
  return getInvoice(id)
}

/**
 * Drafts and prepared invoices. Sending `items` replaces every line, with the current product cost; a product on the
 * invoice's quotation keeps the quotation's VAT rate, any other gets the rate that applies now.
 */
export async function updateInvoice(id: number, { items, expectedGrandTotal, ...data }: UpdateInvoiceBody, actor: Actor) {
  const settings = await getSettings()

  await db.$transaction(async (tx) => {
    // Locks the row, so an edit can't cross a finalize or another edit.
    await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${id} FOR UPDATE`
    const invoice = await tx.invoice.findUnique({
      where: { id },
      select: {
        status: true,
        quotationId: true,
        repairId: true,
        warrantyClaimId: true,
        paymentMethod: true,
        paymentDetails: true,
        cancelRequestedAt: true,
      },
    })
    assertSalesInvoice(invoice, id)
    assertEditableInvoice(invoice, id)
    const paymentDetails = data.paymentDetails === undefined ? invoice.paymentDetails : data.paymentDetails
    assertPayment("sales", data.paymentMethod ?? invoice.paymentMethod, paymentDetails)

    const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
    let totals
    if (items) {
      const vat = invoice.quotationId === null ? settingsVat(settings) : await quotationVat(tx, invoice.quotationId, settings)
      const built = await buildLines(tx, items, vat, await trackingTypesOnDraft(tx, id))
      checkExpectedTotal("invoice", expectedGrandTotal, built)
      await assertStock(tx, built.lines)
      await replaceInvoiceLines(tx, id, built.lines, modified, actor)
      totals = built.totals
    }
    await tx.invoice.update({ where: { id }, data: { ...data, ...totals, ...modified } })
  })
  return getInvoice(id)
}

/**
 * Sets or changes the item preparer, which makes the invoice prepared. Every serial-tracked unit must be scanned first
 * (409 SERIALS_MISSING).
 */
export async function setItemPreparer(id: number, userId: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    // Inside the transaction, so an admin can't remove the user from the dropdown while this invoice is saved.
    if (!(await isDropdownUser("ITEM_PREPARER", userId, tx))) {
      throw new BadRequestError(`User ${userId} isn't one of the item preparers (Admin → Dropdowns)`)
    }
    await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${id} FOR UPDATE`
    const invoice = await tx.invoice.findUnique({
      where: { id },
      select: {
        status: true,
        repairId: true,
        warrantyClaimId: true,
        cancelRequestedAt: true,
        items: { where: { isDeleted: false }, select: { productId: true, quantity: true, trackingType: true, product: { select: { sku: true } } } },
      },
    })
    assertSalesInvoice(invoice, id)
    assertEditableInvoice(invoice, id)
    await assertSerialsScanned(tx, id, invoice.items)
    const now = new Date()
    await tx.invoice.update({ where: { id }, data: { status: "prepared", itemPreparerId: userId, modifiedBy: actor.id, modifiedAt: now } })
  })
  return getInvoice(id)
}

/**
 * Gives a prepared invoice its invoice number and commits its stock (no longer available; it leaves the warehouse when the
 * delivery note is issued). Every serial-tracked line needs its units scanned (409 SERIALS_MISSING); every scanned unit
 * is sold on it. Each line's warranty starts today. It also gets its draft delivery note. A sales invoice must be
 * prepared (409 ITEM_PREPARER_REQUIRED; another type may be a draft); none can wait for a cancel decision.
 */
export async function finalizeInvoice(id: number, actor: Actor) {
  const settings = await getSettings()
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${id} FOR UPDATE`
    const invoice = await tx.invoice.findUnique({
      where: { id },
      select: {
        status: true,
        repairId: true,
        warrantyClaimId: true,
        branchId: true,
        type: true,
        cancelRequestedAt: true,
        items: {
          where: { isDeleted: false },
          select: { id: true, productId: true, quantity: true, warrantyMonths: true, trackingType: true, product: { select: { sku: true } } },
        },
      },
    })
    assertSalesInvoice(invoice, id)
    assertEditableInvoice(invoice, id)
    if (invoice.type === "sales" && invoice.status !== "prepared") throw new ItemPreparerRequiredError(id)

    // In the invoice's branch, so the number matches the document whoever finalizes it.
    const invoiceNumber = await nextDocumentNumber(tx, "IN", invoice.branchId)
    await finalizeStock(tx, id, invoiceNumber, invoice.items, actor)

    const day = today(settings.timezone)
    for (const item of invoice.items) {
      await tx.invoiceItem.update({
        where: { id: item.id },
        data: { warrantyEndsAt: item.warrantyMonths > 0 ? addMonths(day, item.warrantyMonths) : null },
      })
    }

    const now = new Date()
    const { customerId } = await tx.invoice.update({
      where: { id },
      data: { status: "finalized", invoiceNumber, finalizedBy: actor.id, finalizedAt: now, modifiedBy: actor.id, modifiedAt: now },
    })
    await createDeliveryNote(tx, id, actor)
    await updateCustomerInvoiceTotals(tx, customerId)
  })
  return getInvoice(id)
}

/**
 * A finalized invoice's draft delivery note, in the branch of the one making it (which may not be the invoice's). It gets
 * its final number when issued (delivery-notes.service.ts).
 */
export async function createDeliveryNote(tx: Prisma.TransactionClient, invoiceId: number, actor: Actor) {
  await tx.deliveryNote.create({
    data: {
      deliveryNoteNumber: await nextDocumentNumber(tx, "DN", actor.branchId, { draft: true }),
      invoiceId,
      branchId: actor.branchId,
      createdBy: actor.id,
    },
  })
}

/**
 * A new draft delivery note for a finalized invoice whose note was cancelled (a mistake on it). The invoice's stock
 * stayed committed, so nothing moves and the invoice's status doesn't change.
 */
export async function makeNewDeliveryNote(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${id} FOR UPDATE`
    const invoice = await tx.invoice.findUnique({
      where: { id },
      select: { status: true, isImported: true, repairId: true, warrantyClaimId: true, cancelRequestedAt: true, deliveryNotes: liveDeliveryNotes },
    })
    assertSalesInvoice(invoice, id)
    if (invoice.isImported) throw new InvoiceImportedError(id)
    if (invoice.status !== "finalized") throw new InvoiceNotFinalizedError(id)
    if (invoice.cancelRequestedAt !== null) throw new InvoiceCancelRequestedError(id)
    const liveNote = invoice.deliveryNotes[0]
    if (liveNote) throw new DeliveryNoteExistsError(liveNote.deliveryNoteNumber)
    await createDeliveryNote(tx, id, actor)
  })
  return getInvoice(id)
}

/** Inside a transaction pass its client as `reader`: `db` would wait for a second connection while holding the first. */
export async function assertActiveCustomer(id: string, reader: Prisma.TransactionClient | typeof db = db) {
  const customer = await reader.customer.findUnique({ where: { id }, select: { isDeleted: true } })
  if (!customer || customer.isDeleted) throw new BadRequestError(`Customer ${id} doesn't exist or is deleted`)
}
