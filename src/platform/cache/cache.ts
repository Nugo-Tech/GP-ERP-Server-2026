import type { Logger } from "pino"
import { env } from "#config/env.js"
import { logger } from "#core/logger.js"
import { postgresStore, type CacheStore } from "./cache.store.js"

// Cache keyed by the DB tables the data comes from, kept in Postgres (cache.store.ts).
//
// Every key embeds the current version of its tables (e.g. "Product@7"). When Postgres reports a write to a table,
// platform/cache/db-events.plugin.ts calls invalidate("Product"), which bumps the version: every cached list page, filter and item
// built from that table becomes unreachable at once, and is deleted after its TTL (startCacheCleanup).
//
// Most code never calls this directly — add `config: { cache: ["Product"] }` to a GET route instead (platform/cache/route-cache.plugin.ts).
// Use remember() for data needed outside a route (e.g. settings, the logged-in user). It stores JSON, so return
// JSON-safe values (strings instead of Dates/Decimals).

const GLOBAL = "*" // bumped by invalidateAll(); part of every key
const CLEANUP_EVERY_MS = 10 * 60_000

export interface RememberOptions {
  tables: string[]
  key: string
  ttl?: number
}

export class Cache {
  constructor(
    private readonly store: CacheStore,
    private readonly log: Logger,
    private readonly defaultTtl: number,
  ) {}

  /** The cached value (null = none), and the full key, stamped with the current versions of `tables`, to set() it with. */
  find(tables: string[], key: string): Promise<{ fullKey: string; value: string | null }> {
    return this.store.find([GLOBAL, ...tables], key)
  }

  async set(fullKey: string, value: string, ttl = this.defaultTtl): Promise<void> {
    await this.store.set(fullKey, value, ttl)
  }

  async remember<T>({ tables, key, ttl }: RememberOptions, load: () => Promise<T>): Promise<T> {
    let fullKey: string
    try {
      const found = await this.find(tables, key)
      fullKey = found.fullKey
      if (found.value !== null) {
        this.log.debug({ cacheKey: fullKey }, "cache hit")
        return JSON.parse(found.value) as T
      }
    } catch (err) {
      // A cache problem must not take the API down: load from the tables.
      this.log.warn({ err }, "cache read failed, loading from the tables")
      return load()
    }

    this.log.debug({ cacheKey: fullKey }, "cache miss")
    const value = await load()
    await this.set(fullKey, JSON.stringify(value), ttl).catch((err) => this.log.warn({ err }, "cache write failed"))
    return value
  }

  async invalidate(...tables: string[]): Promise<void> {
    if (tables.length === 0) return
    await this.store.bumpVersions(tables)
    this.log.debug({ tables }, "cache invalidated")
  }

  invalidateAll(): Promise<void> {
    return this.invalidate(GLOBAL)
  }

  async deleteExpired(): Promise<void> {
    const count = await this.store.deleteExpired()
    if (count > 0) this.log.debug({ count }, "expired cache entries deleted")
  }
}

const log = logger.child({ module: "cache" })

export const cache = new Cache(postgresStore, log, env.CACHE_TTL_SECONDS)

/** Deletes expired entries now, and again every 10 minutes. Returns a function that stops it. */
export function startCacheCleanup(): () => void {
  const run = () => void cache.deleteExpired().catch((err: unknown) => log.warn({ err }, "cache cleanup failed"))
  run()
  const timer = setInterval(run, CLEANUP_EVERY_MS)
  timer.unref()
  return () => clearInterval(timer)
}
