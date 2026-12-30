import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { type SyncQuery, paginate, selectOf, syncWindow } from "#http/pagination.js"
import { dropdownUsers, isDropdownUser } from "#modules/admin/dropdowns/dropdowns.service.js"
import type { Actor } from "#security/auth.plugin.js"
import type { CreateCustomerBody, ListCustomersQuery, UpdateCustomerBody } from "./customers.schema.js"
import { birthdays, customerRow } from "./customers.schema.js"

const customerInclude = { salesPerson: { select: { id: true, name: true } } } satisfies Prisma.CustomerInclude

type CustomerWithSalesPerson = Prisma.CustomerGetPayload<{ include: typeof customerInclude }>

/** A saved customer as the API sends it: Prisma can't type what a JSON column holds. */
const toCustomer = (customer: CustomerWithSalesPerson) => ({ ...customer, birthdays: birthdays.parse(customer.birthdays) })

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
    async (args) => (await db.customer.findMany({ where, include: customerInclude, orderBy: { name: "asc" }, ...args })).map(toCustomer),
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
  const customer = await db.customer.findUnique({ where: { id }, include: customerInclude })
  if (!customer) throw new NotFoundError("Customer", id)
  return toCustomer(customer)
}

/** Who can be picked as a customer's sales person (Admin → Dropdowns). */
export const listSalesPersons = () => dropdownUsers("SALES_PERSON")

export async function createCustomer(body: CreateCustomerBody, actor: Actor) {
  if (body.salesPersonId) await assertSalesPerson(body.salesPersonId)
  const customer = await db.customer.create({ data: { ...body, createdBy: actor.id }, include: customerInclude })
  return toCustomer(customer)
}

// Unknown id → Prisma P2025 → 404 (platform/http/error-handler.plugin.ts).
export async function updateCustomer(id: string, body: UpdateCustomerBody, actor: Actor) {
  // A sales person who left the list may stay on their customers; only a new one must be on it.
  if (body.salesPersonId) {
    const existingCustomer = await db.customer.findUnique({ where: { id }, select: { salesPersonId: true } })
    if (existingCustomer && existingCustomer.salesPersonId !== body.salesPersonId) await assertSalesPerson(body.salesPersonId)
  }
  const customer = await db.customer.update({
    where: { id },
    data: { ...body, modifiedBy: actor.id, modifiedAt: new Date() },
    include: customerInclude,
  })
  return toCustomer(customer)
}

/** A soft delete, so the customer's history stays. `PATCH { isDeleted: false }` restores it. */
export async function deleteCustomer(id: string, actor: Actor) {
  await updateCustomer(id, { isDeleted: true }, actor)
}

async function assertSalesPerson(id: string) {
  if (!(await isDropdownUser("SALES_PERSON", id))) {
    throw new BadRequestError(`User ${id} isn't one of the sales persons (Admin → Dropdowns)`)
  }
}
