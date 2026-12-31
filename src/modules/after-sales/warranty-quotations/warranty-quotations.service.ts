import { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { paginate, searchWords } from "#http/pagination.js"
import { documentMadeWith } from "#http/requestKey.js"
import type { LineAmounts } from "#money/lineAmounts.js"
import type { Actor } from "#security/auth.plugin.js"
import type { PermissionKey } from "#security/permissions.js"
import { getSettings, today } from "#modules/admin/settings/settings.service.js"
import { activateCustomer } from "#modules/master-data/customers/customers.service.activity.js"
import { nextDocumentNumber } from "#modules/system/numbers/numbers.service.js"
import { cancelledStatusOf, openQuotationStatuses } from "#modules/sales/quotations/quotations.rules.js"
import { assertInvoicesCancelled, assertValidUntil } from "#modules/sales/quotations/quotations.service.js"
import { ConfirmationMismatchError } from "#modules/after-sales/repair-invoices/repair-invoices.errors.js"
import { QuotationWithoutDocumentError } from "#modules/after-sales/repair-quotations/repair-quotations.errors.js"
import { assertNoOpenQuotation, assertQuotationStatus } from "#modules/after-sales/repair-quotations/repair-quotations.service.invoice.js"
import { TroubleshootStatusError } from "#modules/after-sales/troubleshoots/troubleshoots.errors.js"
import { allows } from "#modules/after-sales/troubleshoots/troubleshoots.rules.js"
import { WarrantyInvoiceExistsError } from "#modules/after-sales/warranty-invoices/warranty-invoices.errors.js"
import { changesFee } from "#modules/after-sales/warranty-invoices/warranty-invoices.rules.js"
import {
  assertFeeAllowed,
  claimSummarySelect,
  customerFor,
  findLiveInvoice,
  lockClaim,
  recordClaimStep,
  type Claim,
  type Tx,
} from "#modules/after-sales/warranty-invoices/warranty-invoices.service.claims.js"
import { feePricing, replacementLine } from "#modules/after-sales/warranty-invoices/warranty-invoices.service.lines.js"
import type {
  CreateWarrantyQuotationBody,
  ListWarrantyQuotationsQuery,
  QuotedReplacementInput,
  UpdateWarrantyQuotationBody,
} from "./warranty-quotations.schema.js"

// Warranty quotations (docs/plans/after-sales-quotations.md): what a warranty replacement will cost, given to the
// customer before its invoice, a `Quotation` of type warranty with `warrantyClaimId`, numbered like every quotation and
// without a sales order. Its lines are the replacement products at 0.00 and its charge the claim's fee, priced by the
// same functions as the warranty invoice (warranty-invoices.service.lines.ts), so the invoice made from it is equal to
// the cent. The statuses and rules are a repair quotation's (repair-quotations.rules.ts), except that a 0.00 one has
// nothing to confirm: its invoice is made from it while active or expired. The warranty of each unit is chosen on the
// invoice (POST /warranty-invoices), where its stock is checked too; the quotation moves none. Every step is in the claim's
// history, in one transaction (D9). Locks, in this order: the claim, the quotation, its invoices.

const person = { select: { id: true, name: true } } as const

const summaryInclude = {
  customer: { select: { id: true, code: true, name: true } },
  warrantyClaim: { select: claimSummarySelect },
  confirmedBy: person,
  creator: person,
} satisfies Prisma.QuotationInclude

// The detail also carries what the printed quotation shows: the customer's address and the faulty unit's sale.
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
    include: { product: { select: { sku: true, description: true, imageUrl: true } } },
  },
  warrantyClaim: { select: { ...claimSummarySelect, fee: true, oldInvoiceNumber: true, oldInvoice: { select: { finalizedAt: true } } } },
  canceller: person,
  invoices: {
    where: { isDeleted: false },
    orderBy: { id: "desc" },
    select: { id: true, draftNumber: true, invoiceNumber: true, status: true },
  },
} satisfies Prisma.QuotationInclude

/** Locks the quotation's claim (null when an imported one names none), then the quotation. 404 for any other quotation. */
async function lockClaimAndQuotation(tx: Tx, id: number) {
  const found = await tx.quotation.findUnique({ where: { id }, select: { type: true, warrantyClaimId: true, isDeleted: true } })
  if (!found || found.isDeleted || found.type !== "warranty") throw new NotFoundError("Warranty quotation", String(id))
  const claim = found.warrantyClaimId === null ? null : await lockClaim(tx, found.warrantyClaimId)
  await tx.$executeRaw`SELECT 1 FROM "Quotation" WHERE id = ${id} FOR UPDATE`
  const quotation = await tx.quotation.findUniqueOrThrow({
    where: { id },
    select: { status: true, quotationNumber: true, quotationDate: true, validUntil: true, serviceCharge: true, serviceTaxRate: true, grandTotal: true },
  })
  return { claim, quotation }
}

/** The quotation's claim: 409 QUOTATION_WITHOUT_DOCUMENT when an imported one names none. */
function requireClaim(claim: Claim | null, quotation: { quotationNumber: string }): Claim {
  if (claim === null) throw new QuotationWithoutDocumentError(quotation.quotationNumber, "warranty claim")
  return claim
}

/** One line per replacement product, as its invoice has it (replacementLine), with the product's price as the list price. */
async function quotedLines(tx: Tx, lines: readonly QuotedReplacementInput[], vatRate: number) {
  const products = await tx.product.findMany({
    where: { id: { in: lines.map((line) => line.productId) }, isDeleted: false },
    select: { id: true, sku: true, title: true, cost: true, price: true, soldInFractions: true },
  })
  const taxRate = new Prisma.Decimal(vatRate)
  return lines.map((line, index) => {
    const lineNo = index + 1
    const product = products.find(({ id }) => id === line.productId)
    if (!product) throw new BadRequestError(`Line ${lineNo}: product ${line.productId} doesn't exist or is deleted`, { fields: { lines: "Not a product" } })
    return { ...replacementLine(product, lineNo, line.quantity, taxRate), listPrice: product.price }
  })
}

export function listWarrantyQuotations({ q, since, status, ...page }: ListWarrantyQuotationsQuery) {
  const where: Prisma.QuotationWhereInput = {
    AND: [
      // Every word must match one of these.
      ...searchWords(q).map((word) => {
        const contains = { contains: word, mode: "insensitive" as const }
        return {
          OR: [
            { quotationNumber: contains },
            { customer: { OR: [{ code: contains }, { name: contains }] } },
            { warrantyClaim: { is: { troubleshootNumber: contains } } },
            { warrantyClaim: { is: { serialNumber: contains } } },
          ],
        }
      }),
      // An open one still needs someone, so it stays in a list however old it is.
      since ? { OR: [{ createdAt: { gte: since } }, { status: { in: openQuotationStatuses } }] } : {},
    ],
    type: "warranty",
    ...(status && { status }),
    isDeleted: false,
  }
  return paginate(
    page,
    (args) => db.quotation.findMany({ where, include: summaryInclude, orderBy: { id: "desc" }, ...args }),
    () => db.quotation.count({ where }),
  )
}

/** List rows of just these warranty quotations, e.g. the ones a live `warrantyQuotation` event named (others are left out). */
export function listWarrantyQuotationsByIds(ids: number[]) {
  return db.quotation.findMany({ where: { id: { in: ids }, type: "warranty", isDeleted: false }, include: summaryInclude, orderBy: { id: "desc" } })
}

export async function getWarrantyQuotation(id: number) {
  const quotation = await db.quotation.findUnique({ where: { id }, include: detailInclude })
  if (!quotation || quotation.isDeleted || quotation.type !== "warranty") throw new NotFoundError("Warranty quotation", String(id))
  if (!quotation.warrantyClaim) return { ...quotation, warrantyClaim: null }
  const { oldInvoice, ...claim } = quotation.warrantyClaim
  return { ...quotation, warrantyClaim: { ...claim, oldInvoiceFinalizedAt: oldInvoice?.finalizedAt ?? null } }
}

/**
 * An active quotation for a claim that may be invoiced (409 TROUBLESHOOT_STATUS) without an open one (409
 * QUOTATION_OPEN) or an invoice that isn't cancelled (409 WARRANTY_INVOICE_EXISTS). The customer is the claim's (a non-GP
 * claim has none: required); the fee is the claim's unless sent.
 */
export async function createWarrantyQuotation(
  { troubleshootId, customerId, fee, addVat, lines, quotationDate, ...data }: CreateWarrantyQuotationBody,
  actor: Actor,
  granted: readonly PermissionKey[],
  requestKey?: string,
) {
  const settings = await getSettings()
  const day = quotationDate ?? today(settings.timezone)
  assertValidUntil(day, data.validUntil)
  const { id } = await db.$transaction(async (tx) => {
    const existingId = await documentMadeWith(tx, "Quotation", requestKey)
    if (existingId) return { id: existingId }
    const claim = await lockClaim(tx, troubleshootId)
    if (!allows("createInvoice", claim.status)) throw new TroubleshootStatusError(claim.troubleshootNumber, claim.status, "quoted")
    assertFeeAllowed(changesFee(fee, claim.fee, addVat, true), "WARRANTY_QUOTATIONS.CHANGE_FEE", granted)
    await assertNoOpenQuotation(tx, { warrantyClaimId: troubleshootId }, claim.troubleshootNumber, "edit or cancel it instead")
    const liveInvoice = await findLiveInvoice(tx, troubleshootId)
    if (liveInvoice) throw new WarrantyInvoiceExistsError(claim.troubleshootNumber, liveInvoice.invoiceNumber ?? liveInvoice.draftNumber)
    const recipientId = await customerFor(tx, claim, customerId)

    const newLines = await quotedLines(tx, lines, settings.vatRate)
    const quotation = await tx.quotation.create({
      data: {
        ...data,
        quotationNumber: await nextDocumentNumber(tx, "QT", actor.branchId),
        requestKey,
        type: "warranty",
        warrantyClaimId: troubleshootId,
        customerId: recipientId,
        salesManagerId: actor.id, // as on the warranty invoice: who makes it
        quotationDate: day,
        ...feePricing(newLines, fee === undefined ? claim.fee : fee, addVat, settings.vatRate),
        branchId: actor.branchId,
        createdBy: actor.id,
      },
    })
    await tx.quotationItem.createMany({ data: newLines.map((line) => ({ ...line, quotationId: quotation.id, createdBy: actor.id })) })
    await recordClaimStep(tx, claim, "quotationCreated", claim.status, actor, quotation.quotationNumber)
    return quotation
  })
  return getWarrantyQuotation(id)
}

/**
 * Active or expired only. Sending `lines` replaces every line; sending `lines`, `fee` or `addVat` prices the fee again with
 * the current VAT rate.
 */
export async function updateWarrantyQuotation(
  id: number,
  { lines, fee, addVat, customerId, ...data }: UpdateWarrantyQuotationBody,
  actor: Actor,
  granted: readonly PermissionKey[],
) {
  const { vatRate } = await getSettings()
  await db.$transaction(async (tx) => {
    const { claim: lockedClaim, quotation } = await lockClaimAndQuotation(tx, id)
    assertQuotationStatus(quotation, "edit", "edited")
    const claim = requireClaim(lockedClaim, quotation)
    // A fee priced with a 0 rate had no VAT added; without a fee, VAT would be added to one added now.
    const hadVat = !quotation.serviceTaxRate?.isZero()
    assertFeeAllowed(changesFee(fee, quotation.serviceCharge, addVat, hadVat), "WARRANTY_QUOTATIONS.CHANGE_FEE", granted)
    assertValidUntil(data.quotationDate ?? quotation.quotationDate, data.validUntil === undefined ? quotation.validUntil : data.validUntil)
    const recipient = customerId === undefined ? {} : { customerId: await customerFor(tx, claim, customerId) }

    const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
    let pricing = {}
    if (lines !== undefined || fee !== undefined || addVat !== undefined) {
      let quotationLines: LineAmounts[]
      if (lines === undefined) {
        quotationLines = await tx.quotationItem.findMany({ where: { quotationId: id, isDeleted: false } })
      } else {
        const newLines = await quotedLines(tx, lines, vatRate)
        await tx.quotationItem.updateMany({ where: { quotationId: id, isDeleted: false }, data: { isDeleted: true, ...modified } })
        await tx.quotationItem.createMany({ data: newLines.map((line) => ({ ...line, quotationId: id, createdBy: actor.id })) })
        quotationLines = newLines
      }
      pricing = feePricing(quotationLines, fee === undefined ? quotation.serviceCharge : fee, addVat ?? hadVat, vatRate)
    }
    await tx.quotation.update({ where: { id }, data: { ...data, ...recipient, ...pricing, ...modified } })
  })
  return getWarrantyQuotation(id)
}

/** The customer paid the fee, or was given credit for it. A 0.00 one has nothing to confirm (409 CONFIRMATION_MISMATCH). */
export async function confirmWarrantyQuotation(id: number, kind: "payment" | "credit", actor: Actor) {
  await db.$transaction(async (tx) => {
    const { claim: lockedClaim, quotation } = await lockClaimAndQuotation(tx, id)
    assertQuotationStatus(quotation, "confirm", `${kind} confirmed`)
    const claim = requireClaim(lockedClaim, quotation)
    if (quotation.grandTotal.isZero()) throw new ConfirmationMismatchError("It is 0.00, so there's nothing to pay: make its invoice")

    const now = new Date()
    const { customerId } = await tx.quotation.update({
      where: { id },
      data: { status: `${kind}Confirmed`, confirmedById: actor.id, confirmedAt: now, modifiedBy: actor.id, modifiedAt: now },
    })
    await activateCustomer(tx, customerId)
    const action = kind === "payment" ? "quotationPaymentConfirmed" : "quotationCreditConfirmed"
    await recordClaimStep(tx, claim, action, claim.status, actor, quotation.quotationNumber)
  })
  return getWarrantyQuotation(id)
}

/** A confirmed quotation back to active, so it can be edited. */
export async function undoWarrantyQuotationConfirmation(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    const { claim, quotation } = await lockClaimAndQuotation(tx, id)
    assertQuotationStatus(quotation, "undoConfirmation", "undone")
    await tx.quotation.update({
      where: { id },
      data: { status: "active", confirmedById: null, confirmedAt: null, modifiedBy: actor.id, modifiedAt: new Date() },
    })
    if (claim) await recordClaimStep(tx, claim, "quotationConfirmationUndone", claim.status, actor, quotation.quotationNumber)
  })
  return getWarrantyQuotation(id)
}

/**
 * Cancels it at the stage it is at (cancelledStatusOf), with a reason kept in the claim's history too. One that was
 * invoiced only once that invoice is cancelled (409 INVOICE_NOT_CANCELLED). There is no reopening: a new one is made.
 */
export async function cancelWarrantyQuotation(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const { claim, quotation } = await lockClaimAndQuotation(tx, id)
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
    if (claim) await recordClaimStep(tx, claim, "quotationCancelled", claim.status, actor, reason)
  })
  return getWarrantyQuotation(id)
}
