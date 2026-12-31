import { EventEmitter } from "node:events"
import fp from "fastify-plugin"
import pg from "pg"
import { env } from "#config/env.js"
import { connectionConfig } from "#core/connection.js"
import { cache } from "./cache.js"

// Keeps the cache in sync with the database, and passes on the other Postgres notifications modules ask for.
// Every table has a notify_change trigger (added by `npm run db:migrate`) that sends the table name on channel
// `db_change` after each committed write — from Prisma, raw SQL, psql or another service. This plugin LISTENs on a
// dedicated connection and invalidates the cache entries built from that table.
//
//   dbEvents.on("change", (table) => ...)    fires after the cache for `table` was invalidated
//   await listenTo("stock_change")           also LISTEN on a module's own channel, on the same connection
//   dbEvents.on("notification", (channel, payload) => ...)    a message on such a channel
//   dbEvents.on("reconnect", () => ...)      the connection was lost and is back. Postgres doesn't store
//                                            notifications, so any sent meanwhile are gone: reload what depends on them

export const DB_CHANGE_CHANNEL = "db_change"

const INVALIDATE_RETRY_MS = { first: 250, longest: 5_000 }
const EVERY_TABLE = "*"

export const dbEvents = new EventEmitter<{
  change: [table: string]
  notification: [channel: string, payload: string]
  reconnect: []
}>()
// Each live module adds one "notification" listener at startup, past Node's default warning at 10. A
// higher bound keeps the warning for a real leak (listeners added per request).
dbEvents.setMaxListeners(50)

// Every channel to LISTEN on, now and after each reconnect.
const channels = new Set([DB_CHANGE_CHANNEL])
let client: pg.Client | undefined

/** Also LISTEN on `channel`; its messages arrive as dbEvents "notification". Safe to call before the plugin connects. */
export async function listenTo(channel: string): Promise<void> {
  if (channels.has(channel)) return
  channels.add(channel)
  await client?.query(`LISTEN ${client.escapeIdentifier(channel)}`)
}

export default fp(
  async (app) => {
    const log = app.log.child({ module: "db-events" })
    let closing = false
    let retryMs = 1000

    const waitingToRetry = new Set<string>()

    /**
     * Invalidates `table` (or EVERY_TABLE), trying again until it works: until then the cache serves old data, a
     * permission that was taken away included. False when there is nothing left to do for the caller: the app is closing,
     * or another call waits to try this table again, which covers this one's change too.
     */
    const invalidate = async (table: string): Promise<boolean> => {
      for (let retryInMs = INVALIDATE_RETRY_MS.first; ; retryInMs = Math.min(retryInMs * 2, INVALIDATE_RETRY_MS.longest)) {
        if (closing || waitingToRetry.has(table)) return false
        try {
          await (table === EVERY_TABLE ? cache.invalidateAll() : cache.invalidate(table))
          return true
        } catch (err) {
          log.error({ err, table, retryInMs }, "cache invalidation failed")
        }
        if (waitingToRetry.has(table)) return false
        waitingToRetry.add(table)
        await new Promise<void>((resolve) => setTimeout(resolve, retryInMs).unref())
        waitingToRetry.delete(table)
      }
    }

    const onChange = async (table: string) => {
      log.debug({ table }, "db change")
      if (await invalidate(table)) dbEvents.emit("change", table)
    }

    const connect = async (isReconnect: boolean) => {
      const next = new pg.Client(connectionConfig(env.DATABASE_URL, env.DATABASE_CA_CERT))
      next.on("notification", (msg) => {
        if (!msg.payload) return
        if (msg.channel === DB_CHANGE_CHANNEL) void onChange(msg.payload)
        else dbEvents.emit("notification", msg.channel, msg.payload)
      })
      next.on("error", (err) => {
        log.error({ err }, "lost connection")
        // Only for the connection in use, and once: a dropped one can send several errors, and one that drops while it
        // connects makes connect() fail, whose caller reconnects. Two reconnects would leave two listeners.
        if (next === client) scheduleReconnect()
      })
      try {
        await next.connect()
        // Iterating the set also covers a channel that listenTo() adds while this loop waits.
        for (const channel of channels) await next.query(`LISTEN ${next.escapeIdentifier(channel)}`)
      } catch (err) {
        await next.end().catch(() => {})
        throw err
      }
      client = next
      retryMs = 1000
      log.info({ channels: [...channels] }, "listening for db changes")
      if (isReconnect) {
        // Changes made while disconnected were missed: drop the whole cache, then tell the listeners.
        if (await invalidate(EVERY_TABLE)) dbEvents.emit("reconnect")
      }
    }

    const scheduleReconnect = () => {
      if (closing) return
      const old = client
      client = undefined
      void old?.end().catch(() => {})
      setTimeout(() => {
        connect(true).catch((err) => {
          log.error({ err, retryMs }, "reconnect failed")
          retryMs = Math.min(retryMs * 2, 30_000)
          scheduleReconnect()
        })
      }, retryMs).unref()
    }

    await connect(false)

    app.addHook("onClose", async () => {
      closing = true
      const old = client
      client = undefined
      await old?.end()
    })
  },
  { name: "db-events", dependencies: ["connections"] },
)
