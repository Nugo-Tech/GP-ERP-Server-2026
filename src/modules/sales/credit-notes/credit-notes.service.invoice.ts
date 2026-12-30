import type { Prisma, SerialItemStatus } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { NotFoundError } from "#http/errors.js"
import { fromHundredths } from "#money/cents.js"
import type { CreditFigures } from "#money/creditAmounts.js"
import { NO_QUANTITY } from "#money/quantities.js"
import { OPEN_STATUSES as openRepairJobs } from "#modules/after-sales/repair-received-notes/repair-received-notes.rules.js"
import { OPEN_STATUSES as openClaims } from "#modules/after-sales/troubleshoots/troubleshoots.rules.js"
import {
  assertCreditable,
  creditTargets,
  goodsReturnProblem,
  invoiceLeft,
  liveCreditNoteStatuses,
  returnableWithoutSerial,
  type InvoiceUnit,
} from "./credit-notes.rules.js"

// An invoice as its credit notes see it: what was charged, what its live notes already credited, and the units its
// customer still has. `exceptNoteId` leaves out the note being edited, whose own lines are about to be replaced.

type Tx = Prisma.TransactionClient
type Reader = typeof db | Tx

async function loadCreditedInvoice(reader: Reader, invoiceId: number, exceptNoteId?: number) {
  const liveNote = { status: { in: liveCreditNoteStatuses }, isDeleted: false, invoiceId, ...(exceptNoteId && { id: { not: exceptNoteId } }) }
  const [invoice, credited, units] = await Promise.all([
    reader.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        invoiceNumber: true,
        draftNumber: true,
        status: true,
        isImported: true,
        isDeleted: true,
        repairId: true,
        warrantyClaimId: true,
        finalizedAt: true,
        customerId: true,
        customer: { select: { id: true, code: true, name: true } },
        taxTotal: true,
        grandTotal: true,
        serviceCharge: true,
        serviceTaxRate: true,
        items: {
          where: { isDeleted: false },
          orderBy: { lineNo: "asc" },
          select: {
            id: true,
            productId: true,
            product: { select: { sku: true, title: true, imageUrl: true } },
            description: true,
            quantity: true,
            unitPrice: true,
            taxRate: true,
            subtotal: true,
            discountAmount: true,
            taxAmount: true,
            lineTotal: true,
          },
        },
        deliveryNotes: { where: { status: { not: "cancelled" }, isDeleted: false }, select: { status: true }, take: 1 },
      },
    }),
    reader.creditNoteItem.findMany({
      where: { isDeleted: false, creditNote: liveNote },
      select: {
        invoiceItemId: true,
        isServiceCharge: true,
        quantity: true,
        subtotal: true,
        discountAmount: true,
        taxAmount: true,
        lineTotal: true,
        creditNote: { select: { type: true } },
      },
    }),
    // A replaced unit keeps its invoice: the customer handed it in for another one, so it counts but can't come back.
    // One on another live note is already counted as returned.
    reader.serialItem.findMany({
      where: {
        invoiceId,
        status: { in: ["sold", "replaced"] },
        isDeleted: false,
        creditNoteUnits: { none: { isDeleted: false, creditNoteItem: { isDeleted: false, creditNote: liveNote } } },
      },
      orderBy: { id: "asc" },
      select: {
        id: true,
        productId: true,
        serialNumber: true,
        status: true,
        invoicePicks: { where: { invoiceId, releasedAt: null, isDeleted: false }, select: { id: true }, take: 1 },
        repairReceivedNoteItems: {
          where: { isDeleted: false, repairReceivedNote: { status: { in: openRepairJobs }, isDeleted: false } },
          select: { repairReceivedNote: { select: { repairReceivedNoteNumber: true } } },
          take: 1,
        },
        troubleshoots: { where: { status: { in: openClaims }, isDeleted: false }, select: { troubleshootNumber: true }, take: 1 },
      },
    }),
  ])
  if (!invoice || invoice.isDeleted) throw new NotFoundError("Invoice", String(invoiceId))
  const { deliveryNotes, invoiceNumber, draftNumber, ...invoiceFields } = invoice
  return {
    invoice: { ...invoiceFields, number: invoiceNumber ?? draftNumber, deliveryNoteStatus: deliveryNotes[0]?.status ?? null },
    targets: creditTargets(invoice, credited),
    left: invoiceLeft(invoice.grandTotal, credited),
    units: units.map(({ id, productId, serialNumber, status, invoicePicks, repairReceivedNoteItems, troubleshoots }) => {
      const repairNumber = repairReceivedNoteItems[0]?.repairReceivedNote.repairReceivedNoteNumber
      const claimNumber = troubleshoots[0]?.troubleshootNumber
      return {
        id,
        productId,
        serialNumber,
        pickId: invoicePicks[0]?.id ?? null,
        problem: returnProblem(status, repairNumber, claimNumber),
      } satisfies InvoiceUnit & { pickId: number | null }
    }),
  }
}

/** Why a unit the customer has can't come back on a credit note, or null when it can. */
function returnProblem(status: SerialItemStatus, repairNumber: string | undefined, claimNumber: string | undefined) {
  if (status === "replaced") return "was replaced under warranty: the customer has another unit for it"
  if (repairNumber) return `is being repaired on ${repairNumber}`
  if (claimNumber) return `has an open warranty claim, ${claimNumber}`
  return null
}

const toDecimals = ({ quantity, subtotal, discount, vat, total }: CreditFigures) => ({
  quantity: fromHundredths(quantity),
  subtotal: fromHundredths(subtotal),
  discountAmount: fromHundredths(discount),
  taxAmount: fromHundredths(vat),
  lineTotal: fromHundredths(total),
})

/** What can still be credited on a finalized invoice (409 when nothing may be): the form's choices. */
export async function getCreditableInvoice(invoiceId: number, exceptNoteId?: number) {
  const { invoice, targets, left, units } = await loadCreditedInvoice(db, invoiceId, exceptNoteId)
  assertCreditable(invoice)
  const products = new Map(invoice.items.map((item) => [item.productId, item.product]))
  return {
    id: invoiceId,
    invoiceNumber: invoice.number,
    finalizedAt: invoice.finalizedAt,
    customer: invoice.customer,
    grandTotal: invoice.grandTotal,
    left: fromHundredths(left),
    goodsReturnProblem: goodsReturnProblem(invoice),
    lines: targets.map(({ invoiceItemId, productId, description, taxRate, charged, left: lineLeft }) => ({
      invoiceItemId,
      productId,
      product: (productId && products.get(productId)) || null,
      description,
      taxRate,
      charged: toDecimals(charged),
      left: toDecimals(lineLeft),
      withoutSerial: productId === null ? NO_QUANTITY : returnableWithoutSerial(productId, targets, units),
      units: units.filter((unit) => unit.productId === productId).map(({ id, serialNumber, problem }) => ({ id, serialNumber, problem })),
    })),
  }
}

/** The same for a note being edited, with what the note itself credits free again. */
export async function getCreditableInvoiceOfNote(id: number) {
  const note = await db.creditNote.findUnique({ where: { id }, select: { invoiceId: true, isDeleted: true } })
  if (!note || note.isDeleted) throw new NotFoundError("Credit note", String(id))
  return getCreditableInvoice(note.invoiceId, id)
}

/** Locks the invoice until the transaction ends, so what is left can't change before the note is saved. */
export async function lockCreditedInvoice(tx: Tx, invoiceId: number, exceptNoteId?: number) {
  await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`
  return loadCreditedInvoice(tx, invoiceId, exceptNoteId)
}
