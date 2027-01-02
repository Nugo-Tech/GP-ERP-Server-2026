import { describe, expect, it } from "vitest"
import { Prisma } from "#generated/prisma/client.js"
import { quotedLine } from "#modules/after-sales/repair-quotations/repair-quotations.rules.js"
import type { Claim, Tx } from "#modules/after-sales/warranty-invoices/warranty-invoices.service.claims.js"
import { buildLines, feePricing, replacementLine } from "#modules/after-sales/warranty-invoices/warranty-invoices.service.lines.js"
import { createWarrantyInvoiceBody } from "#modules/after-sales/warranty-invoices/warranty-invoices.schema.js"
import { createWarrantyQuotationBody, updateWarrantyQuotationBody } from "../warranty-quotations.schema.js"

const d = (value: number | string) => new Prisma.Decimal(value)

// Products as the database returns them, so the invoice's lines are built without one.
const products = ["PROD000001", "PROD000002"].map((id) => ({
  id,
  sku: id,
  title: `Inverter ${id}`,
  cost: d(900),
  price: d(1500),
  warrantyMonths: 60,
  trackingType: "quantity",
  soldInFractions: false,
  stockAvailable: d(10),
  isDeleted: false,
}))
const tx = { product: { findMany: () => Promise.resolve(products) }, invoiceItem: { findFirst: () => Promise.resolve(null) } } as unknown as Tx
const claim = { productId: null, oldInvoiceId: null } as Claim

describe("a warranty claim's quotation and its invoice", () => {
  it.each([
    ["no fee", null, true],
    ["a fee with VAT", "2500.55", true],
    ["a fee without VAT", "2500.55", false],
  ])("are equal to the cent, line by line, with %s", async (_, fee, addVat) => {
    const lines = [
      { productId: "PROD000001", quantity: d(2) },
      { productId: "PROD000002", quantity: d(1) },
    ]
    const quoted = lines.map((line, index) => replacementLine(products[index]!, index + 1, line.quantity, d(18)))
    const invoiced = await buildLines(tx, lines.map((line) => ({ ...line, warranty: { choice: "full" as const } })), claim, 18, new Date("2026-12-29"))
    quoted.forEach((line, index) => expect(quotedLine(line)).toEqual(quotedLine(invoiced[index]!)))

    const charge = fee === null ? null : d(fee)
    expect(feePricing(quoted, charge, addVat, 18)).toEqual(feePricing(invoiced, charge, addVat, 18))
  })
})

describe("the bodies", () => {
  const lines = [{ productId: "PROD000001", quantity: 1 }]

  it("has each product once, and an edit never resets what isn't sent", () => {
    expect(createWarrantyQuotationBody.parse({ troubleshootId: 1, lines })).toMatchObject({ addVat: true, validUntil: null })
    expect(createWarrantyQuotationBody.safeParse({ troubleshootId: 1, lines: [...lines, ...lines] }).success).toBe(false)
    expect(updateWarrantyQuotationBody.parse({ terms: "7 days" })).toEqual({ terms: "7 days" })
  })

  it("an invoice made from it doesn't take the customer, the fee or its VAT", () => {
    const body = { troubleshootId: 1, collectionMethod: "pickup", quotationId: 2, lines: [{ ...lines[0]!, warranty: { choice: "full" } }] }
    expect(createWarrantyInvoiceBody.safeParse(body).success).toBe(true)
    for (const sent of [{ customerId: "CUST000001" }, { fee: null }, { addVat: true }]) {
      expect(createWarrantyInvoiceBody.safeParse({ ...body, ...sent }).success).toBe(false)
      expect(createWarrantyInvoiceBody.safeParse({ ...body, quotationId: undefined, ...sent }).success).toBe(true)
    }
  })
})
