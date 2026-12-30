import { describe, expect, it } from "vitest"
import { createCreditNoteBody, updateCreditNoteBody } from "../credit-notes.schema.js"

const goods = { type: "goodsReturn", invoiceId: 1, warehouseId: 1, reason: "Faulty", items: [{ invoiceItemId: 5, quantity: 2 }] }
const amount = { type: "amountOnly", invoiceId: 1, reason: "Price", items: [{ invoiceItemId: null, amount: 100.5 }] }

describe("createCreditNoteBody", () => {
  it("takes returned goods with their units, or an amount", () => {
    expect(createCreditNoteBody.parse(goods)).toMatchObject({ items: [{ quantity: 2, serialItemIds: [] }] })
    const parsed = createCreditNoteBody.parse(amount)
    expect(parsed.type === "amountOnly" && parsed.items[0]?.amount.toFixed(2)).toBe("100.50")
  })

  it.each([
    ["no lines", { ...goods, items: [] }],
    ["a line twice", { ...goods, items: [goods.items[0], goods.items[0]] }],
    ["the service charge twice", { ...amount, items: [amount.items[0], amount.items[0]] }],
    ["a quantity of 0", { ...goods, items: [{ invoiceItemId: 5, quantity: 0 }] }],
    ["more than 2 decimals", { ...goods, items: [{ invoiceItemId: 5, quantity: 1.505 }] }],
    ["returned goods without a warehouse", { ...goods, warehouseId: undefined }],
    ["the service charge as goods", { ...goods, items: [{ invoiceItemId: null, quantity: 1 }] }],
    ["an amount of 0", { ...amount, items: [{ invoiceItemId: 5, amount: 0 }] }],
    ["a negative amount", { ...amount, items: [{ invoiceItemId: 5, amount: -1 }] }],
    ["part of a cent", { ...amount, items: [{ invoiceItemId: 5, amount: 1.005 }] }],
    ["no reason", { ...goods, reason: " " }],
    ["no type", { ...goods, type: undefined }],
  ])("rejects %s", (_, body) => {
    expect(createCreditNoteBody.safeParse(body).success).toBe(false)
  })
})

describe("updateCreditNoteBody", () => {
  it("never takes another invoice", () => {
    expect(updateCreditNoteBody.parse(goods)).not.toHaveProperty("invoiceId")
  })
})
