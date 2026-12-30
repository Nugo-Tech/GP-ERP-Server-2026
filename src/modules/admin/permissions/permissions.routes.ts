import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod"
import { PERMISSION_DEFINITIONS, isSuperAdminOnly } from "#security/permissions.js"
import { permissionList } from "./permissions.schema.js"

const routes: FastifyPluginAsyncZod = async (app) => {
  // Every permission that can be granted, for building the role editor's checkboxes.
  app.get(
    "/",
    {
      schema: { response: { 200: permissionList } },
      config: { permission: "ROLES.VIEW" },
    },
    () => PERMISSION_DEFINITIONS.map((definition) => ({ ...definition, superAdminOnly: isSuperAdminOnly(definition.key) })),
  )
}

export default routes
