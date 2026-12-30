import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { App } from "#app.js"
import { db } from "#core/db.js"
import { checkCreditNoteAmounts } from "#modules/reports/revenue/revenue.service.js"
import { checkStock } from "#modules/warehouse/stock/stock.service.js"
import {
  cleanupTestUsers,
  keepApprovalRule,
  keepUserDropdown,
  mainBranchId,
  mainWarehouseId,
  pickDropdownUsers,
  putStockInMain,
  replacementWarehouseId,
  signIn,
  startApp,
  type TestUser,
} from "#test/helpers.js"

// Uses ERP-DB like every integration test, and uses up this month's invoice, delivery note and credit note numbers. It
// changes the item preparer, verifier and issuer dropdowns and the CREDIT_NOTES approval rule; afterAll puts them back.

let app: App
let user: TestUser
let viewer: TestUser
let customerId: string
let productId: string // quantity-tracked
let serialProductId: string
let cableId: string // sold in fractions
let branchId: number
let mainId: number
let otherId: number // the warehouse goods come back into
const restore: (() => Promise<void>)[] = []
const stamp = Date.now()
const mine = { sku: { startsWith: `TEST-${stamp}` } }

beforeAll(async () => {
  app = await startApp()
  user = await signIn(app, [
    "INVOICES.VIEW",
    "INVOICES.CREATE",
    "INVOICES.ADD_SERIALS",
    "INVOICES.SET_PREPARER",
    "INVOICES.FINALIZE",
    "DELIVERY_NOTES.SET_VERIFIER",
    "DELIVERY_NOTES.SET_ISSUER",
    "CREDIT_NOTES.VIEW",
    "CREDIT_NOTES.CREATE",
    "CREDIT_NOTES.EDIT",
    "CREDIT_NOTES.APPROVE",
    "CREDIT_NOTES.REJECT",
    "CREDIT_NOTES.CANCEL",
  ])
  viewer = await signIn(app, ["CREDIT_NOTES.VIEW"])
  branchId = await mainBranchId()
  mainId = await mainWarehouseId()
  otherId = await replacementWarehouseId()
  for (const code of ["ITEM_PREPARER", "ITEM_VERIFIER", "ITEM_ISSUER"]) {
    restore.push(await keepUserDropdown(code))
    await pickDropdownUsers(code, [user.id, viewer.id])
  }
  restore.push(await keepApprovalRule("CREDIT_NOTES", true))
  const categoryId = (await db.category.create({ data: { name: `TEST-${stamp}` } })).id
  const product = (sku: string, trackingType: "quantity" | "serial") =>
    db.product.create({ data: { sku, title: `Test ${sku}`, categoryId, warrantyMonths: 12, trackingType, price: 1000, cost: 700 }, select: { id: true } })
  productId = (await product(`TEST-${stamp}`, "quantity")).id
  serialProductId = (await product(`TEST-${stamp}-SN`, "serial")).id
  cableId = (await product(`TEST-${stamp}-CABLE`, "quantity")).id
  await db.product.update({ where: { id: cableId }, data: { soldInFractions: true } })
  await putStockInMain(cableId, 10)
  await putStockInMain(productId, 100)
  await putStockInMain(serialProductId, 3)
  await db.serialItem.createMany({ data: [1, 2, 3].map((n) => ({ productId: serialProductId, serialNumber: serial(n), warehouseId: mainId })) })
  customerId = (await db.customer.create({ data: { code: `TEST-${stamp}`, type: "B2B", name: `Test Customer ${stamp}`, country: "LKA" } })).id
})

afterAll(async () => {
  const orders = await db.salesOrder.findMany({ where: { quotation: { customerId } }, select: { id: true } })
  const notes = await db.creditNote.findMany({ where: { customerId }, select: { id: true } })
  const noteIds = notes.map((note) => note.id)
  await db.approval.deleteMany({ where: { screen: "CREDIT_NOTES", documentId: { in: noteIds } } })
  await db.stockMovement.deleteMany({ where: { product: mine } })
  await db.creditNoteSerialItem.deleteMany({ where: { creditNoteItem: { creditNoteId: { in: noteIds } } } })
  await db.creditNoteItem.deleteMany({ where: { creditNoteId: { in: noteIds } } })
  await db.creditNote.deleteMany({ where: { id: { in: noteIds } } })
  await db.invoiceSerialItem.deleteMany({ where: { invoice: { customerId } } })
  await db.serialItemMovement.deleteMany({ where: { serialItem: { product: mine } } })
  await db.serialItem.deleteMany({ where: { product: mine } })
  await db.deliveryNote.deleteMany({ where: { invoice: { customerId } } })
  await db.stockLevel.deleteMany({ where: { product: mine } })
  await db.invoiceItem.deleteMany({ where: { invoice: { customerId } } })
  await db.invoice.deleteMany({ where: { customerId } })
  await db.quotation.deleteMany({ where: { customerId } })
  await db.salesOrder.deleteMany({ where: { id: { in: orders.map((order) => order.id) } } })
  await db.customer.deleteMany({ where: { code: `TEST-${stamp}` } })
  await db.product.deleteMany({ where: mine })
  await db.category.deleteMany({ where: { name: `TEST-${stamp}` } })
  for (const putBack of restore) await putBack()
  await cleanupTestUsers()
  await app.close()
})

const serial = (n: number) => `TEST-CN-${stamp}-${n}`
const call = (method: "GET" | "POST" | "PATCH", url: string, payload?: object, who = user) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { cookie: who.cookie }, ...(payload && { payload }) })
const ok = async (method: "GET" | "POST" | "PATCH", url: string, payload?: object) => {
  const res = await call(method, url, payload)
  if (res.statusCode >= 300) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`)
  return res.json()
}
const stockOf = async (id: string) => {
  const product = await db.product.findUniqueOrThrow({ where: { id }, select: { stockAvailable: true, stockCommitted: true } })
  const levels = await db.stockLevel.findMany({ where: { productId: id }, select: { warehouseId: true, onHand: true } })
  const onHand = (warehouseId: number) => Number(levels.find((level) => level.warehouseId === warehouseId)?.onHand ?? 0)
  return { available: product.stockAvailable.toNumber(), committed: product.stockCommitted.toNumber(), main: onHand(mainId), other: onHand(otherId) }
}

let made = 0
/** A finalized invoice of these lines, its goods issued from Main unless `issued` is false. */
async function sell(items: { productId: string; quantity: number; unitPrice: number }[], { serials = [] as string[], issued = true } = {}) {
  const number = `${stamp}-${++made}`
  const quotation = await db.quotation.create({
    data: {
      quotationNumber: `TEST-QT-${number}`,
      salesOrderId: (await db.salesOrder.create({ data: { orderNumber: `TEST-SO-${number}`, branchId } })).id,
      customerId,
      salesManagerId: user.id,
      quotationDate: new Date(),
      status: "paymentConfirmed",
      grandTotal: 1000,
      branchId,
    },
  })
  const { id } = await ok("POST", "/invoices", { quotationId: quotation.id, paymentMethod: "cash", dueDate: "2026-12-31", items })
  for (const code of serials) await ok("POST", `/invoices/${id}/serials/scan`, { code, warehouseId: mainId })
  await ok("POST", `/invoices/${id}/item-preparer`, { userId: viewer.id })
  const invoice = await ok("POST", `/invoices/${id}/finalize`)
  if (issued) {
    await ok("POST", `/delivery-notes/${invoice.deliveryNote.id}/verifier`, { userId: user.id, warehouseId: mainId })
    await ok("POST", `/delivery-notes/${invoice.deliveryNote.id}/issuer`, { userId: viewer.id })
  }
  return invoice as { id: number; grandTotal: number; items: { id: number }[] }
}
const goods = (invoiceItemId: number, quantity: number, serialItemIds: number[] = []) => ({
  type: "goodsReturn",
  warehouseId: otherId,
  reason: "Test: faulty",
  items: [{ invoiceItemId, quantity, serialItemIds }],
})
const amount = (invoiceItemId: number, value: number) => ({ type: "amountOnly", reason: "Test: price", items: [{ invoiceItemId, amount: value }] })

describe("credit notes", () => {
  it("part of a unit is sold, issued and returned exactly, and only of a product sold in fractions", async () => {
    await expect(sell([{ productId, quantity: 1.5, unitPrice: 100 }])).rejects.toThrow("sold in whole units")

    const before = await stockOf(cableId)
    const invoice = await sell([{ productId: cableId, quantity: 1.5, unitPrice: 99.99 }])
    expect(invoice.items[0]).toMatchObject({ quantity: 1.5, unitPrice: 99.99, subtotal: 149.99 }) // 149.985
    expect(await stockOf(cableId)).toEqual({ ...before, available: before.available - 1.5, main: before.main - 1.5 })

    const line = invoice.items[0]!.id
    expect((await call("POST", "/credit-notes", { invoiceId: invoice.id, ...goods(line, 1.51) })).statusCode).toBe(409)
    let returned = 0
    for (const quantity of [0.25, 1.25]) {
      const note = await ok("POST", "/credit-notes", { invoiceId: invoice.id, ...goods(line, quantity) })
      returned += Math.round((await ok("POST", `/credit-notes/${note.id}/approve`)).grandTotal * 100)
    }
    expect(returned).toBe(Math.round(invoice.grandTotal * 100))
    expect(await stockOf(cableId)).toEqual({ ...before, main: before.main - 1.5, other: before.other + 1.5 })
    expect(await checkStock([cableId])).toEqual([])
  })

  it("returned goods come back only when approved, and all notes together are the invoice to the cent", async () => {
    const invoice = await sell([{ productId, quantity: 3, unitPrice: 33.33 }])
    const line = invoice.items[0]!.id
    const before = await stockOf(productId)

    const first = await ok("POST", "/credit-notes", { invoiceId: invoice.id, ...goods(line, 1) })
    expect(first).toMatchObject({ status: "pending", creditNoteNumber: expect.stringMatching(/^CN\d{2}[A-Z]{3}01\d{6}$/), warehouseId: otherId })
    expect(await stockOf(productId)).toEqual(before)

    expect(await ok("POST", `/credit-notes/${first.id}/approve`)).toMatchObject({ status: "approved", approvedBy: user.id })
    expect(await stockOf(productId)).toEqual({ ...before, available: before.available + 1, other: before.other + 1 })
    expect(await db.stockMovement.findFirst({ where: { creditNoteId: first.id } })).toMatchObject({ kind: "returned", quantity: 1, reference: first.creditNoteNumber })

    const rest = await ok("POST", "/credit-notes", { invoiceId: invoice.id, ...goods(line, 2) })
    await ok("POST", `/credit-notes/${rest.id}/approve`)
    expect(Math.round((first.grandTotal + rest.grandTotal) * 100)).toBe(Math.round(invoice.grandTotal * 100))
    const after = await ok("GET", `/invoices/${invoice.id}`)
    expect(after).toMatchObject({ leftToCredit: 0, grandTotal: invoice.grandTotal, status: "finalized" })
    expect(after.creditNotes).toHaveLength(2)
    expect((await call("POST", "/credit-notes", { invoiceId: invoice.id, ...goods(line, 1) })).json().error.code).toBe("CREDIT_LIMIT")
    expect(await checkStock([productId])).toEqual([])
    expect(await checkCreditNoteAmounts([first.id, rest.id])).toEqual([])
  })

  it("two at once can't credit the same goods twice", async () => {
    const invoice = await sell([{ productId, quantity: 2, unitPrice: 100 }])
    const body = { invoiceId: invoice.id, ...goods(invoice.items[0]!.id, 2) }
    const codes = (await Promise.all([call("POST", "/credit-notes", body), call("POST", "/credit-notes", body)])).map((res) => res.statusCode)
    expect(codes.sort()).toEqual([201, 409])
  })

  it("a rejected one frees what it held, and can be corrected and submitted again", async () => {
    const invoice = await sell([{ productId, quantity: 1, unitPrice: 100 }])
    const line = invoice.items[0]!.id
    const { id } = await ok("POST", "/credit-notes", { invoiceId: invoice.id, ...goods(line, 1) })
    expect((await call("POST", `/credit-notes/${id}/reject`, {})).statusCode).toBe(400)
    await ok("POST", `/credit-notes/${id}/reject`, { reason: "Test: not faulty" })
    expect((await ok("GET", `/invoices/${invoice.id}`)).leftToCredit).toBe(invoice.grandTotal)

    const edited = await ok("PATCH", `/credit-notes/${id}`, amount(line, 10))
    expect(edited).toMatchObject({ status: "pending", type: "amountOnly", warehouseId: null, grandTotal: 10, items: [{ quantity: 0, lineTotal: 10 }] })
    const before = await stockOf(productId)
    await ok("POST", `/credit-notes/${id}/approve`)
    expect(await stockOf(productId)).toEqual(before) // an amount only moves nothing
    expect((await call("PATCH", `/credit-notes/${id}`, amount(line, 5))).json().error.code).toBe("CREDIT_NOTE_NOT_EDITABLE")
    expect((await call("POST", `/credit-notes/${id}/cancel`, { reason: "Test" })).json().error.code).toBe("CREDIT_NOTE_NOT_CANCELLABLE")
  })

  it("a pending one is cancelled with a reason, and nothing moves", async () => {
    const invoice = await sell([{ productId, quantity: 1, unitPrice: 100 }])
    const before = await stockOf(productId)
    const { id } = await ok("POST", "/credit-notes", { invoiceId: invoice.id, ...goods(invoice.items[0]!.id, 1) })
    expect(await ok("POST", `/credit-notes/${id}/cancel`, { reason: "Test: mistake" })).toMatchObject({ status: "cancelled", cancelReason: "Test: mistake" })
    expect(await stockOf(productId)).toEqual(before)
    expect((await call("POST", `/credit-notes/${id}/approve`)).json().error.code).toBe("CREDIT_NOTE_NOT_PENDING")
  })

  it("refuses goods that haven't left, another total than the form showed, and a user without the permission", async () => {
    const waiting = await sell([{ productId, quantity: 1, unitPrice: 100 }], { issued: false })
    const body = { invoiceId: waiting.id, ...goods(waiting.items[0]!.id, 1) }
    expect((await call("POST", "/credit-notes", body)).json().error).toMatchObject({ code: "CREDIT_NOTE_INVOICE", message: expect.stringContaining("haven't left") })
    expect((await call("POST", "/credit-notes", body, viewer)).statusCode).toBe(403)
    const invoice = await sell([{ productId, quantity: 1, unitPrice: 100 }])
    const wrong = { invoiceId: invoice.id, ...goods(invoice.items[0]!.id, 1), expectedGrandTotal: invoice.grandTotal + 0.01 }
    expect((await call("POST", "/credit-notes", wrong)).json().error.code).toBe("TOTALS_CHANGED")
  })

  it("a returned unit is in stock again, off the invoice but still shown on it, and can be sold again", async () => {
    const invoice = await sell([{ productId: serialProductId, quantity: 2, unitPrice: 500 }], { serials: [serial(1), serial(2)] })
    const line = invoice.items[0]!.id
    const unit = await db.serialItem.findFirstOrThrow({ where: { serialNumber: serial(1) } })
    const inStock = await db.serialItem.findFirstOrThrow({ where: { serialNumber: serial(3) } })
    const create = (serialItemIds: number[], quantity = 1) => call("POST", "/credit-notes", { invoiceId: invoice.id, ...goods(line, quantity, serialItemIds) })

    expect((await create([])).json().error).toMatchObject({ code: "RETURNED_UNITS", message: expect.stringContaining("1 more") })
    expect((await create([inStock.id])).json().error.code).toBe("RETURNED_UNITS")
    const note = (await create([unit.id])).json()
    expect(note.items[0].serialItems).toMatchObject([{ serialItem: { serialNumber: serial(1) } }])
    expect((await create([unit.id])).json().error.code).toBe("RETURNED_UNITS") // already on a pending one

    await ok("POST", `/credit-notes/${note.id}/approve`)
    expect(await db.serialItem.findUniqueOrThrow({ where: { id: unit.id } })).toMatchObject({ status: "inStock", warehouseId: otherId, invoiceId: null })
    expect(await db.serialItemMovement.findFirst({ where: { serialItemId: unit.id }, orderBy: { id: "desc" } })).toMatchObject({
      fromStatus: "sold",
      toStatus: "inStock",
      invoiceId: invoice.id,
    })
    const { serialPicks } = await ok("GET", `/invoices/${invoice.id}`)
    expect(serialPicks.map((pick: { isReturned: boolean; serialItem: { serialNumber: string } }) => [pick.serialItem.serialNumber, pick.isReturned])).toEqual([
      [serial(1), true],
      [serial(2), false],
    ])
    expect(await checkStock([serialProductId])).toEqual([])
  })

  it("is approved at once when credit notes don't need approval, once per Idempotency-Key", async () => {
    await db.approvalRule.update({ where: { id: "CREDIT_NOTES" }, data: { isRequired: false } })
    const invoice = await sell([{ productId, quantity: 2, unitPrice: 100 }])
    const before = await stockOf(productId)
    const create = () =>
      app.inject({
        method: "POST",
        url: "/api/v1/credit-notes",
        headers: { cookie: user.cookie, "idempotency-key": "6f0f2a54-6f5c-4d0e-9a59-0f3d1c2b4a5e".replace("6f0f2a54", String(stamp % 100_000_000).padStart(8, "0")) },
        payload: { invoiceId: invoice.id, ...goods(invoice.items[0]!.id, 1) },
      })
    const [first, second] = [(await create()).json(), (await create()).json()]
    expect(first).toMatchObject({ status: "approved", approvals: [{ decision: "approved", isAutomatic: true }] })
    expect(second.id).toBe(first.id)
    expect((await stockOf(productId)).available).toBe(before.available + 1)
    await db.approvalRule.update({ where: { id: "CREDIT_NOTES" }, data: { isRequired: true } })
  })
})
