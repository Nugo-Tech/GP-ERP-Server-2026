import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { App } from "#app.js"
import { db } from "#core/db.js"
import { cleanupTestUsers, keepUserDropdown, mainBranchId, mainWarehouseId, pickDropdownUsers, putStockInMain, signIn, startApp, type TestUser } from "#test/helpers.js"

// Uses ERP-DB like every integration test, and uses up this month's repair received note, repair, quotation and invoice
// numbers. It changes the TECHNICIAN dropdown; afterAll puts it back. One repair job of a non-GP item
// (docs/plans/after-sales-quotations.md): quoted while in progress, its parts changed, confirmed, invoiced from the
// quotation to the cent, and what an open quotation holds back.

let app: App
let user: TestUser // every repair job, repair quotation and repair invoice permission, and a technician
let clerk: TestUser // makes and edits repair quotations, without the guards CHANGE_PRICES and NO_CHARGE
let viewer: TestUser // can only view repair quotations
let mainId: number
let customerId: string
let partId: string // counted, 5 in Main, price 1234.57, 6 months' warranty
let noteId: number
let repairId: number
let quotationId: number
let invoiceId: number
let restoreTechnicians: () => Promise<void>
const stamp = Date.now()

beforeAll(async () => {
  app = await startApp()
  user = await signIn(app, [
    "REPAIR_RECEIVED_NOTES.VIEW",
    "REPAIR_RECEIVED_NOTES.CREATE",
    "REPAIR_RECEIVED_NOTES.CONFIRM",
    "REPAIR_RECEIVED_NOTES.CANCEL",
    "REPAIR_RECEIVED_NOTES.CANCEL_COMPLETED",
    "REPAIRS.VIEW",
    "REPAIRS.CREATE",
    "REPAIRS.EDIT",
    "REPAIRS.COMPLETE",
    "REPAIRS.NO_CHARGE",
    "REPAIR_QUOTATIONS.VIEW",
    "REPAIR_QUOTATIONS.CREATE",
    "REPAIR_QUOTATIONS.EDIT",
    "REPAIR_QUOTATIONS.CHANGE_PRICES",
    "REPAIR_QUOTATIONS.CONFIRM_PAYMENT",
    "REPAIR_QUOTATIONS.CONFIRM_CREDIT",
    "REPAIR_QUOTATIONS.UNDO_CONFIRMATION",
    "REPAIR_QUOTATIONS.CANCEL",
    "REPAIR_INVOICES.VIEW",
    "REPAIR_INVOICES.CREATE",
    "REPAIR_INVOICES.EDIT",
    "REPAIR_INVOICES.CHANGE_PRICES",
    "REPAIR_INVOICES.UNDO_CONFIRMATION",
    "REPAIR_INVOICES.CANCEL",
    "QUOTATIONS.VIEW",
    "QUOTATIONS.EDIT",
  ])
  clerk = await signIn(app, ["REPAIR_QUOTATIONS.VIEW", "REPAIR_QUOTATIONS.CREATE", "REPAIR_QUOTATIONS.EDIT"])
  viewer = await signIn(app, ["REPAIR_QUOTATIONS.VIEW"])
  restoreTechnicians = await keepUserDropdown("TECHNICIAN")
  await pickDropdownUsers("TECHNICIAN", [user.id])
  mainId = await mainWarehouseId()

  customerId = (await db.customer.create({ data: { code: `TEST-${stamp}`, type: "B2C", name: `Test Customer ${stamp}`, country: "LKA" } })).id
  const categoryId = (await db.category.create({ data: { name: `TEST-${stamp}` } })).id
  partId = (
    await db.product.create({ data: { sku: `TEST-${stamp}-P`, title: `Spare part ${stamp}`, categoryId, warrantyMonths: 6, trackingType: "quantity", price: "1234.57" } })
  ).id
  await putStockInMain(partId, 5)

  const note = await call("POST", "/repair-received-notes", {
    isNonGp: true,
    customerName: `Nimal ${stamp}`,
    customerPhone: "0771234567",
    receivedById: user.id,
    items: [{ model: `Inverter ${stamp}` }],
  })
  noteId = note.json().id
  await call("POST", `/repair-received-notes/${noteId}/confirm`)
  const repair = await call("POST", "/repairs", {
    repairReceivedNoteId: noteId,
    technicianId: user.id,
    parts: [{ productId: partId, warehouseId: mainId, quantity: 1 }],
  })
  repairId = repair.json().id
})

afterAll(async () => {
  await db.invoiceItem.deleteMany({ where: { invoice: { repairId } } })
  await db.invoice.deleteMany({ where: { repairId } })
  await db.quotationItem.deleteMany({ where: { quotation: { customerId } } })
  await db.quotation.deleteMany({ where: { customerId } })
  await db.repairPart.deleteMany({ where: { repairId } })
  await db.repairJobEvent.deleteMany({ where: { repairReceivedNoteId: noteId } })
  await db.repair.deleteMany({ where: { id: repairId } })
  await db.repairReceivedNoteItem.deleteMany({ where: { repairReceivedNoteId: noteId } })
  await db.repairReceivedNote.deleteMany({ where: { id: noteId } })
  await db.stockMovement.deleteMany({ where: { productId: partId } })
  await db.stockLevel.deleteMany({ where: { productId: partId } })
  await db.product.deleteMany({ where: { id: partId } })
  await db.category.deleteMany({ where: { name: `TEST-${stamp}` } })
  await db.customer.deleteMany({ where: { id: customerId } })
  await restoreTechnicians()
  await cleanupTestUsers()
  await app.close()
})

function call(method: "GET" | "POST" | "PATCH", url: string, payload?: object, who = user, headers: Record<string, string> = {}) {
  return app.inject({ method, url: `/api/v1${url}`, headers: { cookie: who.cookie, ...headers }, ...(payload && { payload }) })
}

const code = (res: { json: () => { error: { code: string } } }) => res.json().error.code

describe("a repair quotation's life", () => {
  it("needs a customer record for a non-GP item, and a charge while the repair has none", async () => {
    expect((await call("POST", "/repair-quotations", { repairId, serviceCharge: 100 })).json().error.details.fields).toHaveProperty("customerId")
    expect((await call("POST", "/repair-quotations", { repairId, customerId })).json().error.details.fields).toHaveProperty("serviceCharge")
    expect((await call("POST", "/repair-quotations", { repairId, customerId, serviceCharge: 100 }, viewer)).statusCode).toBe(403)
  })

  it("may be free or have other prices only with the guards", async () => {
    const free = await call("POST", "/repair-quotations", { repairId, customerId, serviceCharge: 0 }, clerk)
    expect(free.json().error.details).toEqual({ permission: "REPAIRS.NO_CHARGE" })
    const cheaper = await call("POST", "/repair-quotations", { repairId, customerId, serviceCharge: 2500.5, prices: [{ productId: partId, unitPrice: 1 }] }, clerk)
    expect(cheaper.json().error.details).toEqual({ permission: "REPAIR_QUOTATIONS.CHANGE_PRICES" })
  })

  it("prices the parts and the charge as the repair invoice does, once per request key", async () => {
    const body = { repairId, customerId, serviceCharge: 2500.5, terms: "Valid for 7 days" }
    const key = { "idempotency-key": randomUUID() }
    const res = await call("POST", "/repair-quotations", body, clerk, key)
    expect(res.statusCode).toBe(201)
    const quotation = res.json()
    quotationId = quotation.id
    expect(quotation.quotationNumber).toMatch(/^QT\d{2}[A-Z]{3}\d+$/)
    // Part: 1234.57 + VAT 222.22. Charge: 2500.50 + VAT 450.09 (VAT 18%, the settings' rate).
    expect(quotation).toMatchObject({
      status: "active",
      repairId,
      customerId,
      serviceCharge: 2500.5,
      subtotal: 3735.07,
      taxTotal: 672.31,
      grandTotal: 4407.38,
      partsChanged: false,
    })
    expect(quotation.items).toMatchObject([{ productId: partId, quantity: 1, unitPrice: 1234.57, discountAmount: 0 }])
    expect((await call("POST", "/repair-quotations", body, clerk, key)).json().id).toBe(quotationId)
    expect(code(await call("POST", "/repair-quotations", body))).toBe("QUOTATION_OPEN")
  })

  it("isn't a sales quotation: the quotation routes leave it out or refuse it", async () => {
    expect(code(await call("GET", `/quotations/${quotationId}`))).toBe("REPAIR_QUOTATION")
    expect((await call("GET", `/quotations/by-ids?ids=${quotationId}`)).json()).toEqual([])
    expect(code(await call("PATCH", `/quotations/${quotationId}`, { notes: "x" }))).toBe("REPAIR_QUOTATION")
  })

  it("isn't confirmed while the repair's parts are others, and is updated to them by editing it", async () => {
    await call("PATCH", `/repairs/${repairId}`, { parts: [{ productId: partId, warehouseId: mainId, quantity: 2 }] })
    expect((await call("GET", `/repair-quotations/${quotationId}`)).json().partsChanged).toBe(true)
    expect(code(await call("POST", `/repair-quotations/${quotationId}/confirm-payment`))).toBe("PARTS_CHANGED")
    const updated = await call("PATCH", `/repair-quotations/${quotationId}`, { prices: [] }, clerk)
    expect(updated.json()).toMatchObject({ partsChanged: false, subtotal: 4969.64, taxTotal: 894.54, grandTotal: 5864.18 })
    expect(updated.json().items).toMatchObject([{ quantity: 2, unitPrice: 1234.57, lineTotal: 2913.59 }])
  })

  it("is confirmed, undone and confirmed again", async () => {
    expect((await call("POST", `/repair-quotations/${quotationId}/confirm-credit`)).json()).toMatchObject({ status: "creditConfirmed", confirmedById: user.id })
    expect(code(await call("PATCH", `/repair-quotations/${quotationId}`, { notes: "x" }))).toBe("QUOTATION_STATUS")
    expect((await call("POST", `/repair-quotations/${quotationId}/undo-confirmation`)).json()).toMatchObject({ status: "active", confirmedById: null, confirmedAt: null })
    expect((await call("POST", `/repair-quotations/${quotationId}/confirm-payment`)).json()).toMatchObject({ status: "paymentConfirmed", confirmedBy: { id: user.id } })
  })

  it("holds the job while it is open, and an invoice made without it", async () => {
    await call("PATCH", `/repairs/${repairId}`, { serviceCharge: 9999 })
    expect((await call("POST", `/repairs/${repairId}/complete`)).statusCode).toBe(200)
    expect(code(await call("POST", "/repair-invoices", { repairId, customerId, paymentMethod: "cash" }))).toBe("QUOTATION_OPEN")
    expect(code(await call("POST", `/repair-received-notes/${noteId}/cancel`, { reason: "Customer left" }))).toBe("QUOTATION_OPEN")
  })

  it("is invoiced to the cent, already confirmed, whatever the product costs and the repair charges now", async () => {
    await db.product.update({ where: { id: partId }, data: { price: "2000.00" } })
    expect((await call("POST", "/repair-invoices", { repairId, quotationId, customerId, paymentMethod: "cash" })).statusCode).toBe(400)
    expect((await call("POST", "/repair-invoices", { repairId, quotationId, paymentMethod: "credit" })).json().error.details.fields).toHaveProperty("paymentMethod")
    expect((await call("POST", "/repair-invoices", { repairId, quotationId: 2147483647, paymentMethod: "cash" })).statusCode).toBe(400)

    const res = await call("POST", "/repair-invoices", { repairId, quotationId, paymentMethod: "cash" })
    expect(res.statusCode).toBe(201)
    const invoice = res.json()
    invoiceId = invoice.id
    const quotation = (await call("GET", `/repair-quotations/${quotationId}`)).json()
    expect(quotation).toMatchObject({ status: "invoiceCreated", invoices: [{ id: invoiceId }] })
    for (const field of ["customerId", "serviceCharge", "serviceTaxRate", "subtotal", "discountTotal", "taxTotal", "grandTotal", "confirmedAt"]) {
      expect(invoice[field]).toEqual(quotation[field])
    }
    expect(invoice.items).toHaveLength(quotation.items.length)
    for (const field of ["productId", "description", "quantity", "unitPrice", "taxRate", "subtotal", "discountAmount", "taxAmount", "lineTotal"]) {
      expect(invoice.items[0][field]).toEqual(quotation.items[0][field])
    }
    expect(invoice).toMatchObject({ status: "paymentConfirmed", confirmedBy: user.id, quotationId, quotation: { quotationNumber: quotation.quotationNumber } })
    expect(invoice.items[0].warrantyMonths).toBe(6)
  })

  it("keeps what was agreed on the invoice's draft", async () => {
    await call("POST", `/repair-invoices/${invoiceId}/undo-confirmation`)
    expect(code(await call("PATCH", `/repair-invoices/${invoiceId}`, { serviceCharge: 1 }))).toBe("QUOTED_INVOICE")
    expect(code(await call("PATCH", `/repair-invoices/${invoiceId}`, { prices: [{ productId: partId, unitPrice: 2000 }] }))).toBe("QUOTED_INVOICE")
    const same = { customerId, serviceCharge: 2500.5, prices: [{ productId: partId, unitPrice: 1234.57 }], notes: "Paid in cash" }
    expect((await call("PATCH", `/repair-invoices/${invoiceId}`, same)).json()).toMatchObject({ grandTotal: 5864.18, notes: "Paid in cash" })
  })

  it("stays invoiced when its invoice is cancelled, and is then cancelled itself", async () => {
    expect(code(await call("POST", `/repair-quotations/${quotationId}/cancel`, { reason: "x" }))).toBe("INVOICE_NOT_CANCELLED")
    await call("POST", `/repair-invoices/${invoiceId}/cancel`, { reason: "Wrong customer" })
    expect((await call("GET", `/repair-quotations/${quotationId}`)).json().status).toBe("invoiceCreated")
    // The job isn't stuck: a new quotation can be made meanwhile.
    const again = await call("POST", "/repair-quotations", { repairId, customerId })
    expect(again.json()).toMatchObject({ status: "active", serviceCharge: 9999 })
    expect((await call("POST", `/repair-quotations/${again.json().id}/cancel`, {})).statusCode).toBe(400)
    const cancelled = await call("POST", `/repair-quotations/${again.json().id}/cancel`, { reason: "Too dear" })
    expect(cancelled.json()).toMatchObject({ status: "cancelled", cancelReason: "Too dear" })
    expect((await call("POST", `/repair-quotations/${quotationId}/cancel`, { reason: "Not agreed" })).json().status).toBe("cancelledAfterFinalized")
    expect((await call("POST", `/repair-received-notes/${noteId}/cancel`, { reason: "Customer left" })).statusCode).toBe(200)
    expect(code(await call("POST", "/repair-quotations", { repairId, customerId }))).toBe("REPAIR_STATUS")
  })

  it("keeps every step in the job's history and lists the quotations on the repair", async () => {
    const events = await db.repairJobEvent.findMany({ where: { repairReceivedNoteId: noteId }, orderBy: { id: "asc" }, select: { action: true, reason: true } })
    const quoted = events.filter((event) => event.action.startsWith("quotation"))
    expect(quoted.map((event) => event.action)).toEqual([
      "quotationCreated",
      "quotationCreditConfirmed",
      "quotationConfirmationUndone",
      "quotationPaymentConfirmed",
      "quotationCreated",
      "quotationCancelled",
      "quotationCancelled",
    ])
    expect(quoted.at(-1)!.reason).toBe("Not agreed")
    const repair = (await call("GET", `/repairs/${repairId}`)).json()
    expect(repair.quotations.map((quotation: { status: string }) => quotation.status)).toEqual(["cancelled", "cancelledAfterFinalized"])
    expect((await call("GET", `/repair-received-notes/${noteId}`)).statusCode).toBe(200)
    const list = (await call("GET", `/repair-quotations?q=${encodeURIComponent(`TEST-${stamp}`)}`, undefined, viewer)).json()
    expect(list.total).toBe(2)
    expect((await call("GET", `/repair-quotations/by-ids?ids=${quotationId}`, undefined, viewer)).json()).toHaveLength(1)
  })

  it("can only be read and cancelled when it is an imported one that names no repair", async () => {
    const { id } = await db.quotation.create({
      data: {
        quotationNumber: `TEST-RQ-${stamp}`,
        type: "service",
        isImported: true,
        customerId,
        salesManagerId: user.id,
        quotationDate: new Date(),
        branchId: await mainBranchId(),
        serviceCharge: 0,
        serviceTaxRate: 18,
        subtotal: 0,
        discountTotal: 0,
        taxTotal: 0,
        grandTotal: 0,
      },
    })
    expect((await call("GET", `/repair-quotations/${id}`)).json()).toMatchObject({ repair: null, isImported: true, partsChanged: false })
    expect(code(await call("POST", `/repair-quotations/${id}/confirm-payment`))).toBe("QUOTATION_WITHOUT_DOCUMENT")
    expect((await call("POST", `/repair-quotations/${id}/cancel`, { reason: "Old" })).json().status).toBe("cancelled")
  })
})
