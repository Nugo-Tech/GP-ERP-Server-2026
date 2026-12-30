import { describe, expect, it } from "vitest"
import { Prisma } from "#generated/prisma/client.js"
import { lineBalance, statusAfterEdit, stockToFollow } from "../goods-received-notes.rules.js"

describe("lineBalance", () => {
  const balance = (ordered: number, received: number) => lineBalance(new Prisma.Decimal(ordered), new Prisma.Decimal(received))

  it("shows short, excess or neither", () => {
    expect(balance(10, 7)).toEqual({ shortQuantity: 3, excessQuantity: 0 })
    expect(balance(10, 12)).toEqual({ shortQuantity: 0, excessQuantity: 2 })
    expect(balance(10, 10)).toEqual({ shortQuantity: 0, excessQuantity: 0 })
    expect(balance(1.5, 1.2)).toEqual({ shortQuantity: 0.3, excessQuantity: 0 })
  })
})

describe("statusAfterEdit", () => {
  it.each(["pending", "approved"] as const)("takes a %s GRN back to draft only when its goods changed", (status) => {
    expect(statusAfterEdit(status, true)).toBe("draft")
    expect(statusAfterEdit(status, false)).toBe(status)
  })

  it("makes a rejected GRN a draft with any edit", () => {
    expect(statusAfterEdit("rejected", false)).toBe("draft")
  })

  it("keeps a draft, and a GRN with goods in stock needs no second approval", () => {
    expect(statusAfterEdit("draft", true)).toBe("draft")
    expect(statusAfterEdit("partiallyCompleted", true)).toBe("partiallyCompleted")
  })
})

describe("stockToFollow", () => {
  const before = [
    { productId: "PROD000001", quantity: 5 },
    { productId: "PROD000002", quantity: 3 },
  ]

  it("moves only each product's difference in the same warehouse", () => {
    const after = [
      { productId: "PROD000001", quantity: 2 },
      { productId: "PROD000002", quantity: 4 },
      { productId: "PROD000003", quantity: 1 },
    ]
    expect(stockToFollow(before, after, false)).toEqual({
      takeBack: [{ productId: "PROD000001", quantity: 3 }],
      putIn: [
        { productId: "PROD000002", quantity: 1 },
        { productId: "PROD000003", quantity: 1 },
      ],
    })
  })

  it("takes a product left out back in full", () => {
    expect(stockToFollow(before, [{ productId: "PROD000001", quantity: 5 }], false)).toEqual({
      takeBack: [{ productId: "PROD000002", quantity: 3 }],
      putIn: [],
    })
  })

  it("moves everything when the warehouse changes", () => {
    const after = [{ productId: "PROD000001", quantity: 5 }]
    expect(stockToFollow(before, after, true)).toEqual({ takeBack: before, putIn: after })
  })
})
