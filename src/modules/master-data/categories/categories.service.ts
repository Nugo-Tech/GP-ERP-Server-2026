import { db } from "#core/db.js"
import { ConflictError, NotFoundError } from "#http/errors.js"
import type { Actor } from "#security/auth.plugin.js"
import type { CreateCategoryBody, ListCategoriesQuery, UpdateCategoryBody } from "./categories.schema.js"

export function listCategories({ includeDeleted }: ListCategoriesQuery) {
  return db.category.findMany({ where: includeDeleted ? {} : { isDeleted: false }, orderBy: { name: "asc" } })
}

export async function getCategory(id: string) {
  const category = await db.category.findUnique({ where: { id } })
  if (!category) throw new NotFoundError("Category", id)
  return category
}

export function createCategory(body: CreateCategoryBody, actor: Actor) {
  return db.category.create({ data: { ...body, createdBy: actor.id } })
}

// Unknown id → Prisma P2025 → 404, duplicate name → P2002 → 409 (platform/http/error-handler.plugin.ts).
export async function updateCategory(id: string, body: UpdateCategoryBody, actor: Actor) {
  if (body.isDeleted === true) {
    const activeProducts = await db.product.count({ where: { categoryId: id, isDeleted: false } })
    if (activeProducts > 0) throw new ConflictError(`Category ${id} is used by ${activeProducts} active product(s); move or delete them first`)
  }
  return db.category.update({ where: { id }, data: { ...body, modifiedBy: actor.id, modifiedAt: new Date() } })
}

/** A soft delete, so products keep their history. `PATCH { isDeleted: false }` restores it. */
export async function deleteCategory(id: string, actor: Actor) {
  await updateCategory(id, { isDeleted: true }, actor)
}
