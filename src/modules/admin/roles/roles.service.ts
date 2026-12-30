import type { Prisma } from "#generated/prisma/client.js"
import { db, isUniqueViolation } from "#core/db.js"
import { BadRequestError, ConflictError, NotFoundError } from "#http/errors.js"
import { grantsSelect, roleKeys, toGrantRows } from "#security/permission-table.js"
import type { PermissionKey } from "#security/permissions.js"
import { loadManagedRoleIds, loadRoleNodes, managedRoleIds, rolesBelow, ungrantableChanges, type Manager, type RoleNode } from "./roles.service.access.js"
import { NotGrantableError, OutsideBranchError, ParentChangeError, SystemRoleError } from "./roles.errors.js"
import type { CreateRoleBody, UpdateRoleBody } from "./roles.schema.js"

// Who may change which role, and which permissions they may give: roles.service.access.ts.

const roleInclude = { permissions: grantsSelect } satisfies Prisma.RoleInclude

type RoleWithGrants = Prisma.RoleGetPayload<{ include: typeof roleInclude }>

const toRole = ({ permissions, ...role }: RoleWithGrants, managed: ReadonlySet<string>) => ({
  ...role,
  permissions: roleKeys({ isSystem: role.isSystem, permissions }),
  canManage: managed.has(role.id),
})

export async function listRoles(manager: Manager) {
  const [roles, managed] = await Promise.all([db.role.findMany({ include: roleInclude, orderBy: { name: "asc" } }), loadManagedRoleIds(manager)])
  return roles.map((role) => toRole(role, managed))
}

export async function getRole(id: string, manager: Manager) {
  const role = await db.role.findUnique({ where: { id }, include: roleInclude })
  if (!role) throw new NotFoundError("Role", id)
  return toRole(role, await loadManagedRoleIds(manager))
}

export async function createRole({ permissions, parentRoleId, ...data }: CreateRoleBody, manager: Manager) {
  const parent = parentRoleId ?? manager.roleId
  const nodes = await loadRoleNodes()
  const managed = managedRoleIds(manager, nodes)
  assertManagingRoleExists(parent, nodes)
  // The Super Admin can put a role anywhere (also directly under Super Admin); an admin under their own role or below.
  if (!manager.isSuperAdmin && parent !== manager.roleId && !managed.has(parent)) throw new OutsideBranchError()
  assertGrantable(manager, [], permissions)

  const role = await db.role
    .create({
      data: { ...data, parentRoleId: parent, createdBy: manager.id, permissions: { create: await toGrantRows(permissions) } },
      include: roleInclude,
    })
    .catch(toRoleWriteError)
  return toRole(role, new Set([...managed, role.id]))
}

export async function updateRole(id: string, { permissions, parentRoleId, ...changes }: UpdateRoleBody, manager: Manager) {
  const current = await db.role.findUnique({ where: { id }, include: roleInclude })
  if (!current) throw new NotFoundError("Role", id)
  if (current.isSystem) throw new SystemRoleError()
  const nodes = await loadRoleNodes()
  const managed = managedRoleIds(manager, nodes)
  if (!managed.has(id)) throw new OutsideBranchError()

  if (parentRoleId !== undefined && parentRoleId !== current.parentRoleId) {
    assertMovable(id, parentRoleId, nodes, manager)
  }
  if (permissions) assertGrantable(manager, roleKeys(current), permissions)

  const role = await db.role
    .update({
      where: { id },
      data: {
        ...changes,
        parentRoleId,
        modifiedBy: manager.id,
        modifiedAt: new Date(),
        permissions: permissions === undefined ? undefined : { deleteMany: {}, create: await toGrantRows(permissions) },
      },
      include: roleInclude,
    })
    .catch(toRoleWriteError)
  return toRole(role, managed)
}

function assertManagingRoleExists(parentRoleId: string, nodes: readonly RoleNode[]) {
  if (!nodes.some((node) => node.id === parentRoleId)) throw new BadRequestError("The selected managing role does not exist")
}

function assertMovable(id: string, parentRoleId: string, nodes: readonly RoleNode[], manager: Manager) {
  if (!manager.isSuperAdmin) throw new ParentChangeError()
  assertManagingRoleExists(parentRoleId, nodes)
  if (parentRoleId === id || rolesBelow(id, nodes).has(parentRoleId)) {
    throw new ParentChangeError("A role can't be moved under itself or a role below it")
  }
}

function assertGrantable(manager: Manager, before: readonly PermissionKey[], after: readonly PermissionKey[]) {
  const refused = ungrantableChanges(manager, before, after)
  if (refused.length > 0) throw new NotGrantableError(refused)
}

function toRoleWriteError(err: unknown): never {
  if (isUniqueViolation(err)) throw new ConflictError("A role with this name already exists")
  throw err
}
