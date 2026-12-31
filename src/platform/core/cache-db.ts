import pg from "pg"
import { env } from "#config/env.js"
import { connectionConfig } from "./connection.js"
import { logger } from "./logger.js"

// Connections used only by the cache (platform/cache/cache.store.ts). Not Prisma's: a transaction that reads cached
// settings holds one of Prisma's connections while it waits, so enough of them at once would wait on each other.
export const cacheDb = new pg.Pool({
  ...connectionConfig(env.DATABASE_URL, env.DATABASE_CA_CERT),
  max: env.CACHE_POOL_MAX,
  connectionTimeoutMillis: 2_000, // then the caller loads from the tables instead
  allowExitOnIdle: true, // a script that used the cache can end
})

cacheDb.on("error", (err) => logger.warn({ err }, "cache connection lost"))
