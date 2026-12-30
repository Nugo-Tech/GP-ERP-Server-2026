import { describe, expect, it } from "vitest"
import { Prisma } from "#generated/prisma/client.js"
import { changesByProduct, reservationDifference } from "../stock-transfers.rules.js"

const line = (productId: string, quantity: number, invoiceId: number | null = null) => ({ productId, quantity: new Prisma.Decimal(quantity), invoiceId })

describe("reservationDifference", () => {
  it("gives back what a smaller or removed line frees, and reserves what a bigger or new one needs", () => {
    const held = [line("PROD000001", 5), line("PROD000002", 2), line("PROD000003", 1)]
    const wanted = [line("PROD000001", 3), line("PROD000002", 2.5), line("PROD000004", 4)]
    expect(reservationDifference(held, wanted)).toEqual({
      less: [line("PROD000001", 2), line("PROD000003", 1)],
      more: [line("PROD000002", 0.5), line("PROD000004", 4)],
    })
  })

  it("moves nothing when the lines are the same", () => {
    expect(reservationDifference([line("PROD000001", 5)], [line("PROD000001", 5)])).toEqual({ less: [], more: [] })
  })

  it("keeps available stock and an invoice's committed stock of one product apart", () => {
    expect(reservationDifference([line("PROD000001", 5)], [line("PROD000001", 5, 7)])).toEqual({
      less: [line("PROD000001", 5)],
      more: [line("PROD000001", 5, 7)],
    })
  })
})

describe("changesByProduct", () => {
  it("adds up a product's lines exactly", () => {
    expect(changesByProduct([line("PROD000001", 0.1), line("PROD000002", 1), line("PROD000001", 0.2, 7)])).toEqual([
      { productId: "PROD000001", quantity: new Prisma.Decimal("0.3") },
      { productId: "PROD000002", quantity: new Prisma.Decimal(1) },
    ])
  })
})
