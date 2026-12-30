import { isDeepStrictEqual } from "node:util"
import type { Prisma } from "#generated/prisma/client.js"
import { env } from "#config/env.js"
import { db } from "#core/db.js"
import { logger } from "#core/logger.js"
import { NO_QUANTITY } from "#money/quantities.js"
import { entriesChangedSince, entriesWithSkus, type ContentfulEntry } from "./product-sync.contentful.js"
import { SyncRunningError } from "./product-sync.errors.js"
import { toProductSyncRow, type ProductSyncRow, type SyncValues } from "./product-sync.row.js"
import { skuKey, toCmsProduct, type Entry } from "./product-sync.rules.cms-product.js"
import { compare, type ErpProduct } from "./product-sync.rules.compare.js"
import { warningsFor } from "./product-sync.rules.warnings.js"

// Finds what changed in Contentful and writes one pending ProductSync row per product that differs from the ERP. It
// never changes a product: that is product-sync.service.sync.ts.

/** `deciding` is the entry the SKU goes by: its product entry, or its replacement entry when it has no product entry. */
type EntriesOfSku = { sku: string; deciding: ContentfulEntry; product?: ContentfulEntry; replacement?: ContentfulEntry }

type ErpProductWithCategory = Prisma.ProductGetPayload<{ include: { category: { select: { name: true } } } }>

type ErpProducts = Awaited<ReturnType<typeof loadErpProducts>>

type NewChange = NonNullable<ReturnType<typeof changeFor>>

const log = logger.child({ module: "product-sync" })
let isRunning = false

const toEntry = (entry: ContentfulEntry | undefined): Entry | null => (entry ? { id: entry.sys.id, fields: entry.fields } : null)

function toErpProduct(p: ErpProductWithCategory): ErpProduct {
  return {
    sku: p.sku,
    title: p.title,
    description: p.description,
    category: p.category.name,
    manufacturer: p.manufacturer,
    countryOfOrigin: p.countryOfOrigin,
    imageUrl: p.imageUrl,
    documentUrl: p.documentUrl,
    isDeleted: p.isDeleted,
    brand: p.brand,
    modelNumber: p.modelNumber,
    warrantyText: p.warrantyText,
    forSale: p.forSale,
    discontinued: p.discontinued,
  }
}

function skuOf(entry: ContentfulEntry): string | null {
  const sku = entry.fields.sku
  return typeof sku === "string" && sku.trim() ? sku.trim() : null
}

async function findAndRecordChanges(full: boolean) {
  const checkStartedAt = new Date()
  const lastSynced = await lastSyncedUpdate()
  const { entriesBySku, assetUrls } = await readChangedProducts(full ? null : lastSynced)
  const erp = await loadErpProducts(entriesBySku)
  let found = 0
  for (const [key, entries] of entriesBySku) {
    const change = changeFor(key, entries, erp, assetUrls, lastSynced === null)
    if (await recordChange(key, change, checkStartedAt)) found++
  }
  return found
}

/** The newest Contentful update the ERP has synced; null when nothing has been synced yet. */
async function lastSyncedUpdate() {
  const { _max } = await db.product.aggregate({ _max: { cmsUpdatedAt: true } })
  return _max.cmsUpdatedAt
}

/**
 * Both entries of every SKU that changed. A SKU can have a product and a replacement product entry, and its values come
 * from both, so when only one changed the other is read too.
 */
async function readChangedProducts(since: Date | null) {
  let products = await entriesChangedSince(env.CONTENTFUL_PRODUCT_TYPE, since)
  let replacements = await entriesChangedSince(env.CONTENTFUL_REPLACEMENT_PRODUCT_TYPE, since)
  if (since) {
    const skus = [...new Set([...products.entries, ...replacements.entries].map(skuOf).filter((sku) => sku !== null))]
    products = await entriesWithSkus(env.CONTENTFUL_PRODUCT_TYPE, skus)
    replacements = await entriesWithSkus(env.CONTENTFUL_REPLACEMENT_PRODUCT_TYPE, skus)
  }
  const assetUrls = new Map([...products.assetUrls, ...replacements.assetUrls])
  return { entriesBySku: groupBySku(products.entries, replacements.entries), assetUrls }
}

/** Products first, so a SKU with both entries goes by its product entry. */
function groupBySku(products: ContentfulEntry[], replacements: ContentfulEntry[]) {
  const entriesBySku = new Map<string, EntriesOfSku>()
  const entriesOf = (entry: ContentfulEntry, sku: string) => {
    const ofSku = entriesBySku.get(skuKey(sku)) ?? { sku, deciding: entry }
    entriesBySku.set(skuKey(sku), ofSku)
    return ofSku
  }
  for (const entry of products) {
    const sku = skuOf(entry)
    if (sku) entriesOf(entry, sku).product ??= entry
  }
  for (const entry of replacements) {
    const sku = skuOf(entry)
    if (sku) entriesOf(entry, sku).replacement ??= entry
  }
  return entriesBySku
}

/** The ERP products of these SKUs or entries, their stock, and the category names the ERP has. */
async function loadErpProducts(entriesBySku: Map<string, EntriesOfSku>) {
  const entryIds = [...entriesBySku.values()].flatMap(({ product, replacement }) => [product?.sys.id, replacement?.sys.id]).filter((id) => id !== undefined)
  const products = await db.product.findMany({
    where: { OR: [{ contentfulEntryId: { in: entryIds } }, { sku: { in: [...entriesBySku.keys()], mode: "insensitive" } }] },
    include: { category: { select: { name: true } } },
  })
  const onHand = await db.stockLevel.groupBy({ by: ["productId"], where: { productId: { in: products.map((p) => p.id) } }, _sum: { onHand: true } })
  const onHandById = new Map(onHand.map((s) => [s.productId, s._sum.onHand ?? NO_QUANTITY]))
  const categories = await db.category.findMany({ where: { isDeleted: false }, select: { name: true } })
  const byEntryId = new Map<string, ErpProductWithCategory>()
  for (const p of products) if (p.contentfulEntryId) byEntryId.set(p.contentfulEntryId, p)
  return {
    byEntryId,
    bySku: new Map(products.map((p) => [skuKey(p.sku), p])),
    stockOf: (p: ErpProductWithCategory) => (onHandById.get(p.id) ?? NO_QUANTITY).add(p.stockInTransit).toNumber(),
    categoryNames: new Set(categories.map((c) => c.name.toLowerCase())),
  }
}

/** The change this SKU brings, or null when Contentful and the ERP agree. */
function changeFor(key: string, entries: EntriesOfSku, erp: ErpProducts, assetUrls: Map<string, string>, firstRun: boolean) {
  const { sku, deciding } = entries
  const cms = toCmsProduct(sku, toEntry(entries.product), toEntry(entries.replacement), (id) => assetUrls.get(id) ?? null)
  // Matched by entry first: an entry whose product has another SKU had its SKU changed in Contentful.
  const product = erp.byEntryId.get(deciding.sys.id) ?? erp.bySku.get(key)
  const difference = compare(cms, product ? toErpProduct(product) : null)
  if (!difference) return null

  const skuChanged = product && skuKey(product.sku) !== key
  const warnings = warningsFor(difference.kind, difference.changes, cms, {
    skuMovedFrom: skuChanged ? product.sku : undefined,
    erpSku: product?.sku,
    newCategory: !!cms.category && !erp.categoryNames.has(cms.category.toLowerCase()),
    firstRun,
    stock: product ? erp.stockOf(product) : 0,
  })
  const updatedAts = [entries.product, entries.replacement].map((entry) => entry?.sys.updatedAt ?? "")
  const values: SyncValues = { ...cms, cmsUpdatedAt: updatedAts.sort().at(-1) ?? "" }
  return {
    sku,
    productId: product?.id ?? null,
    contentfulEntryId: deciding.sys.id,
    kind: difference.kind,
    changes: difference.changes,
    values,
    warnings,
  }
}

/**
 * Writes the change as the SKU's pending one, superseding the one pending before. A pending change that would sync the
 * same is kept, so its 24 hours keep running. Returns whether a new row was written.
 */
async function recordChange(key: string, change: NewChange | null, checkStartedAt: Date): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const ofSku = { sku: { equals: key, mode: "insensitive" } } as const
    // What this check read is older than a sync made meanwhile (e.g. it read the product as missing and would open a
    // create). syncedAt and checkStartedAt are both the app's clock.
    const syncedMeanwhile = await tx.productSync.findFirst({ where: { ...ofSku, status: { in: ["synced", "autoSynced"] }, syncedAt: { gt: checkStartedAt } } })
    if (syncedMeanwhile) return false

    const pending = await tx.productSync.findFirst({ where: { ...ofSku, status: "pending" } })
    if (pending && change && syncsTheSame(toProductSyncRow(pending), change)) return false
    if (pending) await tx.productSync.update({ where: { id: pending.id }, data: { status: "superseded", modifiedAt: new Date() } })
    if (!change) return false
    const json = (value: unknown) => value as Prisma.InputJsonValue
    // createdAt from the app's clock: the 24-hour rule compares it with that clock.
    await tx.productSync.create({
      data: { ...change, changes: json(change.changes), values: json(change.values), warnings: json(change.warnings), createdAt: new Date() },
    })
    return true
  })
}

/** Stored JSON comes back with its keys reordered, so values are compared, not text. */
function syncsTheSame(pending: ProductSyncRow, change: NewChange) {
  const stored = { kind: pending.kind, changes: pending.changes, warnings: pending.warnings }
  const next: unknown = JSON.parse(JSON.stringify({ kind: change.kind, changes: change.changes, warnings: change.warnings }))
  return isDeepStrictEqual(stored, next)
}

/**
 * Reads the entries changed since the last synced change (every entry the first time, or with `full`) and records the
 * changes they bring. Returns how many new changes it found. 409 SYNC_RUNNING while another check runs.
 */
export async function findChanges({ full = false } = {}): Promise<{ found: number }> {
  if (isRunning) throw new SyncRunningError()
  isRunning = true
  try {
    const found = await findAndRecordChanges(full)
    log.info({ full, found }, "checked Contentful for product changes")
    return { found }
  } finally {
    isRunning = false
  }
}
