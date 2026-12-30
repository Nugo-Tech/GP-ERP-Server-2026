import fp from "fastify-plugin"
import { db } from "./db.js"
import { cacheDb } from "./cache-db.js"

// Opens the Postgres connection at boot (required: fail fast) and closes every connection on shutdown. The cache's own
// connections (platform/core/cache-db.ts) open on first use.
export default fp(
  async (app) => {
    await db.$connect()
    app.addHook("onClose", async () => {
      await Promise.all([db.$disconnect(), cacheDb.end()])
    })
  },
  { name: "connections" },
)
