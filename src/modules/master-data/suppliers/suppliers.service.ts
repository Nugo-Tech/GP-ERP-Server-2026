import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { NotFoundError } from "#http/errors.js"
import { type SyncQuery, paginate, selectOf, syncWindow } from "#http/pagination.js"
import type { Actor } from "#security/auth.plugin.js"
import type { CreateSupplierBody, ListSuppliersQuery, UpdateSupplierBody } from "./suppliers.schema.js"
import { supplierRow } from "./suppliers.schema.js"

export function listSuppliers({ q, includeDeleted, ...page }: ListSuppliersQuery) {
  const where: Prisma.SupplierWhereInput = {
    ...(q && {
      OR: [
        { code: { contains: q, mode: "insensitive" } },
        { name: { contains: q, mode: "insensitive" } },
        { email: { contains: q, mode: "insensitive" } },
      ],
    }),
    ...(!includeDeleted && { isDeleted: false }),
  }
  return paginate(
    page,
    (args) => db.supplier.findMany({ where, orderBy: { name: "asc" }, ...args }),
    () => db.supplier.count({ where }),
  )
}

/** The list every client keeps: every live row, or the rows changed since its last sync (pagination.ts → Sync). */
export async function syncSuppliers(query: SyncQuery) {
  const { where, syncedAt } = await syncWindow(query)
  const rows = await db.supplier.findMany({ where, select: selectOf(supplierRow), orderBy: { name: "asc" } })
  return { rows, syncedAt }
}

/**
 * Just these suppliers, e.g. the ones a live `supplier` event named. Deleted ones too (`isDeleted`), so a client
 * keeping the list can take them out.
 */
export function listSuppliersByIds(ids: string[]) {
  return db.supplier.findMany({ where: { id: { in: ids } }, select: selectOf(supplierRow), orderBy: { id: "asc" } })
}

export async function getSupplier(id: string) {
  const supplier = await db.supplier.findUnique({ where: { id } })
  if (!supplier) throw new NotFoundError("Supplier", id)
  return supplier
}

export function createSupplier(body: CreateSupplierBody, actor: Actor) {
  return db.supplier.create({ data: { ...body, createdBy: actor.id } })
}

// Unknown id → Prisma P2025 → 404 (platform/http/error-handler.plugin.ts).
export function updateSupplier(id: string, body: UpdateSupplierBody, actor: Actor) {
  return db.supplier.update({ where: { id }, data: { ...body, modifiedBy: actor.id, modifiedAt: new Date() } })
}

/** A soft delete, so the supplier's history stays. `PATCH { isDeleted: false }` restores it. */
export async function deleteSupplier(id: string, actor: Actor) {
  await updateSupplier(id, { isDeleted: true }, actor)
}
