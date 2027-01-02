import { z } from "zod"
import { dateOnly, money, quantityInput } from "#http/fields.js"
import { documentListLimit, onlySearchesAbove100, pageQuery, pageResult, searchText } from "#http/pagination.js"
import { paymentTerms, quotationItem, quotationStatus } from "#modules/sales/quotations/quotations.schema.js"
import { quotationDetailFields, quotationSummaryFields } from "#modules/after-sales/repair-quotations/repair-quotations.schema.js"
import { claimSummary } from "#modules/after-sales/warranty-invoices/warranty-invoices.schema.js"

const customerId = z.string().regex(/^CUST\d{6,}$/, "Must be a customer id like CUST000001")
const productId = z.string().regex(/^PROD\d{6,}$/, "Must be a product id like PROD000001")
// Integer ids: anything above 2^31 − 1 can't exist (and would fail in Prisma, not 404).
const intId = z.coerce.number().int().positive().max(2147483647)
const text = (max: number) => z.string().trim().min(1).max(max)

// Money as the database stores it (Decimal(14, 2)): more decimals would be rounded on save, changing the amount typed.
const fee = money.refine((value) => value.gt(0), "Must be more than 0").refine((value) => value.decimalPlaces() <= 2, "At most 2 decimals")

export const warrantyQuotationIdParams = z.object({ id: intId })

export const warrantyQuotationIdsQuery = z.object({
  ids: z
    .string()
    .regex(/^[1-9]\d*(,[1-9]\d*)*$/, "Comma-separated quotation ids")
    .transform((list) => [...new Set(list.split(",").map(Number))])
    .pipe(z.array(z.number().int().max(2147483647)).max(100))
    .describe("Comma-separated quotation ids, at most 100 (ids of other quotations are left out)"),
})

export const listWarrantyQuotationsQuery = pageQuery
  .extend({
    limit: documentListLimit,
    q: searchText
      .optional()
      .describe("Every word (3+ characters) must match part of the quotation number, the troubleshoot number, the faulty serial, or the customer's code or name"),
    since: dateOnly.optional().describe("Created on or after this day (UTC), plus every older one still open (active, expired or confirmed): a list's usual window"),
    status: quotationStatus.optional(),
  })
  .refine(...onlySearchesAbove100)

export const quotedReplacementInput = z.object({
  productId: productId.describe("The replacement product"),
  quantity: quantityInput,
})

const warrantyQuotationFields = z.object({
  customerId: customerId.describe("Who gets the replacement. GP claim: the claim's customer (left out = it); non-GP claim: required"),
  quotationDate: dateOnly.describe("Today when left out on create"),
  validUntil: dateOnly.nullable(),
  notes: text(2000).nullable().describe("Internal, not printed"),
  terms: text(5000).nullable().describe("Printed on the quotation"),
  paymentTerms,
  fee: fee.nullable().describe("Without VAT; null: no fee. Left out on create: the claim's fee"),
  addVat: z.boolean().describe("VAT at the settings' rate on the fee (default true); false: no VAT, e.g. a delivery charge"),
  lines: z
    .array(quotedReplacementInput)
    .min(1)
    .max(20)
    .refine((lines) => new Set(lines.map((line) => line.productId)).size === lines.length, "Each product once")
    .describe("The replacement products, each at 0.00. Sending them replaces every line"),
})

export const createWarrantyQuotationBody = warrantyQuotationFields.extend({
  troubleshootId: intId.describe("A troubleshoot confirmed for replacement, without an open quotation or an invoice that isn't cancelled"),
  customerId: warrantyQuotationFields.shape.customerId.optional(),
  quotationDate: warrantyQuotationFields.shape.quotationDate.optional(),
  validUntil: warrantyQuotationFields.shape.validUntil.default(null),
  notes: warrantyQuotationFields.shape.notes.default(null),
  terms: warrantyQuotationFields.shape.terms.default(null),
  paymentTerms: warrantyQuotationFields.shape.paymentTerms.default("cashOnDelivery"),
  fee: warrantyQuotationFields.shape.fee.optional(),
  addVat: warrantyQuotationFields.shape.addVat.default(true),
})

// From the fields without defaults (see the pitfall in AGENTS.md).
export const updateWarrantyQuotationBody = warrantyQuotationFields.partial()

export const cancelWarrantyQuotationBody = z.object({ reason: text(500).describe("Why it is cancelled") })

// A list row.
export const warrantyQuotationSummary = quotationSummaryFields.extend({
  warrantyClaimId: z.number().int().nullable().describe("null only on an imported one that names no claim: it can only be read and cancelled"),
  warrantyClaim: claimSummary.nullable(),
  serviceCharge: money.nullable().describe("The claim's fee, without VAT; null: no fee (the quotation is 0.00)"),
  serviceTaxRate: money.nullable().describe("VAT percent on the fee: the settings' rate, or 0 when no VAT is added; null without a fee"),
})

export const warrantyQuotation = warrantyQuotationSummary.extend({
  ...quotationDetailFields.shape,
  items: z.array(quotationItem).describe("The replacement products, each at 0.00; the warranty each gets is chosen on the invoice"),
  warrantyClaim: claimSummary
    .extend({
      fee: money.nullable().describe("The claim's own, without VAT"),
      oldInvoiceNumber: z.string().nullable().describe("The invoice the faulty unit was sold on"),
      oldInvoiceFinalizedAt: z.date().nullable().describe("When the faulty unit was sold (its invoice's date)"),
    })
    .nullable(),
})

export const warrantyQuotationPage = pageResult(warrantyQuotationSummary)

export const warrantyQuotationSummaryList = z.array(warrantyQuotationSummary)

export type ListWarrantyQuotationsQuery = z.infer<typeof listWarrantyQuotationsQuery>
export type CreateWarrantyQuotationBody = z.infer<typeof createWarrantyQuotationBody>
export type UpdateWarrantyQuotationBody = z.infer<typeof updateWarrantyQuotationBody>
export type QuotedReplacementInput = z.infer<typeof quotedReplacementInput>
