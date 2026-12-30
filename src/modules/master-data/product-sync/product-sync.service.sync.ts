import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { logger } from "#core/logger.js"
import { NotFoundError } from "#http/errors.js"
import { assertNoStock, assertOwnCategoryActive, recordMovements } from "#modules/master-data/products/products.service.js"
import type { Actor } from "#security/auth.plugin.js"
import { EntryLinkedError, SkuExistsError, SyncChangeBlockedError, SyncChangeClosedError } from "./product-sync.errors.js"
import { toProductSyncRow, type ProductSyncRow } from "./product-sync.row.js"
import { warrantyMonths, type CmsProduct } from "./product-sync.rules.cms-product.js"
import { SYNCED_FIELDS } from "./product-sync.rules.compare.js"

// Syncs a pending change into its product: by a person (one, or Sync all), or automatically when nobody has after 24
// hours. `actor` null = automatic, recorded as the system user.

const log = logger.child({ module: "product-sync" })
const SYSTEM_USER_EMAIL = "system@gundapower.com"
const AUTO_SYNC_AFTER_MS = 24 * 60 * 60 * 1000

/** The fields copied as they are; the category is matched by name (categoryIdOf). */
const COPIED_FIELDS = SYNCED_FIELDS.filter((field) => field !== "category")

type CopiedField = (typeof COPIED_FIELDS)[number]

type ProductFields = Awaited<ReturnType<typeof productFieldsOf>>

const isBlocked = (change: ProductSyncRow) => change.warnings.some((w) => w.blocking)

/** An error's message, cut to fit `ProductSync.error`. */
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 2000)

async function systemUserId() {
  const user = await db.user.findUnique({ where: { email: SYSTEM_USER_EMAIL }, select: { id: true } })
  if (!user) log.warn(`${SYSTEM_USER_EMAIL} not found: automatic product syncs are recorded without a user`)
  return user?.id ?? null
}

async function lockPendingChange(tx: Prisma.TransactionClient, id: number) {
  await tx.$executeRaw`SELECT 1 FROM "ProductSync" WHERE id = ${id} FOR UPDATE`
  const savedChange = await tx.productSync.findUnique({ where: { id } })
  if (!savedChange) throw new NotFoundError("Product sync change", String(id))
  const change = toProductSyncRow(savedChange)
  if (change.status !== "pending") throw new SyncChangeClosedError(id, change.status)
  if (isBlocked(change)) throw new SyncChangeBlockedError(id, change.warnings.filter((w) => w.blocking).map((w) => w.message))
  return change
}

/** The new values of the fields the change lists, and the entry it came from. */
async function productFieldsOf(tx: Prisma.TransactionClient, change: ProductSyncRow, userId: string | null) {
  const changedFields = new Set(change.changes.map((c) => c.field))
  const copiedFields = COPIED_FIELDS.filter((field) => changedFields.has(field))
  const copied = Object.fromEntries(copiedFields.map((field) => [field, change.values[field]])) as Partial<Pick<CmsProduct, CopiedField>>
  // Contentful without a category leaves the product's own: every product needs one.
  const category = changedFields.has("category") ? change.values.category : null
  return {
    ...copied,
    contentfulEntryId: change.contentfulEntryId,
    cmsUpdatedAt: new Date(change.values.cmsUpdatedAt),
    categoryId: category === null ? undefined : await categoryIdOf(tx, category, userId),
  }
}

/** The category of that name (any case), created when the ERP doesn't have it. */
async function categoryIdOf(tx: Prisma.TransactionClient, name: string, createdBy: string | null) {
  const found = await tx.category.findFirst({ where: { name: { equals: name, mode: "insensitive" }, isDeleted: false }, select: { id: true } })
  return found?.id ?? (await tx.category.create({ data: { name, createdBy }, select: { id: true } })).id
}

async function createProduct(tx: Prisma.TransactionClient, change: ProductSyncRow, fields: ProductFields, userId: string | null) {
  const { sku, title, warrantyText } = change.values
  if (await tx.product.findFirst({ where: { sku: { equals: sku, mode: "insensitive" } }, select: { id: true } })) throw new SkuExistsError(sku)
  const created = await tx.product.create({
    data: {
      ...fields,
      sku,
      title,
      categoryId: fields.categoryId ?? (await categoryIdOf(tx, "Other", userId)),
      warrantyMonths: warrantyMonths(warrantyText) ?? 0,
      trackingType: "quantity",
      createdBy: userId,
      createdAt: new Date(),
    },
  })
  await recordMovements(tx, null, created, { id: userId }, "Created from Contentful")
  return created.id
}

async function updateProduct(tx: Prisma.TransactionClient, productId: string, fields: ProductFields, userId: string | null) {
  await tx.$executeRaw`SELECT 1 FROM "Product" WHERE id = ${productId} FOR UPDATE`
  const before = await tx.product.findUniqueOrThrow({ where: { id: productId } })
  if (fields.isDeleted === true && !before.isDeleted) await assertNoStock(tx, before)
  if (fields.isDeleted === false && before.isDeleted && !fields.categoryId) await assertOwnCategoryActive(tx, before)
  await tx.product.update({ where: { id: productId }, data: { ...fields, modifiedBy: userId, modifiedAt: new Date() } })
  return productId
}

/** Pending changes found over 24 hours ago that no warning blocks and that haven't failed automatically before. */
export async function changesDueForAutoSync(): Promise<number[]> {
  const pending = await db.productSync.findMany({
    where: { status: "pending", error: null, createdAt: { lt: new Date(Date.now() - AUTO_SYNC_AFTER_MS) } },
    orderBy: { id: "asc" },
  })
  return pending.map(toProductSyncRow).filter((c) => !isBlocked(c)).map((c) => c.id)
}

/**
 * Creates the product, or changes only the fields the change lists. 409 SYNC_CHANGE_BLOCKED while a warning blocks it,
 * 409 SYNC_CHANGE_CLOSED when it isn't pending, 409 PRODUCT_HAS_STOCK when it would delete a product holding stock, 409
 * PRODUCT_CATEGORY_DELETED when it would restore a product into a deleted category, 409 CONTENTFUL_ENTRY_LINKED when
 * another product has its entry.
 */
export async function syncChange(id: number, actor: Actor | null) {
  const userId = actor?.id ?? (await systemUserId())
  return db.$transaction(async (tx) => {
    const change = await lockPendingChange(tx, id)
    await assertEntryNotLinkedElsewhere(tx, change)
    const fields = await productFieldsOf(tx, change, userId)
    const productId =
      change.kind === "create" ? await createProduct(tx, change, fields, userId) : await updateProduct(tx, change.productId!, fields, userId)
    const synced = await tx.productSync.update({
      where: { id },
      data: { status: actor ? "synced" : "autoSynced", productId, syncedAt: new Date(), error: null, modifiedBy: userId, modifiedAt: new Date() },
    })
    return toProductSyncRow(synced)
  })
}

/** Sync all: every pending change no warning blocks, each on its own, oldest first. Says which failed and why. */
export async function syncAllChanges(actor: Actor) {
  const pending = (await db.productSync.findMany({ where: { status: "pending" }, orderBy: { id: "asc" } })).map(toProductSyncRow)
  const failed: { id: number; sku: string; message: string }[] = []
  let synced = 0
  for (const change of pending.filter((c) => !isBlocked(c))) {
    try {
      await syncChange(change.id, actor)
      synced++
    } catch (err) {
      failed.push({ id: change.id, sku: change.sku, message: errorMessage(err) })
    }
  }
  return { synced, failed }
}

/** Syncs every due change. One that fails (e.g. deleting a product that holds stock) keeps the reason and waits for a person. */
export async function autoSyncDueChanges() {
  let synced = 0
  for (const id of await changesDueForAutoSync()) {
    try {
      await syncChange(id, null)
      synced++
    } catch (err) {
      log.warn({ err, changeId: id }, "automatic product sync failed")
      await db.productSync.updateMany({ where: { id, status: "pending" }, data: { error: errorMessage(err), modifiedAt: new Date() } })
    }
  }
  if (synced) log.info({ synced }, "synced product changes automatically after 24 hours")
}

/** contentfulEntryId is unique: a second product linked to the same entry would fail as a database error. */
async function assertEntryNotLinkedElsewhere(tx: Prisma.TransactionClient, change: ProductSyncRow) {
  const linked = await tx.product.findFirst({ where: { contentfulEntryId: change.contentfulEntryId }, select: { id: true, sku: true } })
  if (linked && linked.id !== change.productId) throw new EntryLinkedError(change.sku, linked.sku)
}
