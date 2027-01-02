import { describe, expect, it } from "vitest"
import { Prisma } from "#generated/prisma/client.js"
import { repairInvoiceTotals } from "#modules/after-sales/repair-invoices/repair-invoices.rules.js"
import { buildLines, priceParts } from "#modules/after-sales/repair-invoices/repair-invoices.service.lines.js"
import type { Tx } from "#modules/after-sales/repair-invoices/repair-invoices.service.jobs.js"
import { ALLOWED_FROM, changesAgreed, invoiceStart, keptCharge, quotedLine, quotedMethodProblem, quotedTotals } from "../repair-quotations.rules.js"
import { createRepairQuotationBody, updateRepairQuotationBody } from "../repair-quotations.schema.js"

const d = (value: number | string) => new Prisma.Decimal(value)
const vat = d(18)

// A repair's parts as the database returns them, so the functions that price them run without one.
const parts = [
  { productId: "PROD000001", quantity: 2, trackingType: "quantity", product: { title: "Fan", price: d("1234.57"), cost: d(900), warrantyMonths: 6 } },
  { productId: "PROD000002", quantity: 7, trackingType: "none", product: { title: "Fuse", price: d("0.03"), cost: d("0.01"), warrantyMonths: 0 } },
  { productId: "PROD000003", quantity: 3, trackingType: "serial", product: { title: "Board", price: d("333.33"), cost: d(200), warrantyMonths: 12 } },
]
const tx = { repairPart: { findMany: () => Promise.resolve(parts) } } as unknown as Tx
const guard = { charge: d("2500.50"), keptCharge: d("2500.50"), granted: [] } as const

describe("a repair's quotation and its invoice", () => {
  it("are equal to the cent, line by line, whether the invoice is made from the quotation or without one", async () => {
    const quoted = (await priceParts(tx, 1, [], [], vat, { ...guard, key: "REPAIR_QUOTATIONS.CHANGE_PRICES" })).map(({ line }) => line)
    const direct = await buildLines(tx, 1, [], [], vat, { ...guard, key: "REPAIR_INVOICES.CHANGE_PRICES" })
    expect(quoted).toHaveLength(3)
    quoted.forEach((line, index) => {
      expect(quotedLine(line)).toEqual(quotedLine(direct[index]!))
      // What the invoice made from the quotation is saved with is the quotation's line as it is.
      expect(line).toMatchObject(quotedLine(line))
    })
    expect(repairInvoiceTotals(quoted, d("2500.50"), vat)).toEqual(repairInvoiceTotals(direct, d("2500.50"), vat))
  })

  it("takes every amount from the quotation, not from what the product costs or the VAT rate is now", () => {
    const line = {
      lineNo: 1,
      productId: "PROD000001",
      description: "Fan as quoted",
      quantity: d(2),
      unitPrice: d("1000.01"),
      discountType: "fixed" as const,
      discountValue: d(5),
      taxRate: d(15),
      subtotal: d("2000.02"),
      discountAmount: d(10),
      taxAmount: d("298.50"),
      lineTotal: d("2288.52"),
    }
    expect(quotedLine({ ...line, unitCost: d(1), id: 9 } as typeof line)).toEqual(line)
    const totals = {
      customerId: "CUST000001",
      serviceCharge: d(500),
      serviceTaxRate: d(15),
      subtotal: d("2500.02"),
      discountTotal: d(10),
      taxTotal: d("373.50"),
      grandTotal: d("2863.52"),
      vatMethod: "flat" as const,
      calculationVersion: 1,
    }
    expect(quotedTotals({ ...totals, status: "paymentConfirmed" } as typeof totals)).toEqual(totals)
  })
})

describe("invoiceStart", () => {
  const confirmedAt = new Date("2026-12-29T05:00:00Z")
  const paid = { status: "paymentConfirmed", grandTotal: d(1180), confirmedById: "USER00001", confirmedAt } as const

  it("starts the invoice confirmed by the same person at the same time", () => {
    expect(invoiceStart(paid)).toEqual({ status: "paymentConfirmed", confirmedBy: "USER00001", confirmedAt })
    expect(invoiceStart({ ...paid, status: "creditConfirmed" })).toMatchObject({ status: "creditConfirmed" })
  })

  it("needs a confirmation, except when it is 0.00", () => {
    const active = { status: "active", grandTotal: d(0), confirmedById: null, confirmedAt: null } as const
    expect(invoiceStart({ ...active, grandTotal: d(1) })).toBeNull()
    expect(invoiceStart(active)).toEqual({ status: "draft", confirmedBy: null, confirmedAt: null })
    expect(invoiceStart({ ...active, status: "expired" })).toMatchObject({ status: "draft" })
  })

  it("refuses an imported confirmation without its person or time", () => {
    expect(invoiceStart({ ...paid, confirmedById: null })).toHaveProperty("problem")
    expect(invoiceStart({ ...paid, confirmedAt: null })).toHaveProperty("problem")
  })
})

describe("quotedMethodProblem", () => {
  it("wants a payment method that fits the confirmation", () => {
    expect(quotedMethodProblem("paymentConfirmed", "cash")).toBeNull()
    expect(quotedMethodProblem("creditConfirmed", "credit")).toBeNull()
    expect(quotedMethodProblem("paymentConfirmed", "credit")).toMatch(/can't be Credit/)
    expect(quotedMethodProblem("creditConfirmed", "cheque")).toMatch(/is Credit/)
    expect(quotedMethodProblem("paymentConfirmed", null)).toMatch(/Choose/)
    expect(quotedMethodProblem("draft", null)).toBeNull()
  })
})

describe("keptCharge", () => {
  it("is the quotation's, else the repair's; free to type while the repair has none", () => {
    expect(keptCharge(d(100), undefined)).toEqual(d(100))
    expect(keptCharge(d(100), d(80))).toEqual(d(100))
    expect(keptCharge(d(100), undefined, d(80))).toEqual(d(80))
    expect(keptCharge(d(100), d(100), d(80))).toEqual(d(100)) // back to the repair's own
    expect(keptCharge(null, d(80))).toEqual(d(80))
    expect(keptCharge(null, d(90), d(80))).toEqual(d(90))
    expect(keptCharge(null, undefined)).toBeNull()
  })
})

describe("changesAgreed", () => {
  const agreed = { customerId: "CUST000001", serviceCharge: d("2500.50"), lines: [{ productId: "PROD000001", unitPrice: d("1234.57") }] }

  it("is false for nothing sent or the values the invoice has", () => {
    expect(changesAgreed({}, agreed)).toBe(false)
    expect(
      changesAgreed({ customerId: "CUST000001", serviceCharge: d("2500.5"), prices: [{ productId: "PROD000001", unitPrice: d("1234.57") }] }, agreed),
    ).toBe(false)
  })

  it.each([
    ["the customer", { customerId: "CUST000002" }],
    ["the charge", { serviceCharge: d(2500) }],
    ["a price", { prices: [{ productId: "PROD000001", unitPrice: d(1) }] }],
    ["a product that isn't on it", { prices: [{ productId: "PROD000009", unitPrice: d(1) }] }],
  ])("is true for %s", (_, sent) => {
    expect(changesAgreed(sent, agreed)).toBe(true)
  })
})

describe("the statuses", () => {
  it("edits and confirms only one not confirmed, and cancels any that isn't cancelled", () => {
    expect(ALLOWED_FROM.edit).toEqual(["active", "expired"])
    expect(ALLOWED_FROM.confirm).toEqual(["active", "expired"])
    expect(ALLOWED_FROM.undoConfirmation).toEqual(["paymentConfirmed", "creditConfirmed"])
    expect([...ALLOWED_FROM.cancel].sort()).toEqual(["active", "creditConfirmed", "expired", "invoiceCreated", "paymentConfirmed"])
  })
})

describe("the bodies", () => {
  it("creates with only the repair, and an edit never resets what isn't sent", () => {
    expect(createRepairQuotationBody.parse({ repairId: 1 })).toEqual({
      repairId: 1,
      validUntil: null,
      paymentTerms: "cashOnDelivery",
      notes: null,
      terms: null,
      prices: [],
    })
    expect(updateRepairQuotationBody.parse({ notes: "Call first" })).toEqual({ notes: "Call first" })
  })

  it("rejects a price with more than 2 decimals or below 0", () => {
    for (const unitPrice of [1.005, -1]) {
      expect(createRepairQuotationBody.safeParse({ repairId: 1, prices: [{ productId: "PROD000001", unitPrice }] }).success).toBe(false)
    }
  })
})
