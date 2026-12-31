import { PrismaPg } from "@prisma/adapter-pg"
import { Prisma, PrismaClient } from "#generated/prisma/client.js"
import { env } from "#config/env.js"
import { connectionConfig } from "./connection.js"
import { logger } from "./logger.js"

// The Prisma client. Import it wherever you need the database:  import { db } from "#core/db.js"
// platform/core/connections.plugin.ts connects it at boot and disconnects on shutdown.
export const db = new PrismaClient({
  // The adapter sends a Date as UTC text without its offset, and drops the offset of a time it reads. Both are right
  // only when the session's time zone is UTC, whatever the server's, the database's or the user's default is. A query
  // that needs the company's day names its time zone (`AT TIME ZONE ${timezone}`).
  adapter: new PrismaPg({
    ...connectionConfig(env.DATABASE_URL, env.DATABASE_CA_CERT),
    max: env.DATABASE_POOL_MAX,
    options: "-c TimeZone=UTC",
  }),
  log: [{ emit: "event", level: "query" }],
  // Secrets are never loaded by accident; ask explicitly with `omit: { passwordHash: false }`.
  omit: { user: { passwordHash: true } },
})

if (env.PRISMA_LOG_QUERIES) {
  db.$on("query", (e) => logger.debug({ sql: e.query, params: e.params, durationMs: e.duration }, "prisma query"))
}

// For turning a failed write into a specific message, e.g. "A user with this email already exists".
// Anything not handled this way still gets a generic 404/409 from platform/http/error-handler.plugin.ts.
const hasCode = (err: unknown, code: string) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === code

/** Unique constraint failed (P2002). */
export const isUniqueViolation = (err: unknown) => hasCode(err, "P2002")

/** Foreign key constraint failed (P2003), e.g. a roleId that doesn't exist. */
export const isForeignKeyViolation = (err: unknown) => hasCode(err, "P2003")
