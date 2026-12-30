import type { Prisma, UserDropdownSource } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError } from "#http/errors.js"
import type { Actor } from "#security/auth.plugin.js"
import { USER_DROPDOWN_CODES, USER_DROPDOWNS, type UserDropdownCode } from "./dropdowns.rules.js"
import type { UpdateUserDropdownBody } from "./dropdowns.schema.js"

// A dropdown's picked users and roles are rows of UserDropdownUser / UserDropdownRole; the API shows them as id lists.
const picksInclude = {
  users: { select: { userId: true }, orderBy: { userId: "asc" } },
  roles: { select: { roleId: true }, orderBy: { roleId: "asc" } },
} satisfies Prisma.UserDropdownInclude

type DropdownWithPicks = Prisma.UserDropdownGetPayload<{ include: typeof picksInclude }>

// A dropdown nobody has saved yet offers no one, so an admin has to choose its users before it can be used.
const toDropdown = (code: UserDropdownCode, saved: DropdownWithPicks | undefined) => ({
  code,
  label: USER_DROPDOWNS[code],
  source: saved?.source ?? ("roles" satisfies UserDropdownSource),
  userIds: saved?.users.map((pick) => pick.userId) ?? [],
  roleIds: saved?.roles.map((pick) => pick.roleId) ?? [],
})

/** Which users a dropdown offers: the active users picked one by one, or the active users of its picked roles. */
function offeredUsersWhere(code: UserDropdownCode, source: UserDropdownSource): Prisma.UserWhereInput {
  const pickedHere = { some: { dropdownId: code } }
  if (source === "users") return { dropdowns: pickedHere, isDeleted: false }
  return { role: { dropdowns: pickedHere }, isDeleted: false }
}

/** Every dropdown defined in dropdowns.rules.ts, saved or not. */
export async function listUserDropdowns() {
  const saved = new Map((await db.userDropdown.findMany({ include: picksInclude })).map((dropdown) => [dropdown.id, dropdown]))
  return USER_DROPDOWN_CODES.map((code) => toDropdown(code, saved.get(code)))
}

/** The active users a dropdown offers, by name. */
export async function dropdownUsers(code: UserDropdownCode) {
  const dropdown = await db.userDropdown.findUnique({ where: { id: code }, select: { source: true } })
  if (!dropdown) return []
  return db.user.findMany({ where: offeredUsersWhere(code, dropdown.source), select: { id: true, name: true }, orderBy: { name: "asc" } })
}

/**
 * Whether `userId` is one of the users the dropdown offers now. Given a transaction, it share-locks the dropdown's row
 * until the transaction ends, so an admin saving the dropdown waits and the answer stays true while the caller saves.
 */
export async function isDropdownUser(code: UserDropdownCode, userId: string, tx?: Prisma.TransactionClient) {
  const client = tx ?? db
  if (tx) await tx.$queryRaw`SELECT id FROM "UserDropdown" WHERE id = ${code} FOR SHARE`
  const dropdown = await client.userDropdown.findUnique({ where: { id: code }, select: { source: true } })
  if (!dropdown) return false
  return (await client.user.count({ where: { id: userId, ...offeredUsersWhere(code, dropdown.source) } })) > 0
}

/** Saves the source and replaces the lists that are given. */
export async function updateUserDropdown(code: UserDropdownCode, { source, userIds, roleIds }: UpdateUserDropdownBody, actor: Actor) {
  if (userIds) await assertActiveUsers(userIds)
  if (roleIds) await assertRoles(roleIds)
  const saved = await db.$transaction(async (tx) => {
    await tx.userDropdown.upsert({
      where: { id: code },
      create: { id: code, source, createdBy: actor.id },
      update: { source, modifiedBy: actor.id, modifiedAt: new Date() },
    })
    if (userIds) {
      await tx.userDropdownUser.deleteMany({ where: { dropdownId: code } })
      await tx.userDropdownUser.createMany({ data: userIds.map((userId) => ({ dropdownId: code, userId })) })
    }
    if (roleIds) {
      await tx.userDropdownRole.deleteMany({ where: { dropdownId: code } })
      await tx.userDropdownRole.createMany({ data: roleIds.map((roleId) => ({ dropdownId: code, roleId })) })
    }
    return tx.userDropdown.findUniqueOrThrow({ where: { id: code }, include: picksInclude })
  })
  return toDropdown(code, saved)
}

async function assertActiveUsers(ids: string[]) {
  const found = await db.user.findMany({ where: { id: { in: ids }, isDeleted: false }, select: { id: true } })
  const missing = ids.filter((id) => !found.some((user) => user.id === id))
  if (missing.length > 0) throw new BadRequestError(`These users don't exist or are deactivated: ${missing.join(", ")}`)
}

async function assertRoles(ids: string[]) {
  const found = await db.role.findMany({ where: { id: { in: ids } }, select: { id: true } })
  const missing = ids.filter((id) => !found.some((role) => role.id === id))
  if (missing.length > 0) throw new BadRequestError(`These roles don't exist: ${missing.join(", ")}`)
}
