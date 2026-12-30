import { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { NotFoundError } from "#http/errors.js"
import { paginate } from "#http/pagination.js"
import type { Actor } from "#security/auth.plugin.js"
import { SerialNumbersTakenError } from "./serial-items.errors.js"
import type { ListSerialItemsQuery, UpdateSerialItemBody } from "./serial-items.schema.js"
import { assertActiveAccessories, assertSerialsFree, usedSerials } from "./serial-items.service.units.js"

// The Serial numbers screen: find units, see one with its history, correct a typo, and the stock check. What documents
// do with units (register, sell, use, remove) is in serial-items.service.units.ts (docs/plans/serial-numbers.md §C).

const person = { select: { id: true, name: true } } as const

const summarySelect = {
  id: true,
  serialNumber: true,
  palletNumber: true,
  status: true,
  warehouseId: true,
  productId: true,
  product: { select: { id: true, sku: true, title: true } },
  invoiceId: true,
  invoice: { select: { id: true, invoiceNumber: true } },
  accessories: {
    where: { isDeleted: false },
    select: { serialNumber: true, accessory: { select: { id: true, name: true } } },
    orderBy: { id: "asc" },
  },
  // A live pick on a draft (a finalized invoice's picks stay, but its units are sold); at most one.
  invoicePicks: {
    where: { releasedAt: null, isDeleted: false, invoice: { status: "draft" } },
    select: { invoice: { select: { id: true, draftNumber: true } } },
    take: 1,
  },
  createdAt: true,
} satisfies Prisma.SerialItemSelect

const detailSelect = {
  ...summarySelect,
  goodsReceivedNoteDeliveryId: true,
  // The detail's invoice also has its customer.
  invoice: {
    select: { id: true, invoiceNumber: true, finalizedAt: true, customer: { select: { id: true, code: true, name: true } } },
  },
  movements: {
    where: { isDeleted: false },
    select: {
      id: true,
      fromStatus: true,
      toStatus: true,
      goodsReceivedNoteDeliveryId: true,
      invoice: { select: { id: true, invoiceNumber: true } },
      remarks: true,
      creator: person,
      createdAt: true,
    },
    orderBy: { id: "asc" },
  },
  creator: person,
  modifiedAt: true,
} satisfies Prisma.SerialItemSelect

/** A unit read with `invoicePicks`, with the draft it is scanned on as `pickedOn` (serial-items.schema.ts). */
function withPickedOn<T extends { invoicePicks: { invoice: { id: number; draftNumber: string } }[] }>({ invoicePicks, ...unit }: T) {
  return { ...unit, pickedOn: invoicePicks[0]?.invoice ?? null }
}

/** What a correction changes, in words, for the unit's history. */
function describeCorrections(
  before: { serialNumber: string; palletNumber: string | null; accessories: { serialNumber: string }[] },
  corrections: UpdateSerialItemBody,
) {
  const changes: string[] = []
  if (corrections.serialNumber !== undefined && corrections.serialNumber !== before.serialNumber) {
    changes.push(`Serial corrected: ${before.serialNumber} → ${corrections.serialNumber}`)
  }
  if (corrections.palletNumber !== undefined && corrections.palletNumber !== before.palletNumber) {
    changes.push(`Pallet: ${before.palletNumber ?? "—"} → ${corrections.palletNumber ?? "—"}`)
  }
  if (corrections.accessories) {
    const oldSerials = before.accessories.map((accessory) => accessory.serialNumber).join(", ") || "—"
    const newSerials = corrections.accessories.map((accessory) => accessory.serialNumber).join(", ") || "—"
    if (oldSerials !== newSerials) changes.push(`Accessories: ${oldSerials} → ${newSerials}`)
  }
  return changes
}

export function listSerialItems({ search, productId, status, warehouseId, ...page }: ListSerialItemsQuery) {
  const contains = search && { contains: search, mode: "insensitive" as const }
  const where: Prisma.SerialItemWhereInput = {
    isDeleted: false,
    ...(productId && { productId }),
    ...(status && { status }),
    ...(warehouseId && { warehouseId }),
    ...(contains && {
      OR: [
        { serialNumber: contains },
        { palletNumber: contains },
        { accessories: { some: { serialNumber: contains, isDeleted: false } } },
      ],
    }),
  }
  return paginate(
    page,
    async (args) => (await db.serialItem.findMany({ where, select: summarySelect, orderBy: { id: "desc" }, ...args })).map(withPickedOn),
    () => db.serialItem.count({ where }),
  )
}

export async function getSerialItem(id: number) {
  const unit = await db.serialItem.findFirst({ where: { id, isDeleted: false }, select: detailSelect })
  if (!unit) throw new NotFoundError("Serial item", String(id))
  return withPickedOn(unit)
}

/** For each serial, in order: new, repeated earlier in the list, or already used (by a unit or an accessory). */
export async function checkSerialNumbers(serialNumbers: string[]) {
  const used = await usedSerials(db, serialNumbers)
  const seen = new Set<string>()
  return serialNumbers.map((serialNumber) => {
    const key = serialNumber.toUpperCase()
    const existing = used.get(key) ?? null
    const resultIfUnused = seen.has(key) ? "repeated" : "new"
    seen.add(key)
    return { serialNumber, result: existing ? "exists" : resultIfUnused, existing } as const
  })
}

/**
 * With `productId`, that product's figures. Without, the serial-tracked products whose stock isn't all units with a
 * serial number: withoutSerial above 0 is normal (that stock gets its serials when sold), below 0 is data from before
 * the rule. withoutSerial is stockWithoutSerial (serial-items.service.units.ts), worked out here in one query for every product.
 */
export async function listStockWithoutSerials(productId?: string) {
  const productFilter = productId === undefined ? Prisma.sql`p."trackingType" = 'serial'` : Prisma.sql`p.id = ${productId}`
  const products = await db.$queryRaw<{ productId: string; sku: string; title: string; stock: Prisma.Decimal; committed: Prisma.Decimal; unitsInStock: number }[]>`
    SELECT p.id AS "productId", p.sku, p.title,
      COALESCE(levels."onHand", 0) + p."stockInTransit" AS stock,
      p."stockCommitted" AS committed,
      COALESCE(units.count, 0)::int AS "unitsInStock"
    FROM "Product" p
    LEFT JOIN (SELECT "productId", SUM("onHand") AS "onHand" FROM "StockLevel" GROUP BY "productId") levels ON levels."productId" = p.id
    LEFT JOIN (
      SELECT s."productId", COUNT(*) AS count FROM "SerialItem" s
      WHERE s.status = 'inStock' AND NOT s."isDeleted"
        AND NOT EXISTS (SELECT 1 FROM "RepairSerialItem" r WHERE r."serialItemId" = s.id AND r."releasedAt" IS NULL AND NOT r."isDeleted")
      GROUP BY s."productId"
    ) units ON units."productId" = p.id
    WHERE NOT p."isDeleted" AND ${productFilter}`
  return products
    .map((product) => ({ ...product, withoutSerial: product.stock.sub(product.committed).sub(product.unitsInStock) }))
    .filter((product) => productId !== undefined || !product.withoutSerial.isZero())
    .toSorted((a, b) => b.withoutSerial.abs().comparedTo(a.withoutSerial.abs()))
}

/** Corrects a unit's serial, pallet or accessory serials (a typo), recorded as a movement. */
export async function updateSerialItem(id: number, corrections: UpdateSerialItemBody, actor: Actor) {
  const { serialNumber, palletNumber, accessories } = corrections
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM "SerialItem" WHERE id = ${id} FOR UPDATE`
    const before = await tx.serialItem.findFirst({
      where: { id, isDeleted: false },
      select: { serialNumber: true, palletNumber: true, status: true, accessories: { where: { isDeleted: false }, select: { id: true, serialNumber: true } } },
    })
    if (!before) throw new NotFoundError("Serial item", String(id))

    assertOwnSerialsDiffer(before, corrections)
    const newSerials = [
      ...(serialNumber !== undefined && serialNumber !== before.serialNumber ? [serialNumber] : []),
      ...(accessories ?? []).map((accessory) => accessory.serialNumber),
    ]
    await assertSerialsFree(tx, newSerials, { serialItemId: id })
    if (accessories) await assertActiveAccessories(tx, accessories)

    const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
    await tx.serialItem.update({ where: { id }, data: { serialNumber, palletNumber, ...modified } })
    if (accessories) {
      await tx.serialItemAccessory.updateMany({ where: { serialItemId: id, isDeleted: false }, data: { isDeleted: true, ...modified } })
      await tx.serialItemAccessory.createMany({ data: accessories.map((accessory) => ({ serialItemId: id, ...accessory, createdBy: actor.id })) })
    }
    const changes = describeCorrections(before, corrections)
    if (changes.length > 0) {
      await tx.serialItemMovement.create({
        data: { serialItemId: id, fromStatus: before.status, toStatus: before.status, remarks: changes.join("; "), createdBy: actor.id },
      })
    }
  })
  return getSerialItem(id)
}

/** assertSerialsFree leaves a unit's own serials out, so the unit and its accessories are compared here, as they will be saved. */
function assertOwnSerialsDiffer(before: { serialNumber: string; accessories: { serialNumber: string }[] }, corrections: UpdateSerialItemBody) {
  // An edit of only the pallet still saves on a unit that has the same serial twice from before this rule.
  if (corrections.serialNumber === undefined && !corrections.accessories) return
  const unitSerial = corrections.serialNumber ?? before.serialNumber
  const accessories = corrections.accessories ?? before.accessories
  if (accessories.some((accessory) => accessory.serialNumber.toUpperCase() === unitSerial.toUpperCase())) {
    throw new SerialNumbersTakenError([unitSerial])
  }
}
