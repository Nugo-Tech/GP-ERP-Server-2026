import type { InvoicePaymentMethod, Prisma, QuotationStatus } from "#generated/prisma/client.js"
import { BadRequestError } from "#http/errors.js"
import type { Actor } from "#security/auth.plugin.js"
import { sameGoods } from "#modules/sales/invoices/invoices.rules.js"
import { openQuotationStatuses } from "#modules/sales/quotations/quotations.rules.js"
import { ConfirmationMismatchError } from "#modules/after-sales/repair-invoices/repair-invoices.errors.js"
import { partsOf } from "#modules/after-sales/repair-invoices/repair-invoices.service.lines.js"
import { PartsChangedError, QuotationOpenError, QuotationStatusError } from "./repair-quotations.errors.js"
import { ALLOWED_FROM, invoiceStart, quotedLine, quotedMethodProblem, quotedTotals } from "./repair-quotations.rules.js"

// What a repair's or warranty claim's other documents need of its quotation: whether one is open, and an invoice made
// from it. Called with the repair or claim locked, and it is locked before every change of its quotation, so the
// answer holds until the transaction ends.

type Tx = Prisma.TransactionClient

/** Whose quotation. */
export type QuotedDocument = { repairId: number } | { warrantyClaimId: number }

/**
 * Locks the quotation an invoice is made from (400 when it isn't this repair's or claim's; 409 QUOTATION_STATUS unless it
 * is confirmed, or 0.00) and returns what the invoice takes from it: its header with the confirmation, and its lines.
 * `method` is how the invoice says it was paid (400 when it doesn't fit the confirmation).
 */
export async function quotationToInvoice(tx: Tx, id: number, of: QuotedDocument, documentNumber: string, method: InvoicePaymentMethod | null) {
  await tx.$executeRaw`SELECT 1 FROM "Quotation" WHERE id = ${id} FOR UPDATE`
  const quotation = await tx.quotation.findFirst({
    where: { id, ...of, isDeleted: false },
    include: { items: { where: { isDeleted: false }, orderBy: { lineNo: "asc" } } },
  })
  if (!quotation) {
    throw new BadRequestError(`Quotation ${id} isn't one of ${documentNumber}'s quotations`, { fields: { quotationId: `Not ${documentNumber}'s` } })
  }
  if (!openQuotationStatuses.includes(quotation.status)) throw new QuotationStatusError(quotation.quotationNumber, quotation.status, "invoiced")
  const start = invoiceStart(quotation)
  if (start === null) throw new QuotationStatusError(quotation.quotationNumber, quotation.status, "invoiced before its payment or credit is confirmed")
  if ("problem" in start) throw new ConfirmationMismatchError(start.problem)
  const methodProblem = quotedMethodProblem(start.status, method)
  if (methodProblem) throw new BadRequestError(methodProblem, { fields: { paymentMethod: methodProblem } })
  return {
    quotationNumber: quotation.quotationNumber,
    header: { quotationId: id, ...quotedTotals(quotation), ...start },
    lines: quotation.items.map(quotedLine),
  }
}

/**
 * The lines of a repair invoice made from a quotation: as quoted, with each product's cost and warranty now and its
 * part's tracking type. 409 PARTS_CHANGED unless the repair's parts are still the ones quoted.
 */
export async function quotedPartLines(
  tx: Tx,
  repair: { id: number; repairNumber: string },
  { quotationNumber, lines }: Pick<Awaited<ReturnType<typeof quotationToInvoice>>, "quotationNumber" | "lines">,
) {
  const parts = await partsOf(tx, repair.id)
  if (!sameGoods(lines, parts)) throw new PartsChangedError(repair.repairNumber, quotationNumber, true)
  return lines.map((line) => {
    const part = parts.find((candidate) => candidate.productId === line.productId)! // sameGoods
    return { ...line, unitCost: part.product.cost, warrantyMonths: part.product.warrantyMonths, trackingType: part.trackingType }
  })
}

/** The quotation's own last step, taken from it (docs/decisions/document-lifecycles.md rule 2); cancelling the invoice keeps it. */
export async function markInvoiced(tx: Tx, id: number, actor: Actor) {
  await tx.quotation.update({ where: { id }, data: { status: "invoiceCreated", modifiedBy: actor.id, modifiedAt: new Date() } })
}

/** 409 QUOTATION_OPEN while the repair or claim has an open quotation (`next` says what to do instead). */
export async function assertNoOpenQuotation(tx: Tx, of: QuotedDocument, documentNumber: string, next: string) {
  const open = await tx.quotation.findFirst({
    where: { ...of, status: { in: openQuotationStatuses }, isDeleted: false },
    select: { quotationNumber: true },
  })
  if (open) throw new QuotationOpenError(documentNumber, open.quotationNumber, next)
}

/** 409 QUOTATION_STATUS unless the quotation is in a status the action is allowed from (ALLOWED_FROM). */
export function assertQuotationStatus(quotation: { status: QuotationStatus; quotationNumber: string }, action: keyof typeof ALLOWED_FROM, words: string) {
  if (!(ALLOWED_FROM[action] as readonly QuotationStatus[]).includes(quotation.status)) {
    throw new QuotationStatusError(quotation.quotationNumber, quotation.status, words)
  }
}
