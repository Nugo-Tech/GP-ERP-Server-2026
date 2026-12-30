import { describe, expect, it } from "vitest"
import { Prisma } from "#generated/prisma/client.js"
import {
  assertCreditable,
  assertReturnedUnits,
  creditLines,
  creditTargets,
  goodsReturnProblem,
  invoiceLeft,
  returnableWithoutSerial,
  type CreditedInvoice,
  type CreditedLine,
  type CreditNoteInput,
  type InvoiceAmounts,
  type InvoiceLine,
} from "../credit-notes.rules.js"

const d = (value: string | number) => new Prisma.Decimal(value)

const sale: CreditedInvoice = {
  number: "IN26DEC01000001",
  status: "finalized",
  isImported: false,
  repairId: null,
  warrantyClaimId: null,
  deliveryNoteStatus: "issued",
}

describe("which invoices can be credited", () => {
  it.each(["issued", "delivered"] as const)("a sale whose delivery note is %s, its goods too", (deliveryNoteStatus) => {
    expect(() => assertCreditable({ ...sale, deliveryNoteStatus })).not.toThrow()
    expect(goodsReturnProblem({ ...sale, deliveryNoteStatus })).toBeNull()
  })

  it.each(["draft", null] as const)("not one whose goods are still here (delivery note %s): the invoice is cancelled instead", (deliveryNoteStatus) => {
    expect(() => assertCreditable({ ...sale, deliveryNoteStatus })).toThrow("haven't left yet")
  })

  it.each(["draft", "prepared", "cancelled", "cancelledAfterFinalized"] as const)("not a %s one", (status) => {
    expect(() => assertCreditable({ ...sale, status })).toThrow("isn't finalized")
  })

  it("not a repair's or a warranty claim's: they have their own reverse", () => {
    expect(() => assertCreditable({ ...sale, repairId: 1 })).toThrow("repair")
    expect(() => assertCreditable({ ...sale, warrantyClaimId: 1 })).toThrow("warranty claim")
  })

  it("an imported one always, but its goods only once they left", () => {
    const imported = { ...sale, isImported: true }
    for (const deliveryNoteStatus of ["draft", "issued", "delivered", null] as const) {
      expect(() => assertCreditable({ ...imported, deliveryNoteStatus })).not.toThrow()
    }
    expect(goodsReturnProblem({ ...imported, deliveryNoteStatus: null })).toBeNull()
    expect(goodsReturnProblem({ ...imported, deliveryNoteStatus: "draft" })).toContain("haven't left")
  })
})

// ─── Amounts ───

function line(id: number, quantity: number, subtotal: string, discount: string, vat: string, productId = `PROD00000${id}`): InvoiceLine {
  return {
    id,
    productId,
    product: { sku: `SKU${id}` },
    description: `Product ${id}`,
    quantity: d(quantity),
    unitPrice: d("999.99"), // never used for an amount
    taxRate: d(18),
    subtotal: d(subtotal),
    discountAmount: d(discount),
    taxAmount: d(vat),
    lineTotal: d(subtotal).sub(discount).add(vat),
  }
}

const invoiceOf = (items: InvoiceLine[], charge?: { amount: string; vat: string }): InvoiceAmounts => ({
  items,
  taxTotal: items.reduce((sum, item) => sum.add(item.taxAmount), d(charge?.vat ?? 0)),
  grandTotal: items.reduce((sum, item) => sum.add(item.lineTotal), d(charge?.amount ?? 0).add(charge?.vat ?? 0)),
  serviceCharge: charge ? d(charge.amount) : null,
  serviceTaxRate: charge ? d(18) : null,
})

/** Saves a note's lines the way the service does, as the next note sees them. */
const credit = (invoice: InvoiceAmounts, credited: CreditedLine[], note: CreditNoteInput) => {
  const built = creditLines("IN1", creditTargets(invoice, credited), invoiceLeft(invoice.grandTotal, credited), note)
  return { ...built, credited: [...credited, ...built.lines.map((saved) => ({ ...saved, creditNote: { type: note.type } }))] }
}

const goods = (...items: [id: number, quantity: number][]): CreditNoteInput => ({
  type: "goodsReturn",
  items: items.map(([invoiceItemId, quantity]) => ({ invoiceItemId, quantity: d(quantity), serialItemIds: [] })),
})
const amounts = (...items: [id: number | null, amount: string][]): CreditNoteInput => ({
  type: "amountOnly",
  items: items.map(([invoiceItemId, amount]) => ({ invoiceItemId, amount: d(amount) })),
})

const total = (lines: { [field in "subtotal" | "discountAmount" | "taxAmount" | "lineTotal"]: Prisma.Decimal }[]) =>
  (["subtotal", "discountAmount", "taxAmount", "lineTotal"] as const).map((field) => Prisma.Decimal.sum(0, ...lines.map((one) => one[field])).toFixed(2))

describe("creditLines", () => {
  const invoice = invoiceOf([line(1, 3, "100.00", "10.00", "16.20"), line(2, 1, "50.00", "50.00", "0.00")])

  it("shares the line's stored amounts, whatever its unit price says, and totals them", () => {
    const { lines, totals } = credit(invoice, [], goods([1, 1], [2, 1]))
    expect(lines.map((one) => [one.quantity.toNumber(), one.subtotal.toFixed(2), one.discountAmount.toFixed(2), one.taxAmount.toFixed(2), one.lineTotal.toFixed(2)])).toEqual([
      [1, "33.33", "3.33", "5.40", "35.40"],
      [1, "50.00", "50.00", "0.00", "0.00"],
    ])
    expect(Object.values(totals).map((value) => value.toFixed(2))).toEqual(["83.33", "53.33", "5.40", "35.40"])
  })

  it("in any splits, all notes together are the invoice's subtotal, discount, VAT and total to the cent", () => {
    let seed = 42
    const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max
    for (let round = 0; round < 500; round++) {
      const items = Array.from({ length: 1 + next(4) }, (_, index) => {
        const subtotal = next(5_000_000)
        const discount = Math.floor((subtotal * next(101)) / 100)
        return line(index + 1, (1 + next(9)) / 4, (subtotal / 100).toFixed(2), (discount / 100).toFixed(2), (Math.round((subtotal - discount) * 0.18) / 100).toFixed(2))
      })
      const mixed = invoiceOf(items, round % 3 === 0 ? { amount: "2500.00", vat: "450.00" } : undefined)
      let credited: CreditedLine[] = []
      for (;;) {
        const targets = creditTargets(mixed, credited)
        const target = targets.filter(({ left }) => left.quantity > 0n || left.total > 0n)
        if (target.length === 0) break
        const { left, invoiceItemId } = target[next(target.length)]!
        const byAmount = left.total > 0n && (left.quantity === 0n || next(3) === 0)
        const cents = byAmount ? (left.quantity === 0n ? left.total : 1n + BigInt(next(Number(left.total)))) : 0n
        const note = byAmount ? amounts([invoiceItemId, (Number(cents) / 100).toFixed(2)]) : goods([invoiceItemId!, (1 + next(Number(left.quantity) / 25)) / 4])
        credited = credit(mixed, credited, note).credited
      }
      const charge = round % 3 === 0 ? [{ subtotal: d(2500), discountAmount: d(0), taxAmount: d(450), lineTotal: d(2950) }] : []
      expect(total(credited)).toEqual(total([...items, ...charge]))
      expect(invoiceLeft(mixed.grandTotal, credited)).toBe(0n)
    }
  })

  it("refuses more goods or money than is left, naming the line", () => {
    const { credited } = credit(invoice, [], goods([1, 2]))
    expect(() => credit(invoice, credited, goods([1, 2]))).toThrow("SKU1: only 1 of 3 can still be returned")
    expect(() => credit(invoice, credited, amounts([1, "35.41"]))).toThrow("SKU1: only 35.40 can still be credited")
    const all = credit(invoice, credited, goods([1, 1])).credited
    expect(() => credit(invoice, all, goods([1, 1]))).toThrow("SKU1: all of it is already returned")
    expect(() => credit(invoice, all, amounts([1, "0.01"]))).toThrow("SKU1: nothing is left to credit")
  })

  it("a price correction leaves the goods returnable, for what is still charged", () => {
    const { credited, lines } = credit(invoice, [], amounts([1, "53.10"]))
    expect(lines[0]).toMatchObject({ quantity: 0, invoiceItemId: 1 })
    expect(credit(invoice, credited, goods([1, 3])).totals.grandTotal.toFixed(2)).toBe("53.10")
  })

  it("a free line can be returned for nothing, but has no amount to credit", () => {
    expect(credit(invoice, [], goods([2, 1])).totals.grandTotal.toFixed(2)).toBe("0.00")
    expect(() => credit(invoice, [], amounts([2, "1.00"]))).toThrow("SKU2: nothing is left to credit")
  })

  it("credits a service charge, which is no line, as an amount only", () => {
    const service = invoiceOf([], { amount: "5000.00", vat: "900.00" })
    const { lines } = credit(service, [], amounts([null, "2950.00"]))
    expect(lines[0]).toMatchObject({ invoiceItemId: null, isServiceCharge: true, productId: null, description: "Service charge", quantity: 0 })
    expect([lines[0]!.subtotal.toFixed(2), lines[0]!.taxAmount.toFixed(2)]).toEqual(["2500.00", "450.00"])
    expect(() => credit(invoice, [], amounts([null, "1.00"]))).toThrow("isn't on IN1")
    expect(() => credit(invoice, [], goods([99, 1]))).toThrow("isn't on IN1")
  })

  it("an imported amount-only note's quantity isn't goods returned", () => {
    const old: CreditedLine = { invoiceItemId: 1, isServiceCharge: false, quantity: d(1), subtotal: d(20), discountAmount: d(10), taxAmount: d("1.80"), lineTotal: d("11.80"), creditNote: { type: "amountOnly" } }
    expect(creditTargets(invoice, [old])[0]!.left).toMatchObject({ quantity: 300n, total: 9440n })
  })

  it("what an imported note credited for a product that isn't on the invoice counts against the invoice", () => {
    const old: CreditedLine = { invoiceItemId: null, isServiceCharge: false, quantity: d(1), subtotal: d(80), discountAmount: d(0), taxAmount: d(0), lineTotal: d(80), creditNote: { type: "goodsReturn" } }
    // The invoice is 106.20 in all.
    expect(() => credit(invoice, [old], goods([1, 1]))).toThrow("IN1 has only 26.20 left to credit")
    expect(credit(invoice, [old], amounts([1, "26.20"])).totals.grandTotal.toFixed(2)).toBe("26.20")
  })

  it("nothing is left where an imported note credited more than was charged", () => {
    const old: CreditedLine = { invoiceItemId: 1, isServiceCharge: false, quantity: d(5), subtotal: d(500), discountAmount: d(0), taxAmount: d(90), lineTotal: d(590), creditNote: { type: "goodsReturn" } }
    expect(creditTargets(invoice, [old])[0]!.left).toMatchObject({ quantity: 0n, total: 0n })
    expect(invoiceLeft(invoice.grandTotal, [old])).toBe(0n)
  })
})

// ─── Units ───

describe("returned units", () => {
  // Three of the product were sold on two lines, two of them with a serial number.
  const targets = creditTargets(invoiceOf([line(1, 2, "200.00", "0.00", "36.00", "PROD000001"), line(2, 1, "100.00", "0.00", "18.00", "PROD000001")]), [])
  const unit = (id: number, problem: string | null = null) => ({ id, productId: "PROD000001", serialNumber: `SN${id}`, problem })
  const units = [unit(1), unit(2)]
  const check = (quantity: number, serialItemIds: number[], all = units, invoiceItemId = 1) =>
    assertReturnedUnits("IN1", targets, all, [{ invoiceItemId, quantity: d(quantity), serialItemIds }])

  it("only the units sold without a serial number come back without one", () => {
    expect(returnableWithoutSerial("PROD000001", targets, units)).toEqual(d(1))
    expect(returnableWithoutSerial("PROD000001", targets, [])).toEqual(d(3))
    expect(() => check(1, [])).not.toThrow()
    expect(() => check(2, [])).toThrow("SKU1: pick the serial numbers of the returned units (1 more)")
    expect(() => check(2, [2])).not.toThrow()
  })

  it("counts a product over all its lines", () => {
    const both = (first: number[], second: number[]) =>
      assertReturnedUnits("IN1", targets, units, [
        { invoiceItemId: 1, quantity: d(2), serialItemIds: first },
        { invoiceItemId: 2, quantity: d(1), serialItemIds: second },
      ])
    expect(() => both([1], [2])).not.toThrow()
    expect(() => both([1], [])).toThrow("1 more")
    expect(() => both([1], [1])).toThrow("SN1 is picked twice")
  })

  it("refuses more serials than units, and a unit that isn't the customer's from this invoice", () => {
    expect(() => check(1, [1, 2])).toThrow("more serial numbers picked than units returned")
    expect(() => check(1, [3])).toThrow("wasn't sold on IN1, or was returned already")
    expect(() => check(1, [9], [{ ...unit(9), productId: "PROD000009" }])).toThrow("wasn't sold on IN1")
  })

  it("refuses a unit that is replaced, or in a repair or claim, but still counts it", () => {
    const replaced = [unit(1), unit(2, "was replaced under warranty")]
    expect(() => check(1, [2], replaced)).toThrow("SN2 was replaced under warranty")
    expect(() => check(2, [], replaced)).toThrow("1 more")
  })
})
