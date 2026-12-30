import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, ConflictError, NotFoundError } from "#http/errors.js"
import type { Actor } from "#security/auth.plugin.js"
import type {
  CreateAccessoryBody,
  ListAccessoriesQuery,
  SetProductAccessoriesBody,
  UpdateAccessoryBody,
} from "./accessories.schema.js"

// The list of things that can come in a product's box with their own serial (Admin), what comes with each product
// (ProductAccessory), and, in modules/warehouse/serial-items, the serials of a unit's accessories.

const accessoryInclude = { product: { select: { id: true, sku: true, title: true } } } satisfies Prisma.AccessoryInclude

const productAccessorySelect = {
  accessoryId: true,
  quantity: true,
  accessory: { select: { id: true, name: true, isDeleted: true } },
} satisfies Prisma.ProductAccessorySelect

export function listAccessories({ includeDeleted }: ListAccessoriesQuery) {
  return db.accessory.findMany({ where: includeDeleted ? {} : { isDeleted: false }, include: accessoryInclude, orderBy: { name: "asc" } })
}

export async function getAccessory(id: string) {
  const accessory = await db.accessory.findUnique({ where: { id }, include: accessoryInclude })
  if (!accessory) throw new NotFoundError("Accessory", id)
  return accessory
}

/** What comes with every unit of the product. */
export async function listProductAccessories(productId: string) {
  await assertProductExists(productId)
  return db.productAccessory.findMany({
    where: { productId, isDeleted: false },
    select: productAccessorySelect,
    orderBy: { accessory: { name: "asc" } },
  })
}

// Duplicate name → P2002 → 409 (platform/http/error-handler.plugin.ts).
export async function createAccessory(body: CreateAccessoryBody, actor: Actor) {
  if (body.productId) await assertProductExists(body.productId)
  return db.accessory.create({ data: { ...body, createdBy: actor.id }, include: accessoryInclude })
}

// Unknown id → P2025 → 404.
export async function updateAccessory(id: string, body: UpdateAccessoryBody, actor: Actor) {
  if (body.productId) await assertProductExists(body.productId)
  if (body.isDeleted === true) {
    const productsWithIt = await db.productAccessory.count({ where: { accessoryId: id, isDeleted: false } })
    if (productsWithIt > 0) throw new ConflictError(`Accessory ${id} comes with ${productsWithIt} product(s); take it off them first`)
  }
  return db.accessory.update({ where: { id }, data: { ...body, modifiedBy: actor.id, modifiedAt: new Date() }, include: accessoryInclude })
}

/** Replaces the product's list: the old rows are soft-deleted, as lines are on documents. */
export async function setProductAccessories(productId: string, { items }: SetProductAccessoriesBody, actor: Actor) {
  await assertProductExists(productId)
  const accessoryIds = items.map((item) => item.accessoryId)
  const activeAccessories = await db.accessory.findMany({ where: { id: { in: accessoryIds }, isDeleted: false }, select: { id: true } })
  const unavailableIds = accessoryIds.filter((id) => !activeAccessories.some((accessory) => accessory.id === id))
  if (unavailableIds.length > 0) throw new BadRequestError(`Accessories don't exist or are deleted: ${unavailableIds.join(", ")}`)

  const now = new Date()
  await db.$transaction([
    db.productAccessory.updateMany({
      where: { productId, isDeleted: false },
      data: { isDeleted: true, modifiedBy: actor.id, modifiedAt: now },
    }),
    db.productAccessory.createMany({ data: items.map((item) => ({ productId, ...item, createdBy: actor.id })) }),
  ])
  return listProductAccessories(productId)
}

/** A soft delete, so the serials recorded against it keep their name. `PATCH { isDeleted: false }` restores it. */
export async function deleteAccessory(id: string, actor: Actor) {
  await updateAccessory(id, { isDeleted: true }, actor)
}

async function assertProductExists(id: string) {
  const product = await db.product.findUnique({ where: { id }, select: { id: true } })
  if (!product) throw new NotFoundError("Product", id)
}
