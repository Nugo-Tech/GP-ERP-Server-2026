import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { App } from "#app.js"
import { db } from "#core/db.js"
import type { Actor } from "#security/auth.plugin.js"
import { registerUnits } from "#modules/warehouse/serial-items/serial-items.service.units.js"
import { checkStock } from "#modules/warehouse/stock/stock.service.js"
import {
  cleanupTestUsers,
  keepUserDropdown,
  mainWarehouseId,
  pickDropdownUsers,
  putStockInMain,
  signIn,
  startApp,
  type TestUser,
} from "#test/helpers.js"

// Uses ERP-DB like every integration test, and uses up this month's repair received note and repair numbers. It changes
// the TECHNICIAN dropdown; afterAll puts it back. One repair job, from its note to completed, reopened, cancelled and
// reopened again, checking the stock of its parts at every step (docs/plans/after-sales.md D19–D21).

let app: App
let user: TestUser // every repair and repair received note permission, and a technician
let viewer: TestUser // can only view repairs; not a technician
let clerk: TestUser // edits repairs and cancels jobs, without the guards NO_CHARGE and CANCEL_COMPLETED (D27)
let mainId: number
let partId: string // counted, 5 in Main
let serialPartId: string // serial-tracked, 2 units in Main
let unitIds: number[]
let noteId: number
let repairId: number
let restoreTechnicians: () => Promise<void>
const products: string[] = [] // every test product
const stamp = Date.now()
const serials = [`TEST-RP-${stamp}-1`, `TEST-RP-${stamp}-2`]

beforeAll(async () => {
  app = await startApp()
  user = await signIn(app, [
    "REPAIR_RECEIVED_NOTES.VIEW",
    "REPAIR_RECEIVED_NOTES.CREATE",
    "REPAIR_RECEIVED_NOTES.CONFIRM",
    "REPAIR_RECEIVED_NOTES.CANCEL",
    "REPAIR_RECEIVED_NOTES.CANCEL_COMPLETED",
    "REPAIR_RECEIVED_NOTES.REOPEN",
    "REPAIRS.VIEW",
    "REPAIRS.CREATE",
    "REPAIRS.EDIT",
    "REPAIRS.NO_CHARGE",
    "REPAIRS.COMPLETE",
    "REPAIRS.REOPEN",
  ])
  viewer = await signIn(app, ["REPAIRS.VIEW"])
  clerk = await signIn(app, ["REPAIRS.VIEW", "REPAIRS.EDIT", "REPAIR_RECEIVED_NOTES.VIEW", "REPAIR_RECEIVED_NOTES.CANCEL"])
  restoreTechnicians = await keepUserDropdown("TECHNICIAN")
  await pickDropdownUsers("TECHNICIAN", [user.id])
  mainId = await mainWarehouseId()

  const categoryId = (await db.category.create({ data: { name: `TEST-${stamp}` } })).id
  const product = async (suffix: string, trackingType: "quantity" | "serial") =>
    (await db.product.create({ data: { sku: `TEST-${stamp}${suffix}`, title: `Spare part ${stamp}${suffix}`, categoryId, warrantyMonths: 0, trackingType, price: 100 } })).id
  partId = await product("-P", "quantity")
  serialPartId = await product("-S", "serial")
  products.push(partId, serialPartId)
  await putStockInMain(partId, 5)
  await putStockInMain(serialPartId, 2)
  unitIds = await Promise.all(serials.map(async (serialNumber) => (await db.serialItem.create({ data: { productId: serialPartId, serialNumber, warehouseId: mainId } })).id))

  const note = await app.inject({
    method: "POST",
    url: "/api/v1/repair-received-notes",
    headers: { cookie: user.cookie },
    payload: { isNonGp: true, customerName: `Nimal ${stamp}`, customerPhone: "0771234567", receivedById: user.id, items: [{ model: `Inverter ${stamp}` }] },
  })
  noteId = note.json().id
})

afterAll(async () => {
  const repairIds = (await db.repair.findMany({ where: { repairReceivedNoteId: noteId }, select: { id: true } })).map((row) => row.id)
  await db.repairSerialItem.deleteMany({ where: { repairId: { in: repairIds } } })
  await db.repairPart.deleteMany({ where: { repairId: { in: repairIds } } })
  await db.repairJobEvent.deleteMany({ where: { repairReceivedNoteId: noteId } })
  await db.repair.deleteMany({ where: { id: { in: repairIds } } })
  await db.repairReceivedNoteItem.deleteMany({ where: { repairReceivedNoteId: noteId } })
  await db.repairReceivedNote.deleteMany({ where: { id: noteId } })
  // Every unit of the test products, the ones a scan registered too.
  await db.serialItemMovement.deleteMany({ where: { serialItem: { productId: { in: products } } } })
  await db.serialItem.deleteMany({ where: { productId: { in: products } } })
  await db.stockMovement.deleteMany({ where: { productId: { in: products } } })
  await db.stockLevel.deleteMany({ where: { productId: { in: products } } })
  await db.product.deleteMany({ where: { id: { in: products } } })
  await db.category.deleteMany({ where: { name: `TEST-${stamp}` } })
  await restoreTechnicians()
  await cleanupTestUsers()
  await app.close()
})

const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object, who = user) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { cookie: who.cookie }, ...(payload && { payload }) })

/** A product's figures: available, committed, and on hand in Main. */
async function stockOf(productId: string) {
  const product = await db.product.findUniqueOrThrow({ where: { id: productId }, select: { stockAvailable: true, stockCommitted: true } })
  const level = await db.stockLevel.findUnique({ where: { productId_warehouseId: { productId, warehouseId: mainId } } })
  return { available: product.stockAvailable, committed: product.stockCommitted, onHand: level?.onHand ?? 0 }
}

/** A guard's refusal: 403 naming the key. */
const refusedFor = (res: { statusCode: number; json: () => { error: { details: unknown } } }, permission: string) => {
  expect(res.statusCode).toBe(403)
  expect(res.json().error.details).toEqual({ permission })
}

const unitStatus = async (id: number) => db.serialItem.findUniqueOrThrow({ where: { id }, select: { status: true, warehouseId: true } })

const parts = (counted: number, serial: number) => [
  ...(counted > 0 ? [{ productId: partId, warehouseId: mainId, quantity: counted }] : []),
  ...(serial > 0 ? [{ productId: serialPartId, warehouseId: mainId, quantity: serial }] : []),
]

describe("a repair job's life", () => {
  it("is made only from a note confirmed for repair, by a technician, with stock free for its parts", async () => {
    const body = { repairReceivedNoteId: noteId, technicianId: user.id, parts: parts(2, 1) }
    expect((await call("POST", "/repairs", body)).json().error.code).toBe("REPAIR_RECEIVED_NOTE_STATUS")
    await call("POST", `/repair-received-notes/${noteId}/confirm`)
    expect((await call("POST", "/repairs", { ...body, technicianId: viewer.id })).statusCode).toBe(400)
    expect((await call("POST", "/repairs", { ...body, parts: parts(6, 0) })).json().error.code).toBe("NOT_ENOUGH_STOCK")
    expect((await call("POST", "/repairs", body, viewer)).statusCode).toBe(403)
  })

  it("holds its parts when made, and the note shows the repair", async () => {
    const res = await call("POST", "/repairs", {
      repairReceivedNoteId: noteId,
      technicianId: user.id,
      errorDescription: "Fan not turning",
      repairTypes: ["Fan Damage"],
      parts: parts(2, 1),
    })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({
      repairNumber: expect.stringMatching(/^RP\d{2}[A-Z]{3}\d{2}\d{6}$/),
      status: "inProgress",
      repairReceivedNote: { id: noteId, status: "repairCreated" },
      serviceCharge: null,
      parts: [
        { lineNo: 1, productId: partId, quantity: 2, units: [] },
        { lineNo: 2, productId: serialPartId, quantity: 1, units: [] },
      ],
    })
    repairId = res.json().id
    expect(await stockOf(partId)).toEqual({ available: 3, committed: 2, onHand: 5 })
    expect(await stockOf(serialPartId)).toEqual({ available: 1, committed: 1, onHand: 2 })
    const note = (await call("GET", `/repair-received-notes/${noteId}`)).json()
    expect(note).toMatchObject({ status: "repairCreated", repair: { id: repairId, status: "inProgress" } })
    expect(note.events.map((event: { action: string }) => event.action)).toEqual(["received", "confirmed", "repairCreated"])
  })

  it("has one repair per note, ever", async () => {
    const res = await call("POST", "/repairs", { repairReceivedNoteId: noteId, technicianId: user.id })
    expect(res.json().error.code).toBe("REPAIR_EXISTS")
  })

  it("completes only with a service charge and every serial unit scanned", async () => {
    expect((await call("POST", `/repairs/${repairId}/complete`)).statusCode).toBe(400)
    // The note is non-GP: no charge needs NO_CHARGE (D27); a charge above 0 doesn't.
    refusedFor(await call("PATCH", `/repairs/${repairId}`, { serviceCharge: 0 }, clerk), "REPAIRS.NO_CHARGE")
    expect((await call("PATCH", `/repairs/${repairId}`, { serviceCharge: 0 })).json().serviceCharge).toBe(0)
    expect((await call("PATCH", `/repairs/${repairId}`, { serviceCharge: 1500 }, clerk)).json().serviceCharge).toBe(1500)
    expect((await call("POST", `/repairs/${repairId}/complete`)).json().error.code).toBe("SERIALS_MISSING")
  })

  it("scans a unit for a serial part, refusing a second scan and more units than the part has", async () => {
    const res = await call("POST", `/repairs/${repairId}/serials`, { code: serials[0]!.toLowerCase() })
    expect(res.json()).toEqual({ serialItemId: unitIds[0], serialNumber: serials[0], sku: `TEST-${stamp}-S`, isNew: false })
    expect((await call("POST", `/repairs/${repairId}/serials`, { code: serials[0] })).json().error.message).toContain("already scanned")
    expect((await call("POST", `/repairs/${repairId}/serials`, { code: serials[1] })).json().error.message).toContain("are scanned")
    expect((await call("POST", `/repairs/${repairId}/serials`, { code: "NOT-A-UNIT-123" })).statusCode).toBe(404)
  })

  it("registers a new serial for a part only when asked, and takes it off again", async () => {
    const code = `TEST-RP-NEW-${stamp}`
    expect((await call("POST", `/repairs/${repairId}/serials`, { code })).json().error.code).toBe("SERIAL_NOT_FOUND")
    const res = await call("POST", `/repairs/${repairId}/serials`, { code, newSerialProductId: partId })
    expect(res.json()).toMatchObject({ serialNumber: code, isNew: true })
    expect(await unitStatus(res.json().serialItemId)).toEqual({ status: "inStock", warehouseId: mainId })
    expect((await call("DELETE", `/repairs/${repairId}/serials/${res.json().serialItemId}`)).statusCode).toBe(204)
    expect(await stockOf(partId)).toEqual({ available: 3, committed: 2, onHand: 5 })
  })

  it("gives back a part taken off, with its scanned units", async () => {
    let res = await call("PATCH", `/repairs/${repairId}`, { parts: parts(1, 0) })
    expect(res.json().parts).toMatchObject([{ productId: partId, quantity: 1 }])
    expect(await stockOf(partId)).toEqual({ available: 4, committed: 1, onHand: 5 })
    expect(await stockOf(serialPartId)).toEqual({ available: 2, committed: 0, onHand: 2 })
    res = await call("PATCH", `/repairs/${repairId}`, { parts: parts(1, 1) })
    expect(res.json().parts[1]).toMatchObject({ productId: serialPartId, units: [] })
    await call("POST", `/repairs/${repairId}/serials`, { code: serials[1] })
  })

  it("completes: the parts leave stock and the unit is used, each part by the tracking type it was added with", async () => {
    // The counted part's product is now serial-tracked: the repair still completes without its units.
    await db.product.update({ where: { id: partId }, data: { trackingType: "serial" } })
    const res = await call("POST", `/repairs/${repairId}/complete`)
    await db.product.update({ where: { id: partId }, data: { trackingType: "quantity" } })
    expect(res.json()).toMatchObject({ status: "completed", completer: { id: user.id }, serviceCharge: 1500, repairReceivedNote: { status: "repairCompleted" } })
    expect(await stockOf(partId)).toEqual({ available: 4, committed: 0, onHand: 4 })
    expect(await stockOf(serialPartId)).toEqual({ available: 1, committed: 0, onHand: 1 })
    expect(await unitStatus(unitIds[1]!)).toEqual({ status: "usedForRepair", warehouseId: null })
    expect((await call("PATCH", `/repairs/${repairId}`, { serviceCharge: 0 })).json().error.code).toBe("REPAIR_STATUS")
  })

  it("reopens a completed repair: its parts come back, held for it", async () => {
    const res = await call("POST", `/repairs/${repairId}/reopen`, { reason: "Fan still noisy" })
    expect(res.json()).toMatchObject({ status: "inProgress", completedAt: null, repairReceivedNote: { status: "repairCreated" } })
    expect(res.json().parts[1].units).toEqual([{ serialItemId: unitIds[1], serialNumber: serials[1] }])
    expect(res.json().events.at(-1)).toMatchObject({ action: "repairReopened", fromStatus: "repairCompleted", toStatus: "repairCreated", reason: "Fan still noisy" })
    expect(await stockOf(partId)).toEqual({ available: 4, committed: 1, onHand: 5 })
    expect(await unitStatus(unitIds[1]!)).toEqual({ status: "inStock", warehouseId: mainId })
  })

  it("cancels the whole job from a completed repair: every part back in stock, the unit freed", async () => {
    await call("POST", `/repairs/${repairId}/complete`)
    refusedFor(await call("POST", `/repair-received-notes/${noteId}/cancel`, { reason: "x" }, clerk), "REPAIR_RECEIVED_NOTES.CANCEL_COMPLETED")
    const res = await call("POST", `/repair-received-notes/${noteId}/cancel`, { reason: "Customer doesn't want it" })
    expect(res.json()).toMatchObject({ status: "cancelled", repair: { status: "cancelled" } })
    expect(await stockOf(partId)).toEqual({ available: 5, committed: 0, onHand: 5 })
    expect(await stockOf(serialPartId)).toEqual({ available: 2, committed: 0, onHand: 2 })
    expect(await unitStatus(unitIds[1]!)).toEqual({ status: "inStock", warehouseId: mainId })
    expect((await call("GET", `/repairs/${repairId}`)).json().parts[1].units).toEqual([])
  })

  it("reopens the job with the repair in progress, its parts held again and its units to scan again", async () => {
    const res = await call("POST", `/repair-received-notes/${noteId}/reopen`, { reason: "Cancelled by mistake" })
    expect(res.json()).toMatchObject({ status: "repairCreated", cancelReason: null, repair: { status: "inProgress" } })
    expect(await stockOf(partId)).toEqual({ available: 4, committed: 1, onHand: 5 })
    expect(await stockOf(serialPartId)).toEqual({ available: 1, committed: 1, onHand: 2 })
    const repair = (await call("GET", `/repairs/${repairId}`)).json()
    expect(repair.events.map((event: { action: string }) => event.action)).toEqual([
      "received",
      "confirmed",
      "repairCreated",
      "repairCompleted",
      "repairReopened",
      "repairCompleted",
      "cancelled",
      "reopened",
    ])
    expect(await checkStock([partId, serialPartId])).toEqual([])
  })

  it("is in its list window and found by a search, and can't be changed by a viewer", async () => {
    const window = await call("GET", "/repairs?since=2099-01-01&limit=100", undefined, viewer)
    expect(window.json().data.map((row: { id: number }) => row.id)).toContain(repairId)
    const found = await call("GET", `/repairs?q=Nimal ${stamp}`, undefined, viewer)
    expect(found.json().data).toMatchObject([{ id: repairId, repairReceivedNote: { customerName: `Nimal ${stamp}` } }])
    expect((await call("GET", `/repairs/by-ids?ids=${repairId}`, undefined, viewer)).json()).toHaveLength(1)
    expect((await call("POST", `/repairs/${repairId}/complete`, undefined, viewer)).statusCode).toBe(403)
  })
})

// Units without a serial number are registered when scanned (docs/plans/serial-numbers.md §C). What a repair holds with no
// unit scanned yet is its own to register, and nobody else's.
describe("new serials for stock a repair holds", () => {
  const jobs: number[] = [] // notes
  let productId: string
  let count = 0

  /** A serial-tracked product with `quantity` in Main, none with a serial number. */
  async function stockWithoutSerials(quantity: number) {
    const { categoryId } = await db.product.findUniqueOrThrow({ where: { id: serialPartId }, select: { categoryId: true } })
    const sku = `TEST-${stamp}-N${count++}`
    productId = (await db.product.create({ data: { sku, title: sku, categoryId, warrantyMonths: 0, trackingType: "serial", price: 100 } })).id
    products.push(productId)
    await putStockInMain(productId, quantity)
  }

  /** A repair, on its own note, holding `quantity` of the product. */
  async function repairHolding(quantity: number) {
    const note = await call("POST", "/repair-received-notes", { isNonGp: true, customerName: "Nimal", customerPhone: "0771234567", receivedById: user.id, items: [{ model: "Inverter" }] })
    const jobNoteId: number = note.json().id
    jobs.push(jobNoteId)
    await call("POST", `/repair-received-notes/${jobNoteId}/confirm`)
    const res = await call("POST", "/repairs", { repairReceivedNoteId: jobNoteId, technicianId: user.id, serviceCharge: 1000, parts: [{ productId, warehouseId: mainId, quantity }] })
    expect(res.statusCode).toBe(201)
    return { id: res.json().id as number, noteId: jobNoteId }
  }

  const register = (id: number, suffix: string) => call("POST", `/repairs/${id}/serials`, { code: `${productId}-${suffix}`, newSerialProductId: productId })
  const unitsInStock = () => db.serialItem.count({ where: { productId, status: "inStock" } })
  const productProblems = async () => (await checkStock()).filter((problem) => problem.productId === productId)

  afterAll(async () => {
    const ofJobs = { repair: { repairReceivedNoteId: { in: jobs } } }
    await db.repairSerialItem.deleteMany({ where: ofJobs })
    await db.repairPart.deleteMany({ where: ofJobs })
    await db.repairJobEvent.deleteMany({ where: { repairReceivedNoteId: { in: jobs } } })
    await db.repair.deleteMany({ where: { repairReceivedNoteId: { in: jobs } } })
    await db.repairReceivedNoteItem.deleteMany({ where: { repairReceivedNoteId: { in: jobs } } })
    await db.repairReceivedNote.deleteMany({ where: { id: { in: jobs } } })
  })

  it("a repair holding all of it registers each, is completed, reopened, completed again and cancelled", async () => {
    await stockWithoutSerials(2)
    const repair = await repairHolding(2)
    expect(await stockOf(productId)).toEqual({ available: 0, committed: 2, onHand: 2 })
    const first = await register(repair.id, "A")
    expect(first.json()).toMatchObject({ serialNumber: `${productId}-A`, isNew: true })
    expect((await register(repair.id, "B")).statusCode).toBe(200)
    expect((await register(repair.id, "C")).json().error.code).toBe("SERIAL_NOT_AVAILABLE")

    // Taken off again, the unit is still registered: its place can't be given to another new serial, only scanned.
    const { serialItemId } = first.json()
    expect((await call("DELETE", `/repairs/${repair.id}/serials/${serialItemId}`)).statusCode).toBe(204)
    expect((await register(repair.id, "C")).json().error.code).toBe("NO_STOCK_WITHOUT_SERIAL")
    expect((await call("POST", `/repairs/${repair.id}/serials`, { code: `${productId}-A` })).json()).toMatchObject({ serialItemId, isNew: false })

    expect((await call("POST", `/repairs/${repair.id}/complete`)).json().status).toBe("completed")
    expect(await stockOf(productId)).toEqual({ available: 0, committed: 0, onHand: 0 })
    expect(await productProblems()).toEqual([])

    expect((await call("POST", `/repairs/${repair.id}/reopen`, { reason: "Still faulty" })).json().status).toBe("inProgress")
    expect(await stockOf(productId)).toEqual({ available: 0, committed: 2, onHand: 2 })
    expect(await unitsInStock()).toBe(2)
    expect(await productProblems()).toEqual([])
    expect((await call("POST", `/repairs/${repair.id}/complete`)).json().status).toBe("completed")

    expect((await call("POST", `/repair-received-notes/${repair.noteId}/cancel`, { reason: "Not wanted" })).json().status).toBe("cancelled")
    expect(await stockOf(productId)).toEqual({ available: 2, committed: 0, onHand: 2 })
    expect(await unitsInStock()).toBe(2)
    expect(await productProblems()).toEqual([])
  })

  it("two repairs at the same time register no more than there is, each its own", async () => {
    await stockWithoutSerials(3)
    const [a, b] = [await repairHolding(2), await repairHolding(1)]
    const scans = await Promise.all([register(a.id, "A1"), register(b.id, "B1"), register(a.id, "A2"), register(b.id, "B2"), register(a.id, "A3")])
    expect(scans.filter((res) => res.statusCode === 200)).toHaveLength(3)
    expect(await unitsInStock()).toBe(3)
    for (const { id } of [a, b]) expect((await call("POST", `/repairs/${id}/complete`)).json().status).toBe("completed")
    expect(await productProblems()).toEqual([])
  })

  it("nobody else can register what a repair holds, and the repair nothing that has its serial already", async () => {
    await stockWithoutSerials(2)
    const repair = await repairHolding(1)
    const others = (quantity: number) =>
      db.$transaction((tx) =>
        registerUnits(
          tx,
          productId,
          Array.from({ length: quantity }, (_, index) => ({ serialNumber: `${productId}-O${index}`, palletNumber: null, accessories: [] })),
          { warehouseId: mainId, remarks: "Scanned on an invoice" },
          { id: user.id } as Actor,
        ),
      )
    await expect(others(2)).rejects.toMatchObject({ code: "NO_STOCK_WITHOUT_SERIAL" })
    await others(1)
    await expect(others(1)).rejects.toMatchObject({ code: "NO_STOCK_WITHOUT_SERIAL" })
    expect((await register(repair.id, "R")).statusCode).toBe(200)
    expect(await unitsInStock()).toBe(2)

    // All registered by a draft invoice's scan before the repair held it: nothing left without a serial.
    await stockWithoutSerials(1)
    await others(1)
    const late = await repairHolding(1)
    expect((await register(late.id, "R")).json().error.code).toBe("NO_STOCK_WITHOUT_SERIAL")
  })
})
