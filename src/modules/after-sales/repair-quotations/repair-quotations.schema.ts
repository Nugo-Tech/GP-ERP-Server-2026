import { z } from "zod"
import { money, dateOnly, quantity } from "#http/fields.js"
import { pageQuery, pageResult, documentListLimit, onlySearchesAbove100, searchText } from "#http/pagination.js"
import { documentCustomerWithContact, invoiceStatus } from "#modules/sales/invoices/invoices.schema.js"
import { printedNoteItems } from "#modules/after-sales/repairs/repairs.schema.js"
import { paymentTerms, quotationItem, quotationStatus } from "#modules/sales/quotations/quotations.schema.js"
import { partPriceInput, repairSummary } from "#modules/after-sales/repair-invoices/repair-invoices.schema.js"

const customerId = z.string().regex(/^CUST\d{6,}$/, "Must be a customer id like CUST000001")
// Integer ids: anything above 2^31 − 1 can't exist (and would fail in Prisma, not 404).
const intId = z.coerce.number().int().positive().max(2147483647)
const text = (max: number) => z.string().trim().min(1).max(max)

// Money as the database stores it (Decimal(14, 2)): more decimals would be rounded on save, changing the amount typed.
const amount = money.refine((value) => value.gte(0), "Must be 0 or more").refine((value) => value.decimalPlaces() <= 2, "At most 2 decimals")

export const repairQuotationIdParams = z.object({ id: intId })

export const repairQuotationIdsQuery = z.object({
  ids: z
    .string()
    .regex(/^[1-9]\d*(,[1-9]\d*)*$/, "Comma-separated quotation ids")
    .transform((list) => [...new Set(list.split(",").map(Number))])
    .pipe(z.array(z.number().int().max(2147483647)).max(100))
    .describe("Comma-separated quotation ids, at most 100 (ids of other quotations are left out)"),
})

export const listRepairQuotationsQuery = pageQuery
  .extend({
    limit: documentListLimit,
    q: searchText
      .optional()
      .describe("Every word (3+ characters) must match part of the quotation number, the repair or note number, or the customer's code or name"),
    since: dateOnly.optional().describe("Created on or after this day (UTC), plus every older one still open (active, expired or confirmed): a list's usual window"),
    status: quotationStatus.optional(),
  })
  .refine(...onlySearchesAbove100)

const repairQuotationFields = z.object({
  customerId: customerId.describe("Who will pay. Left out on create: the note's customer (a non-GP note has none: required)"),
  quotationDate: dateOnly.describe("Today when left out on create"),
  validUntil: dateOnly.nullable(),
  notes: text(2000).nullable().describe("Internal, not printed"),
  terms: text(5000).nullable().describe("Printed on the quotation"),
  paymentTerms,
  serviceCharge: amount.describe("Without VAT. Left out on create: the repair's (required while the repair has none)"),
  prices: z
    .array(partPriceInput)
    .max(100)
    .refine((prices) => new Set(prices.map((price) => price.productId)).size === prices.length, "Each product once")
    .describe("Prices of the repair's spare parts to set. A part left out keeps its price (on create, or a new part: its product's)"),
})

export const createRepairQuotationBody = repairQuotationFields.extend({
  repairId: intId.describe("A repair in progress or completed, without an open quotation or an invoice that isn't cancelled"),
  customerId: repairQuotationFields.shape.customerId.optional(),
  quotationDate: repairQuotationFields.shape.quotationDate.optional(),
  validUntil: repairQuotationFields.shape.validUntil.default(null),
  notes: repairQuotationFields.shape.notes.default(null),
  terms: repairQuotationFields.shape.terms.default(null),
  paymentTerms: repairQuotationFields.shape.paymentTerms.default("cashOnDelivery"),
  serviceCharge: repairQuotationFields.shape.serviceCharge.optional(),
  prices: repairQuotationFields.shape.prices.default([]),
})

// From the fields without defaults (see the pitfall in AGENTS.md).
export const updateRepairQuotationBody = repairQuotationFields.partial()

export const cancelRepairQuotationBody = z.object({ reason: text(500).describe("Why it is cancelled") })

const person = z.object({ id: z.string(), name: z.string() })

// What a repair's and a warranty claim's quotation both show in a list row (warranty-quotations.schema.ts adds the claim).
export const quotationSummaryFields = z.object({
  id: z.number().int(),
  quotationNumber: z.string().describe("QT26DEC01000003"),
  status: quotationStatus,
  customerId: z.string(),
  customer: person.extend({ code: z.string() }),
  quotationDate: dateOnly,
  validUntil: dateOnly.nullable(),
  subtotal: money.describe("The lines' subtotals plus the charge, without VAT"),
  discountTotal: money.describe("Always 0, except on imported ones"),
  taxTotal: money,
  grandTotal: money,
  notes: z.string().nullable().describe("Internal, not printed"),
  terms: z.string().nullable().describe("Printed on the quotation"),
  paymentTerms: paymentTerms.nullable(),
  confirmedById: z.string().nullable().describe("Who confirmed its payment or credit; kept when cancelled, cleared when undone"),
  confirmedBy: person.nullable(),
  confirmedAt: z.date().nullable(),
  cancelReason: z.string().nullable().describe("Why it was cancelled (the server's reason when expired)"),
  cancelledBy: z.string().nullable(),
  cancelledAt: z.date().nullable(),
  isImported: z.boolean().describe("From the old system"),
  branchId: z.number().int().describe("The branch of the user who made it; GET /branches has its name"),
  createdBy: z.string().nullable(),
  creator: person.nullable(),
  createdAt: z.date(),
  modifiedBy: z.string().nullable(),
  modifiedAt: z.date().nullable(),
  isDeleted: z.boolean(),
})

// What both show on their own page besides.
export const quotationDetailFields = z.object({
  customer: documentCustomerWithContact,
  canceller: person.nullable(),
  invoices: z
    .array(z.object({ id: z.number().int(), draftNumber: z.string(), invoiceNumber: z.string().nullable(), status: invoiceStatus }))
    .describe("The invoices made from it, newest first; at most one isn't cancelled"),
})

// A list row.
export const repairQuotationSummary = quotationSummaryFields.extend({
  repairId: z.number().int().nullable().describe("null only on an imported one that names no repair: it can only be read and cancelled"),
  repair: repairSummary.nullable(),
  serviceCharge: money.nullable().describe("Without VAT; always set on a repair quotation"),
  serviceTaxRate: money.nullable().describe("VAT percent on the service charge, from the settings when it was saved"),
})

export const repairQuotation = repairQuotationSummary.extend({
  ...quotationDetailFields.shape,
  items: z.array(quotationItem).describe("One line per spare part of the repair, in its order"),
  partsChanged: z
    .boolean()
    .describe("The repair's spare parts are no longer the ones quoted (while it is open): it can't be confirmed or invoiced until it is updated"),
  repair: repairSummary
    .extend({
      reportDate: dateOnly,
      technician: person,
      errorDescription: z.string().nullable(),
      repairTypes: z.array(z.string()),
      serviceCharge: money.nullable().describe("The repair's own"),
      parts: z
        .array(
          z.object({
            productId: z.string(),
            quantity,
            product: z.object({ sku: z.string(), title: z.string(), price: money.describe("The product's own now") }),
          }),
        )
        .describe("Its spare parts now: what editing the quotation puts on it"),
      repairReceivedNote: repairSummary.shape.repairReceivedNote.extend({
        items: printedNoteItems,
        receivedAt: z.date(),
        customerPhone: z.string().nullable().describe("Non-GP item"),
        requesterName: z.string().nullable().describe("GP item brought in by someone who isn't the customer"),
      }),
    })
    .nullable(),
})

export const repairQuotationPage = pageResult(repairQuotationSummary)

export const repairQuotationSummaryList = z.array(repairQuotationSummary)

export type ListRepairQuotationsQuery = z.infer<typeof listRepairQuotationsQuery>
export type CreateRepairQuotationBody = z.infer<typeof createRepairQuotationBody>
export type UpdateRepairQuotationBody = z.infer<typeof updateRepairQuotationBody>
