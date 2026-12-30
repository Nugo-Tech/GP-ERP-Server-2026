import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { type SyncQuery, paginate, selectOf, syncWindow } from "#http/pagination.js"
import { dropdownUsers, isDropdownUser } from "#modules/admin/dropdowns/dropdowns.service.js"
import type { Actor } from "#security/auth.plugin.js"
import type { CreateCustomerBody, ListCustomersQuery, UpdateCustomerBody } from "./customers.schema.js"
import { birthdays, customerRow } from "./customers.schema.js"

const details = { salesPerson: { select: { id: true, name: true } } } satisfies Prisma.CustomerInclude

type Saved = Prisma.CustomerGetPayload<{ include: typeof details }>

/** A saved customer as the API sends it: Prisma can't type what a JSON column holds. */
const toCustomer = (row: Saved) => ({ ...row, birthdays: birthdays.parse(row.birthdays) })

// city and district are exact matches, so they use the Customer_city_idx and Customer_district_idx indexes.
export function listCustomers({ q, city, district, includeDeleted, ...page }: ListCustomersQuery) {
  const where: Prisma.CustomerWhereInput = {
    ...(q && {
      OR: [
        { code: { contains: q, mode: "insensitive" } },
        { name: { contains: q, mode: "insensitive" } },
        { email: { contains: q, mode: "insensitive" } },
      ],
    }),
    ...(city && { city }),
    ...(district && { district }),
    ...(!includeDeleted && { isDeleted: false }),
  }
  return paginate(
    page,
    async (args) => (await db.customer.findMany({ where, include: details, orderBy: { name: "asc" }, ...args })).map(toCustomer),
    () => db.customer.count({ where }),
  )
}

/** The list every client keeps: every live row, or the rows changed since its last sync (pagination.ts → Sync). */
export async function syncCustomers(query: SyncQuery) {
  const { where, syncedAt } = await syncWindow(query)
  const rows = await db.customer.findMany({ where, select: selectOf(customerRow), orderBy: { name: "asc" } })
  return { rows, syncedAt }
}

/**
 * Just these customers, e.g. the ones a live `customer` event named. Deleted ones too (`isDeleted`), so a client
 * keeping the list can take them out.
 */
export function listCustomersByIds(ids: string[]) {
  return db.customer.findMany({ where: { id: { in: ids } }, select: selectOf(customerRow), orderBy: { id: "asc" } })
}

export async function getCustomer(id: string) {
  const customer = await db.customer.findUnique({ where: { id }, include: details })
  if (!customer) throw new NotFoundError("Customer", id)
  return toCustomer(customer)
}

/** Who can be picked as a customer's sales person (Admin → Dropdowns). */
export const listSalesPersons = () => dropdownUsers("SALES_PERSON")

export async function createCustomer(data: CreateCustomerBody, actor: Actor) {
  if (data.salesPersonId) await assertSalesPerson(data.salesPersonId)
  return toCustomer(await db.customer.create({ data: { ...data, createdBy: actor.id }, include: details }))
}

// Unknown id → Prisma P2025 → 404 (platform/http/error-handler.plugin.ts).
export async function updateCustomer(id: string, data: UpdateCustomerBody, actor: Actor) {
  // A sales person who left the list may stay on their customers; only a new one must be on it.
  if (data.salesPersonId) {
    const before = await db.customer.findUnique({ where: { id }, select: { salesPersonId: true } })
    if (before && before.salesPersonId !== data.salesPersonId) await assertSalesPerson(data.salesPersonId)
  }
  return toCustomer(await db.customer.update({ where: { id }, data: { ...data, modifiedBy: actor.id, modifiedAt: new Date() }, include: details }))
}

/** Customers are never deleted: they're deactivated, so their history stays. `PATCH { isDeleted: false }` restores one. */
export async function deleteCustomer(id: string, actor: Actor) {
  await updateCustomer(id, { isDeleted: true }, actor)
}

async function assertSalesPerson(id: string) {
  if (!(await isDropdownUser("SALES_PERSON", id))) {
    throw new BadRequestError(`User ${id} isn't one of the sales persons (Admin → Dropdowns)`)
  }
}
