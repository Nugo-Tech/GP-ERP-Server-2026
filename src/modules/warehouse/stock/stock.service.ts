import { Prisma, type StockMovementKind } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { NotFoundError } from "#http/errors.js"
import { paginate } from "#http/pagination.js"
import { NO_QUANTITY, assertQuantityFits } from "#money/quantities.js"
import type { Actor } from "#security/auth.plugin.js"
import { NotEnoughStockError, type StockShortfall } from "./stock.errors.js"
import type { ListStockMovementsQuery } from "./stock.schema.js"

// The stock model (docs/plans/warehouses.md §3). Each product has available stock (can still be sold), committed
// stock (sold on a finalized invoice, not yet issued) and stock in transit (sent on a stock transfer, not yet
// received); per warehouse, StockLevel.onHand is what is physically on its shelves and StockLevel.reserved what of it
// is on stock transfers, not yet sent. Every change goes through one of the movement functions below, which change
// those figures together and write a StockMovement, so the rule
//   available = Σ on hand − committed − Σ reserved
// always holds (checkStock reports any product that breaks it). No other module writes these columns.

type Tx = Prisma.TransactionClient

/**
 * On hand (and reserved) per warehouse, as a product query's `stockLevels` relation: only the warehouses holding some,
 * in id order. Pass the result through withStockOnHand to give it the API's name.
 */
export const stockLevelsOnHand = {
  where: { onHand: { gt: 0 } },
  select: { warehouseId: true, onHand: true, reserved: true },
  orderBy: { warehouseId: "asc" },
} satisfies Prisma.Product$stockLevelsArgs

export interface StockChange {
  productId: string
  quantity: Prisma.Decimal | number // units moved; only adjust() takes a signed quantity
}

/** What the movements of one change share: the reason, and the source document (an invoice, a GRN or a stock transfer) with its number. */
export type StockMovementSource = Pick<
  Prisma.StockMovementUncheckedCreateInput,
  "remarks" | "reference" | "invoiceId" | "goodsReceivedNoteId" | "stockTransferId" | "creditNoteId"
>

export interface StockProblem {
  productId: string
  sku: string
  problem: string
}

type Figure = "available" | "committed" | "inTransit" | "onHand" | "reserved"
type Figures = Record<Figure, Prisma.Decimal>
type Effect = Record<Figure, number>

const none: Effect = { available: 0, committed: 0, inTransit: 0, onHand: 0, reserved: 0 }

/** What one unit of each kind does to the figures (docs/plans/warehouses.md §3). */
const effects: Record<StockMovementKind, Effect> = {
  received: { ...none, available: 1, onHand: 1 },
  committed: { ...none, available: -1, committed: 1 },
  released: { ...none, available: 1, committed: -1 },
  issued: { ...none, committed: -1, onHand: -1 },
  returned: { ...none, available: 1, onHand: 1 },
  adjusted: { ...none, available: 1, onHand: 1 },
  imported: { ...none, available: 1, onHand: 1 },
  reserved: { ...none, available: -1, reserved: 1 },
  unreserved: { ...none, available: 1, reserved: -1 },
  reservedForInvoice: { ...none, committed: -1, reserved: 1 },
  unreservedForInvoice: { ...none, committed: 1, reserved: -1 },
  sent: { ...none, onHand: -1, reserved: -1, inTransit: 1 },
  transferReceived: { ...none, available: 1, onHand: 1, inTransit: -1 },
  receivedForInvoice: { ...none, committed: 1, onHand: 1, inTransit: -1 },
  unissued: { ...none, committed: 1, onHand: 1 },
}

type LockedProduct = Awaited<ReturnType<typeof lockProductFigures>>[number]
type WarehouseLevel = { productId: string; onHand: Prisma.Decimal; reserved: Prisma.Decimal }
type PlannedMovement = { productId: string; before: Figures; delta: Figures; hasLevel: boolean }

/**
 * The figure a movement's quantity and balanceAfter are about: on hand in its warehouse when it changes, else
 * available, else reserved in its warehouse (moving an invoice's stock onto or off a transfer).
 */
function shownFigure(effect: Effect): "onHand" | "available" | "reserved" {
  if (effect.onHand !== 0) return "onHand"
  if (effect.available !== 0) return "available"
  return "reserved"
}

/** Locks the products in id order (the order invoices and GRNs lock them in, so two documents can't deadlock) and reads their figures. */
function lockProductFigures(tx: Tx, ids: readonly string[]) {
  return tx.$queryRaw<{ id: string; sku: string; soldInFractions: boolean; stockAvailable: Prisma.Decimal; stockCommitted: Prisma.Decimal; stockInTransit: Prisma.Decimal }[]>`
    SELECT id, sku, "soldInFractions", "stockAvailable", "stockCommitted", "stockInTransit" FROM "Product"
    WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
}

/** What moving `quantity` does to one product's figures, and each figure it would take below zero. */
function planMovement(product: LockedProduct, quantity: Prisma.Decimal, level: WarehouseLevel | undefined, effect: Effect, warehouseName: string) {
  const before: Figures = {
    available: product.stockAvailable,
    committed: product.stockCommitted,
    inTransit: product.stockInTransit,
    onHand: level?.onHand ?? NO_QUANTITY,
    reserved: level?.reserved ?? NO_QUANTITY,
  }
  const delta: Figures = {
    available: quantity.mul(effect.available),
    committed: quantity.mul(effect.committed),
    inTransit: quantity.mul(effect.inTransit),
    onHand: quantity.mul(effect.onHand),
    reserved: quantity.mul(effect.reserved),
  }
  // Free = on hand − reserved: what may leave the warehouse or be reserved, so reserved goods never go elsewhere.
  const checkedFigures = [
    { name: "available", before: before.available, delta: delta.available },
    { name: "committed", before: before.committed, delta: delta.committed },
    { name: "in transit", before: before.inTransit, delta: delta.inTransit },
    { name: `reserved in ${warehouseName}`, before: before.reserved, delta: delta.reserved },
    { name: `free in ${warehouseName} (on hand − reserved)`, before: before.onHand.sub(before.reserved), delta: delta.onHand.sub(delta.reserved) },
  ]
  const shortfalls: StockShortfall[] = checkedFigures
    .filter((figure) => figure.before.add(figure.delta).isNegative())
    .map((figure) => ({ productId: product.id, sku: product.sku, figure: figure.name, has: figure.before.toNumber(), needed: figure.delta.neg().toNumber() }))
  return { productId: product.id, before, delta, hasLevel: level !== undefined, shortfalls }
}

/**
 * Writes one product's new figures: the warehouse first, then the product, because changing the product's figures sends
 * the live stock event (migration 20261204190000_stock_transfers), which reads on hand and reserved per warehouse as
 * they are at that moment.
 */
async function writeFigures(tx: Tx, warehouseId: number | null, { productId, delta, hasLevel }: PlannedMovement, actorId: string | null, now: Date) {
  // Not an upsert: Postgres checks StockLevel's CHECKs on the row an INSERT … ON CONFLICT would insert, so taking
  // stock out of an existing row would fail. A new row only ever receives (a shortfall was refused before).
  if (warehouseId !== null && hasLevel) {
    await tx.stockLevel.update({
      where: { productId_warehouseId: { productId, warehouseId } },
      data: { onHand: { increment: delta.onHand }, reserved: { increment: delta.reserved }, modifiedBy: actorId, modifiedAt: now },
    })
  } else if (warehouseId !== null) {
    await tx.stockLevel.create({ data: { productId, warehouseId, onHand: delta.onHand, createdBy: actorId } })
  }
  // Every kind changes at least one of these, so the stock version and the live event always follow.
  await tx.product.update({
    where: { id: productId },
    data: {
      stockAvailable: { increment: delta.available },
      stockCommitted: { increment: delta.committed },
      stockInTransit: { increment: delta.inTransit },
    },
  })
}

/**
 * Applies one kind of movement to each product, in the caller's transaction, and records a StockMovement each.
 * Products are locked, then every figure is checked: if any would go below zero, or on hand in the warehouse below what
 * is reserved there, nothing is changed (409 NOT_ENOUGH_STOCK). So no movement takes stock that is on a transfer. Zero
 * quantities are skipped. A fraction of a product that isn't sold in fractions is refused, whichever document let it
 * through.
 */
async function move(
  tx: Tx,
  kind: keyof typeof effects,
  warehouseId: number | null,
  changes: readonly StockChange[],
  source: StockMovementSource,
  actor: Actor | null, // null: an import from the old system, made by no user
) {
  const moved = changes.map(({ productId, quantity }) => ({ productId, quantity: new Prisma.Decimal(quantity) })).filter((change) => !change.quantity.isZero())
  if (moved.length === 0) return
  if (kind !== "adjusted" && moved.some((change) => change.quantity.isNegative())) throw new Error(`A ${kind} movement takes positive quantities`)
  const ids = [...new Set(moved.map((change) => change.productId))]
  if (ids.length !== moved.length) throw new Error("A product is listed twice in one stock movement")

  const products = await lockProductFigures(tx, ids)
  const missingId = ids.find((id) => !products.some((product) => product.id === id))
  if (missingId) throw new NotFoundError("Product", missingId)
  const levels =
    warehouseId === null
      ? []
      : await tx.stockLevel.findMany({ where: { warehouseId, productId: { in: ids } }, select: { productId: true, onHand: true, reserved: true } })
  const warehouse = warehouseId === null ? null : await tx.warehouse.findUniqueOrThrow({ where: { id: warehouseId }, select: { name: true } })

  const effect = effects[kind]
  const planned = products.map((product) => {
    const { quantity } = moved.find((change) => change.productId === product.id)!
    assertQuantityFits(product, quantity)
    const level = levels.find((warehouseLevel) => warehouseLevel.productId === product.id)
    return planMovement(product, quantity, level, effect, warehouse?.name ?? "no warehouse")
  })
  const shortfalls = planned.flatMap((movement) => movement.shortfalls)
  if (shortfalls.length > 0) throw new NotEnoughStockError(shortfalls)

  const now = new Date()
  const createdBy = actor?.id ?? null
  const shown = shownFigure(effect)
  const movements: Prisma.StockMovementCreateManyInput[] = []
  for (const movement of planned) {
    await writeFigures(tx, warehouseId, movement, createdBy, now)
    const { productId, before, delta } = movement
    movements.push({ ...source, kind, warehouseId, productId, quantity: delta[shown], balanceAfter: before[shown].add(delta[shown]), createdBy })
  }
  await tx.stockMovement.createMany({ data: movements })
}

/** A product read with `stockLevels: stockLevelsOnHand`, with them as `stockOnHand` (modules/warehouse/stock/stock.schema.ts). */
export function withStockOnHand<T extends { stockLevels: { warehouseId: number; onHand: Prisma.Decimal; reserved: Prisma.Decimal }[] }>({ stockLevels, ...product }: T) {
  return { ...product, stockOnHand: stockLevels }
}

/** Current stock of every active product: what a client loads to catch up on changes it may have missed. */
export async function listStockLevels() {
  const products = await db.product.findMany({
    where: { isDeleted: false },
    select: { id: true, stockAvailable: true, stockCommitted: true, stockInTransit: true, stockLevels: stockLevelsOnHand, stockVersion: true },
    orderBy: { id: "asc" },
  })
  return products.map(withStockOnHand)
}

/** A product's stock movements, newest first. */
export function listStockMovements({ productId, ...page }: ListStockMovementsQuery) {
  const where = { productId, isDeleted: false }
  return paginate(
    page,
    (args) =>
      db.stockMovement.findMany({
        where,
        select: {
          id: true,
          kind: true,
          warehouseId: true,
          quantity: true,
          balanceAfter: true,
          reference: true,
          remarks: true,
          invoiceId: true,
          goodsReceivedNoteId: true,
          stockTransferId: true,
          creditNoteId: true,
          creator: { select: { id: true, name: true } },
          createdAt: true,
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        ...args,
      }),
    () => db.stockMovement.count({ where }),
  )
}

/**
 * The products whose figures break the rule of the stock model (§3): available isn't on hand − committed − reserved,
 * in transit isn't what open transfer lines have sent and not received, or more units are recorded with the company than
 * its stock. Empty when stock is right. `productIds` limits the check to those products.
 */
export async function checkStock(productIds?: readonly string[], reader: Tx | typeof db = db): Promise<StockProblem[]> {
  const productFilter = productIds?.length ? Prisma.sql`AND p.id IN (${Prisma.join(productIds)})` : Prisma.empty
  const figures = await reader.$queryRaw<
    { productId: string; sku: string; available: Prisma.Decimal; committed: Prisma.Decimal; inTransit: Prisma.Decimal; onHand: Prisma.Decimal; reserved: Prisma.Decimal; travelling: Prisma.Decimal }[]
  >`
    SELECT p.id AS "productId", p.sku, p."stockAvailable" AS available, p."stockCommitted" AS committed,
           p."stockInTransit" AS "inTransit", COALESCE(o."onHand", 0) AS "onHand", COALESCE(o.reserved, 0) AS reserved,
           COALESCE(t.travelling, 0) AS travelling
    FROM "Product" p
    LEFT JOIN (SELECT "productId", SUM("onHand") AS "onHand", SUM(reserved) AS reserved FROM "StockLevel" GROUP BY "productId") o
      ON o."productId" = p.id
    LEFT JOIN (
      SELECT "productId", SUM("sentQuantity" - "receivedQuantity") AS travelling FROM "StockTransferItem" WHERE NOT "isDeleted" GROUP BY "productId"
    ) t ON t."productId" = p.id
    WHERE (p."stockAvailable" <> COALESCE(o."onHand", 0) - p."stockCommitted" - COALESCE(o.reserved, 0)
       OR p."stockInTransit" <> COALESCE(t.travelling, 0)) ${productFilter}
    ORDER BY p.id`
  // A product can't have more units with the company than stock (on hand anywhere and in transit): units carry no
  // reliable warehouse, so this is counted per product (docs/plans/serial-numbers.md §C).
  const crowded = await reader.$queryRaw<{ productId: string; sku: string; units: number; stock: Prisma.Decimal }[]>`
    SELECT p.id AS "productId", p.sku, u.units::int AS units, COALESCE(o."onHand", 0) + p."stockInTransit" AS stock
    FROM "Product" p
    JOIN (SELECT "productId", COUNT(*) AS units FROM "SerialItem" WHERE "warehouseId" IS NOT NULL AND NOT "isDeleted" GROUP BY "productId") u
      ON u."productId" = p.id
    LEFT JOIN (SELECT "productId", SUM("onHand") AS "onHand" FROM "StockLevel" GROUP BY "productId") o ON o."productId" = p.id
    WHERE u.units > COALESCE(o."onHand", 0) + p."stockInTransit" ${productFilter}
    ORDER BY p.id`
  return [
    ...figures.map(({ productId, sku, available, committed, inTransit, onHand, reserved, travelling }) => ({
      productId,
      sku,
      problem:
        !inTransit.eq(travelling)
          ? `${inTransit} in transit, but stock transfers have ${travelling} sent and not received`
          : `${available} available, but ${onHand} on hand − ${committed} committed − ${reserved} reserved = ${onHand.sub(committed).sub(reserved)}`,
    })),
    ...crowded.map(({ productId, sku, units, stock }) => ({
      productId,
      sku,
      problem: `${units} units recorded with the company, but only ${stock} in stock (on hand and in transit)`,
    })),
  ]
}

/**
 * Locks the products' rows up front, in id order, before a change that moves them in several steps (per warehouse, or
 * per invoice): each movement locks only its own products, so two documents moving the same products could otherwise
 * lock them in opposite orders and deadlock.
 */
export async function lockProducts(tx: Tx, productIds: readonly string[]) {
  const ids = [...new Set(productIds)].toSorted()
  if (ids.length > 0) await tx.$queryRaw`SELECT id FROM "Product" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`
}

/** Goods arrived in a warehouse (a GRN delivery or its serials): on hand and available go up. */
export const receive = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "received", warehouseId, changes, source, actor)

/**
 * A GRN delivery already in stock is edited down or moved to another warehouse: on hand and available go down, recorded
 * as an adjustment on the GRN (the GRN's own checks ran first: the goods are still free there).
 */
export const takeBackReceived = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "adjusted", warehouseId, changes.map((change) => ({ ...change, quantity: new Prisma.Decimal(change.quantity).neg() })), source, actor)

/** An invoice is finalized, or a part is added to a repair: no longer available, but still on the shelf until issued. */
export const commit = (tx: Tx, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "committed", null, changes, source, actor)

/** A finalized invoice is cancelled before its delivery note was issued, or a repair's part is taken off: available again. */
export const release = (tx: Tx, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "released", null, changes, source, actor)

/** A delivery note is issued, or a repair completed: the committed goods leave the warehouse. */
export const issue = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "issued", warehouseId, changes, source, actor)

/**
 * Issued goods come back: a finalized invoice is cancelled after its delivery note was issued (into that warehouse), or a
 * credit note for returned goods is approved (into the warehouse it names).
 */
export const returnIssued = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "returned", warehouseId, changes, source, actor)

/** A completed repair is reopened or cancelled: the parts it used come back into that warehouse, still held for it. */
export const unissue = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "unissued", warehouseId, changes, source, actor)

/** A stock adjustment: a signed quantity added to on hand in the warehouse, and to available. */
export const adjust = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "adjusted", warehouseId, changes, source, actor)

/** Stock moved over from the old system (scripts/import-old-*.ts): on hand and available go up, with no user and no document. */
export const importStock = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource) =>
  move(tx, "imported", warehouseId, changes, source, null)

/**
 * An open delivery's goods, or the parts of a repair in progress, moved over from the old system: held as commit() holds
 * them, with no user. Their goods must be on hand first (importStock), so the old stock plus what is still held.
 */
export const commitImported = (tx: Tx, changes: readonly StockChange[], source: StockMovementSource) =>
  move(tx, "committed", null, changes, source, null)

/** A stock transfer is made, edited up or resubmitted: its goods are reserved in the source and no longer available. */
export const reserve = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "reserved", warehouseId, changes, source, actor)

/** A stock transfer is edited down, rejected or cancelled: its reserved goods are available again. */
export const unreserve = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "unreserved", warehouseId, changes, source, actor)

/** A transfer line that moves an invoice's stock is made: committed goods become reserved in the source (available unchanged). */
export const reserveForInvoice = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "reservedForInvoice", warehouseId, changes, source, actor)

/** That line is edited down, rejected or cancelled: its reserved goods are committed to the invoice again. */
export const unreserveForInvoice = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "unreservedForInvoice", warehouseId, changes, source, actor)

/** A stock transfer shipment: reserved goods leave the source and are in transit. */
export const send = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "sent", warehouseId, changes, source, actor)

/** A stock transfer receipt: goods in transit arrive in the destination and are available there. */
export const receiveTransfer = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "transferReceived", warehouseId, changes, source, actor)

/** A receipt of a line that moves an invoice's stock: the goods arrive in the destination, committed to the invoice again. */
export const receiveForInvoice = (tx: Tx, warehouseId: number, changes: readonly StockChange[], source: StockMovementSource, actor: Actor) =>
  move(tx, "receivedForInvoice", warehouseId, changes, source, actor)
