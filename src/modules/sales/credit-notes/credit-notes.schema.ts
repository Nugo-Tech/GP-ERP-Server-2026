import { z } from "zod"
import { dateOnly, money, quantity, quantityInput } from "#http/fields.js"
import { documentListLimit, onlySearchesAbove100, pageQuery, pageResult, searchText } from "#http/pagination.js"
import { approvalList } from "#modules/admin/approvals/approvals.schema.js"
import { documentCustomerWithContact } from "#modules/sales/invoices/invoices.schema.js"
import { expectedGrandTotal } from "#modules/sales/quotations/quotations.schema.js"
import { pickedWarehouseId } from "#modules/warehouse/warehouses/warehouses.schema.js"

const customerId = z.string().regex(/^CUST\d{6,}$/, "Must be a customer id like CUST000001")
// Integer ids: anything above 2^31 − 1 can't exist (and would fail in Prisma, not 404).
const intId = z.coerce.number().int().positive().max(2147483647)
const id = z.number().int().positive().max(2147483647)

const reason = z.string().trim().min(1, "Give a reason").max(500)

const invoiceId = id.describe("A finalized invoice whose goods left (or an imported one)")

export const creditNoteStatus = z
  .enum(["pending", "approved", "rejected", "cancelled"])
  .describe(
    "pending → approved | rejected (or approved on save when approval is off). Editing a rejected one → pending. " +
      "pending or rejected → cancelled. An approved one never changes",
  )

export const creditNoteType = z.enum(["goodsReturn", "amountOnly"]).describe("goodsReturn: goods come back into a warehouse. amountOnly: a price correction")

export const creditNoteIdParams = z.object({ id: intId })

export const creditNoteIdsQuery = z.object({
  ids: z
    .string()
    .regex(/^[1-9]\d*(,[1-9]\d*)*$/, "Comma-separated credit note ids")
    .transform((text) => [...new Set(text.split(",").map(Number))])
    .pipe(z.array(z.number().int().max(2147483647)).max(100))
    .describe("Comma-separated credit note ids, at most 100"),
})

export const listCreditNotesQuery = pageQuery.extend({
  limit: documentListLimit,
  q: searchText
    .optional()
    .describe("Every word (3+ characters) must match part of the credit note or invoice number or the customer's code or name"),
  since: dateOnly.optional().describe("Created on or after this day (UTC), plus every older one still pending: a list's usual window"),
  status: creditNoteStatus.optional(),
  type: creditNoteType.optional(),
  customerId: customerId.optional(),
  invoiceId: intId.optional(),
}).refine(...onlySearchesAbove100)

export const creditableInvoiceQuery = z.object({ invoiceId: intId })

const onceEach = <Item extends { invoiceItemId: number | null }>(items: Item[]) => new Set(items.map((item) => item.invoiceItemId)).size === items.length

const goodsReturnFields = z.object({
  type: z.literal("goodsReturn"),
  warehouseId: pickedWarehouseId,
  reason,
  items: z
    .array(
      z.object({
        invoiceItemId: id,
        quantity: quantityInput,
        serialItemIds: z.array(id).max(5000).default([]).describe("The returned units, when the invoice was sold with serial numbers"),
      }),
    )
    .min(1, "Add at least one product")
    .max(200)
    .refine(onceEach, "Each invoice line can be credited once per note"),
  expectedGrandTotal,
})

const amountOnlyFields = z.object({
  type: z.literal("amountOnly"),
  reason,
  items: z
    .array(
      z.object({
        invoiceItemId: id.nullable().describe("null: the invoice's service charge"),
        amount: money
          .refine((value) => value.gt(0), "Must be more than 0")
          .refine((value) => value.decimalPlaces() <= 2, "At most 2 decimals")
          .describe("To give back, VAT included"),
      }),
    )
    .min(1, "Add at least one line")
    .max(200)
    .refine(onceEach, "Each invoice line can be credited once per note"),
  expectedGrandTotal,
})

export const createCreditNoteBody = z.discriminatedUnion("type", [goodsReturnFields.extend({ invoiceId }), amountOnlyFields.extend({ invoiceId })])

// Every field is sent: the lines and the type depend on each other. The invoice never changes.
export const updateCreditNoteBody = z.discriminatedUnion("type", [goodsReturnFields, amountOnlyFields])

export const cancelCreditNoteBody = z.object({ reason })

const party = z.object({ id: z.string(), name: z.string() })

const returnedUnit = z.object({
  serialItem: z.object({
    id: z.number().int(),
    serialNumber: z.string(),
    palletNumber: z.string().nullable(),
    accessories: z.array(z.object({ serialNumber: z.string(), accessory: z.object({ name: z.string() }) })),
  }),
})

export const creditNoteItem = z.object({
  id: z.number().int(),
  lineNo: z.number().int(),
  invoiceItemId: z.number().int().nullable().describe("null for the invoice's service charge, or an imported line whose product isn't on the invoice"),
  isServiceCharge: z.boolean(),
  productId: z.string().nullable().describe("null for the service charge"),
  product: z
    .object({
      sku: z.string(),
      title: z.string(),
      description: z.string().nullable(),
      imageUrl: z.string().nullable(),
      category: z.object({ name: z.string() }),
    })
    .nullable(),
  description: z.string(),
  quantity: quantity.describe("Units returned; 0 on an amount only (an imported one keeps the old note's quantity)"),
  unitPrice: money.describe("The invoice line's, to read: the amounts are shares of the invoice's, not worked out from it"),
  taxRate: money,
  subtotal: money,
  discountAmount: money,
  taxAmount: money,
  lineTotal: money,
  serialItems: z.array(returnedUnit),
})

// A list row: the credit note without its lines.
export const creditNoteSummary = z.object({
  id: z.number().int(),
  creditNoteNumber: z.string().describe("CN26DEC01000001; imported GPTCN-1"),
  type: creditNoteType,
  status: creditNoteStatus,
  invoiceId: z.number().int(),
  invoice: z.object({ id: z.number().int(), invoiceNumber: z.string().nullable(), draftNumber: z.string() }),
  customerId: z.string(),
  customer: party.extend({ code: z.string() }),
  warehouseId: z.number().int().nullable().describe("Where the goods come back; null on an amount only and on an imported one"),
  reason: z.string().nullable().describe("null on an imported one"),
  subtotal: money,
  discountTotal: money,
  taxTotal: money,
  grandTotal: money,
  approvedBy: z.string().nullable(),
  approvedAt: z.date().nullable().describe("The printed date, and the day the reports count it"),
  cancelReason: z.string().nullable(),
  cancelledBy: z.string().nullable(),
  cancelledAt: z.date().nullable(),
  isImported: z.boolean().describe("From the old system: read only"),
  branchId: z.number().int().describe("The branch of the user who made it; GET /branches has its name"),
  createdBy: z.string().nullable(),
  creator: party.nullable(),
  createdAt: z.date(),
  modifiedBy: z.string().nullable(),
  modifiedAt: z.date().nullable(),
  isDeleted: z.boolean(),
})

// The detail also carries what the printed credit note shows.
export const creditNote = creditNoteSummary.extend({
  invoice: creditNoteSummary.shape.invoice.extend({ finalizedAt: z.date().nullable(), grandTotal: money, isImported: z.boolean() }),
  customer: documentCustomerWithContact,
  items: z.array(creditNoteItem),
  approver: party.nullable(),
  canceller: party.nullable(),
  approvals: approvalList,
})

export const creditNotePage = pageResult(creditNoteSummary)

export const creditNoteSummaryList = z.array(creditNoteSummary)

// What an invoice still has to credit: the form's choices.
const creditFigures = z.object({
  quantity,
  subtotal: money,
  discountAmount: money,
  taxAmount: money,
  lineTotal: money,
})

export const creditableInvoice = z.object({
  id: z.number().int(),
  invoiceNumber: z.string(),
  finalizedAt: z.date().nullable(),
  customer: party.extend({ code: z.string() }),
  grandTotal: money,
  left: money.describe("What the whole invoice can still be credited, other live credit notes taken off"),
  goodsReturnProblem: z.string().nullable().describe("Why goods can't be returned on it (only an amount can be credited); null when they can"),
  lines: z.array(
    z.object({
      invoiceItemId: z.number().int().nullable().describe("null: the invoice's service charge (an amount only)"),
      productId: z.string().nullable(),
      product: z.object({ sku: z.string(), title: z.string(), imageUrl: z.string().nullable() }).nullable(),
      description: z.string(),
      taxRate: money.describe("VAT percent, as charged"),
      charged: creditFigures,
      left: creditFigures.describe("What can still be credited; a credit's amounts are shares of these (docs/decisions/credit-notes.md)"),
      withoutSerial: quantity.describe("Units of the product that can come back without a serial number; the rest must be picked"),
      units: z
        .array(z.object({ id: z.number().int(), serialNumber: z.string(), problem: z.string().nullable() }))
        .describe("The product's units the customer has; problem: why one can't come back"),
    }),
  ),
})

export type ListCreditNotesQuery = z.infer<typeof listCreditNotesQuery>
export type CreateCreditNoteBody = z.infer<typeof createCreditNoteBody>
export type UpdateCreditNoteBody = z.infer<typeof updateCreditNoteBody>
