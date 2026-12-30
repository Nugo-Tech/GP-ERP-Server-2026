import { describe, expect, it, vi } from "vitest"
import { Prisma } from "#generated/prisma/client.js"
import { NotEnoughStockError } from "../stock.errors.js"
import { commitImported, lockProducts } from "../stock.service.js"

function fakeTx() {
  const queryRaw = vi.fn().mockResolvedValue([])
  return { tx: { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient, queryRaw }
}

describe("lockProducts", () => {
  it("locks each product once, in id order, FOR UPDATE", async () => {
    const { tx, queryRaw } = fakeTx()
    await lockProducts(tx, ["PROD000003", "PROD000001", "PROD000003", "PROD000002", "PROD000001"])

    expect(queryRaw).toHaveBeenCalledTimes(1)
    const sql = queryRaw.mock.calls[0]![0] as TemplateStringsArray
    const text = sql.join("?")
    expect(text).toContain(`FROM "Product"`)
    expect(text).toContain("ORDER BY id FOR UPDATE")
    expect((queryRaw.mock.calls[0]![1] as Prisma.Sql).values).toEqual(["PROD000001", "PROD000002", "PROD000003"])
  })

  it("runs no query when there is nothing to lock", async () => {
    const { tx, queryRaw } = fakeTx()
    await lockProducts(tx, [])
    expect(queryRaw).not.toHaveBeenCalled()
  })
})

describe("commitImported", () => {
  function importTx(stockAvailable: number, soldInFractions = false) {
    const d = (value: number) => new Prisma.Decimal(value)
    const product = { id: "PROD000001", sku: "SKU-1", soldInFractions, stockAvailable: d(stockAvailable), stockCommitted: d(0), stockInTransit: d(0) }
    const update = vi.fn()
    const createMany = vi.fn()
    const tx = { $queryRaw: vi.fn().mockResolvedValue([product]), product: { update }, stockMovement: { createMany } } as unknown as Prisma.TransactionClient
    return { tx, update, createMany }
  }

  it("holds available goods as committed, with a committed movement of no user on the document", async () => {
    const { tx, update, createMany } = importTx(10)
    await commitImported(tx, [{ productId: "PROD000001", quantity: 4 }], { invoiceId: 7, reference: "GP-7" })

    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "PROD000001" },
      data: { stockAvailable: { increment: -4 }, stockCommitted: { increment: 4 }, stockInTransit: { increment: 0 } },
    })
    const movement = { kind: "committed", warehouseId: null, productId: "PROD000001", quantity: -4, balanceAfter: 6, invoiceId: 7, reference: "GP-7", createdBy: null }
    expect(createMany).toHaveBeenCalledExactlyOnceWith({ data: [movement] })
  })

  it("holds a fraction of a product sold in fractions, exactly", async () => {
    const { tx, createMany } = importTx(0.3, true)
    await commitImported(tx, [{ productId: "PROD000001", quantity: 0.1 }], {})
    expect(createMany).toHaveBeenCalledExactlyOnceWith({ data: [expect.objectContaining({ quantity: -0.1, balanceAfter: 0.2 })] })
  })

  it("refuses a fraction of any other product", async () => {
    const { tx, update } = importTx(10)
    await expect(commitImported(tx, [{ productId: "PROD000001", quantity: 1.5 }], {})).rejects.toThrow("SKU-1 is sold in whole units")
    expect(update).not.toHaveBeenCalled()
  })

  it("refuses more than is available, changing nothing", async () => {
    const { tx, update, createMany } = importTx(3)
    await expect(commitImported(tx, [{ productId: "PROD000001", quantity: 4 }], {})).rejects.toThrow(NotEnoughStockError)
    expect(update).not.toHaveBeenCalled()
    expect(createMany).not.toHaveBeenCalled()
  })
})
