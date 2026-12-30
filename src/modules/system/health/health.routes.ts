import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod"
import { z } from "zod"
import { db } from "#core/db.js"

const status = z.enum(["ok", "down"])
const healthResponse = z.object({ status, db: status, uptimeSeconds: z.number() })

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get("/", { schema: { response: { 200: healthResponse, 503: healthResponse } }, config: { public: true } }, async (_req, reply) => {
    const dbStatus = await db.$queryRaw`SELECT 1`.then(() => "ok" as const, () => "down" as const)
    return reply
      .status(dbStatus === "ok" ? 200 : 503)
      .send({ status: dbStatus, db: dbStatus, uptimeSeconds: Math.round(process.uptime()) })
  })
}

export default routes
