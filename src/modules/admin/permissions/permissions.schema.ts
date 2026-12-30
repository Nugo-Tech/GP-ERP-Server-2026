import { z } from "zod"
import { permissionKeySchema } from "#security/permissions.js"

export const permission = z.object({
  key: permissionKeySchema,
  screenCode: z.string(),
  permissionCode: z.string(),
  description: z.string(),
  superAdminOnly: z.boolean().describe("true = only the Super Admin can give or take it away (Settings, Dropdowns, Approvals, Branches)"),
})

export const permissionList = z.array(permission)
