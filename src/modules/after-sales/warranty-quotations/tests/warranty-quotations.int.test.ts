import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { App } from "#app.js"
import { db } from "#core/db.js"
import { cleanupTestUsers, putStockInMain, signIn, startApp, type TestUser } from "#test/helpers.js"

// Uses ERP-DB like every integration test, and uses up this month's troubleshoot, quotation and invoice numbers. One
// non-GP claim (docs/plans/after-sales-quotations.md): a free quotation invoiced without confirming, then one with a
// fee, confirmed and invoiced to the cent, and what an open quotation holds back.

let app: App
let user: TestUser // every warranty quotation, warranty invoice and troubleshoot permission used here
let clerk: TestUser // makes and edits warranty quotations, without the guard CHANGE_FEE
let customerId: string
let productId: string // counted, 5 in Main, 60 months' warranty
let claimId: number
let freeId: number
let paidId: number
let invoiceId: number
const stamp = Date.now()

beforeAll(async () => {
  app = await startApp()
  user = await signIn(app, [
    "TROUBLESHOOTS.VIEW",
    "TROUBLESHOOTS.CREATE",
    "TROUBLESHOOTS.EDIT",
    "TROUBLESHOOTS.SET_FEE",
    "TROUBLESHOOTS.CANCEL",
    "WARRANTY_QUOTATIONS.VIEW",
    "WARRANTY_QUOTATIONS.CREATE",
    "WARRANTY_QUOTATIONS.EDIT",
    "WARRANTY_QUOTATIONS.CHANGE_FEE",
    "WARRANTY_QUOTATIONS.CONFIRM_PAYMENT",
    "WARRANTY_QUOTATIONS.CANCEL",
    "WARRANTY_INVOICES.VIEW",
    "WARRANTY_INVOICES.CREATE",
    "WARRANTY_INVOICES.EDIT",
    "WARRANTY_INVOICES.CHANGE_FEE",
    "WARRANTY_INVOICES.UNDO_CONFIRMATION",
    "WARRANTY_INVOICES.CANCEL",
    "QUOTATIONS.VIEW",
  ])
  clerk = await signIn(app, ["WARRANTY_QUOTATIONS.VIEW", "WARRANTY_QUOTATIONS.CREATE", "WARRANTY_QUOTATIONS.EDIT"])

  const categoryId = (await db.category.create({ data: { name: `TEST-${stamp}` } })).id
  productId = (
    await db.product.create({ data: { sku: `TEST-${stamp}`, title: `Inverter ${stamp}`, categoryId, warrantyMonths: 60, trackingType: "quantity", price: 100 } })
  ).id
  customerId = (await db.customer.create({ data: { code: `TEST-${stamp}`, type: "B2C", name: `Test Customer ${stamp}`, country: "LKA" } })).id
  await putStockInMain(productId, 5)
  const claim = await call("POST", "/troubleshoots", {
    isNonGp: true,
    customerName: `Nimal ${stamp}`,
    customerPhone: "0771234567",
    serialNumber: `TEST-WQ-${stamp}`,
    model: `Inverter ${stamp}`,
    installationDate: "2022-04-01",
    installerName: `Solar ${stamp}`,
    country: "Sri Lanka",
    city: "Colombo",
  })
  claimId = claim.json().id
})

afterAll(async () => {
  await db.invoiceItem.deleteMany({ where: { invoice: { warrantyClaimId: claimId } } })
  await db.invoice.deleteMany({ where: { warrantyClaimId: claimId } })
  await db.quotationItem.deleteMany({ where: { quotation: { warrantyClaimId: claimId } } })
  await db.quotation.deleteMany({ where: { warrantyClaimId: claimId } })
  await db.troubleshootEvent.deleteMany({ where: { troubleshootId: claimId } })
  await db.troubleshoot.deleteMany({ where: { id: claimId } })
  await db.stockLevel.deleteMany({ where: { productId } })
  await db.product.deleteMany({ where: { id: productId } })
  await db.category.deleteMany({ where: { name: `TEST-${stamp}` } })
  await db.customer.deleteMany({ where: { id: customerId } })
  await cleanupTestUsers()
  await app.close()
})

function call(method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: object, who = user) {
  return app.inject({ method, url: `/api/v1${url}`, headers: { cookie: who.cookie }, ...(payload && { payload }) })
}

const code = (res: { json: () => { error: { code: string } } }) => res.json().error.code
/** The quotation's line for the replacement. */
const quoted = (quantity = 1) => [{ productId, quantity }]
/** The same line on the invoice, with the product's own warranty. */
const full = (quantity = 1) => [{ productId, quantity, warranty: { choice: "full" } }]

describe("a warranty quotation's life", () => {
  it("is made once the replacement is confirmed, for a customer with a record", async () => {
    expect(code(await call("POST", "/warranty-quotations", { troubleshootId: claimId, customerId, lines: quoted() }))).toBe("TROUBLESHOOT_STATUS")
    // Confirm Replacement, as its route leaves it (tested in troubleshoots.int.test.ts); no email is sent.
    await db.troubleshoot.update({ where: { id: claimId }, data: { status: "replacementConfirmed", confirmedAt: new Date() } })
    expect((await call("POST", "/warranty-quotations", { troubleshootId: claimId, lines: quoted() })).statusCode).toBe(400)
  })

  it("is 0.00 without a fee, has nothing to confirm, and is invoiced as it is", async () => {
    const withFee = await call("POST", "/warranty-quotations", { troubleshootId: claimId, customerId, lines: quoted(), fee: 500 }, clerk)
    expect(withFee.json().error.details).toEqual({ permission: "WARRANTY_QUOTATIONS.CHANGE_FEE" })
    const res = await call("POST", "/warranty-quotations", { troubleshootId: claimId, customerId, lines: quoted() }, clerk)
    expect(res.statusCode).toBe(201)
    freeId = res.json().id
    expect(res.json()).toMatchObject({ status: "active", serviceCharge: null, serviceTaxRate: null, grandTotal: 0, items: [{ productId, quantity: 1, unitPrice: 0 }] })
    expect(code(await call("POST", `/warranty-quotations/${freeId}/confirm-payment`))).toBe("CONFIRMATION_MISMATCH")
    expect(code(await call("GET", `/quotations/${freeId}`))).toBe("WARRANTY_QUOTATION")

    const other = await call("POST", "/warranty-invoices", { troubleshootId: claimId, collectionMethod: "pickup", quotationId: freeId, lines: full(2) })
    expect(other.json().error.details.fields).toHaveProperty("lines")
    const invoice = await call("POST", "/warranty-invoices", { troubleshootId: claimId, collectionMethod: "pickup", quotationId: freeId, lines: full() })
    expect(invoice.json()).toMatchObject({ status: "draft", quotationId: freeId, grandTotal: 0, items: [{ warrantyChoice: "full", warrantyMonths: 60 }] })
    expect((await call("GET", `/warranty-quotations/${freeId}`)).json().status).toBe("invoiceCreated")
    expect(code(await call("POST", "/warranty-quotations", { troubleshootId: claimId, customerId, lines: quoted() }))).toBe("WARRANTY_INVOICE_EXISTS")
    await call("POST", `/warranty-invoices/${invoice.json().id}/cancel`, { reason: "A fee is agreed" })
  })

  it("takes the claim's fee, with VAT or without", async () => {
    await call("PUT", `/troubleshoots/${claimId}/fee`, { fee: 2500.55 })
    const res = await call("POST", "/warranty-quotations", { troubleshootId: claimId, customerId, lines: quoted() }, clerk)
    paidId = res.json().id
    // 2500.55 + VAT 450.10 (18%, the settings' rate).
    expect(res.json()).toMatchObject({ serviceCharge: 2500.55, serviceTaxRate: 18, subtotal: 2500.55, taxTotal: 450.1, grandTotal: 2950.65 })
    expect((await call("PATCH", `/warranty-quotations/${paidId}`, { addVat: false }, clerk)).statusCode).toBe(403)
    expect((await call("PATCH", `/warranty-quotations/${paidId}`, { addVat: false })).json()).toMatchObject({ serviceTaxRate: 0, grandTotal: 2500.55 })
    expect((await call("PATCH", `/warranty-quotations/${paidId}`, { addVat: true })).json()).toMatchObject({ grandTotal: 2950.65 })
    const more = await call("PATCH", `/warranty-quotations/${paidId}`, { lines: quoted(2) }, clerk)
    expect(more.json()).toMatchObject({ grandTotal: 2950.65, items: [{ quantity: 2 }] })
  })

  it("holds the claim's cancel, fee and unit while it is open, and an invoice made without it", async () => {
    expect(code(await call("POST", `/troubleshoots/${claimId}/cancel`, { reason: "x" }))).toBe("QUOTATION_OPEN")
    expect(code(await call("PUT", `/troubleshoots/${claimId}/fee`, { fee: 1 }))).toBe("QUOTATION_OPEN")
    expect(code(await call("PATCH", `/troubleshoots/${claimId}`, { serialNumber: `TEST-WQ-${stamp}-2` }))).toBe("QUOTATION_OPEN")
    expect((await call("PATCH", `/troubleshoots/${claimId}`, { city: "Kandy" })).statusCode).toBe(200)
    expect(code(await call("POST", "/warranty-invoices", { troubleshootId: claimId, collectionMethod: "pickup", customerId, lines: full(2) }))).toBe("QUOTATION_OPEN")
  })

  it("is invoiced once confirmed, to the cent and already confirmed", async () => {
    const body = { troubleshootId: claimId, collectionMethod: "pickup", quotationId: paidId, lines: full(2), paymentMethod: "cash" }
    expect(code(await call("POST", "/warranty-invoices", body))).toBe("QUOTATION_STATUS")
    expect((await call("POST", `/warranty-quotations/${paidId}/confirm-payment`)).json().status).toBe("paymentConfirmed")
    expect((await call("POST", "/warranty-invoices", { ...body, paymentMethod: null })).json().error.details.fields).toHaveProperty("paymentMethod")

    const res = await call("POST", "/warranty-invoices", body)
    expect(res.statusCode).toBe(201)
    invoiceId = res.json().id
    const quotation = (await call("GET", `/warranty-quotations/${paidId}`)).json()
    for (const field of ["customerId", "serviceCharge", "serviceTaxRate", "subtotal", "discountTotal", "taxTotal", "grandTotal", "confirmedAt"]) {
      expect(res.json()[field]).toEqual(quotation[field])
    }
    expect(res.json()).toMatchObject({ status: "paymentConfirmed", confirmedBy: user.id, items: [{ quantity: 2, lineTotal: 0 }] })
  })

  it("keeps what was agreed on the invoice's draft; only the warranty changes", async () => {
    await call("POST", `/warranty-invoices/${invoiceId}/undo-confirmation`)
    for (const change of [{ fee: 1 }, { addVat: false }, { lines: full(1) }]) {
      expect(code(await call("PATCH", `/warranty-invoices/${invoiceId}`, change))).toBe("QUOTED_INVOICE")
    }
    const none = [{ productId, quantity: 2, warranty: { choice: "none", reason: "Old stock" } }]
    expect((await call("PATCH", `/warranty-invoices/${invoiceId}`, { fee: 2500.55, addVat: true, lines: none })).json()).toMatchObject({
      grandTotal: 2950.65,
      items: [{ warrantyChoice: "none", quantity: 2 }],
    })
  })

  it("is cancelled after its invoice, and every step is in the claim's history", async () => {
    expect(code(await call("POST", `/warranty-quotations/${paidId}/cancel`, { reason: "x" }))).toBe("INVOICE_NOT_CANCELLED")
    await call("POST", `/warranty-invoices/${invoiceId}/cancel`, { reason: "Test done" })
    expect((await call("POST", `/warranty-quotations/${paidId}/cancel`, { reason: "Not agreed" })).json().status).toBe("cancelledAfterFinalized")
    const claim = (await call("GET", `/troubleshoots/${claimId}`)).json()
    expect(claim.quotations.map((quotation: { id: number }) => quotation.id)).toEqual([paidId, freeId])
    const steps = claim.events.filter((event: { action: string }) => event.action.startsWith("quotation"))
    expect(steps.map((event: { action: string }) => event.action)).toEqual(["quotationCreated", "quotationCreated", "quotationPaymentConfirmed", "quotationCancelled"])
    expect(steps.at(-1).detail).toBe("Not agreed")
    expect((await call("GET", `/warranty-quotations?q=TEST-WQ-${stamp}`)).json().total).toBe(2)
    expect((await call("POST", `/troubleshoots/${claimId}/cancel`, { reason: "Test done" })).statusCode).toBe(200)
  })
})
