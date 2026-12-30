import { cacheDb } from "#core/cache-db.js"

// The cache's SQL: the UNLOGGED tables cache.entry and cache.table_version (migration 20261229120000_postgres_cache).

export interface CacheStore {
  /** The entry saved for `key` under the current versions of `tables`, and the full key to save it with if there's none. */
  find(tables: string[], key: string): Promise<{ fullKey: string; value: string | null }>
  set(fullKey: string, value: string, ttlSeconds: number): Promise<void>
  /** Raises the version of each table, so entries saved under the old one are no longer found. */
  bumpVersions(tables: string[]): Promise<void>
  deleteExpired(): Promise<number>
}

export const postgresStore: CacheStore = {
  // One query, so a request waits for the database once.
  async find(tables, key) {
    const { rows } = await cacheDb.query<{ fullKey: string; value: string | null }>(
      `WITH wanted AS (
         SELECT string_agg(t.name || '@' || COALESCE(v."version", 0), ',' ORDER BY t.position) || ':' || $2::text AS "fullKey"
         FROM unnest($1::text[]) WITH ORDINALITY AS t(name, position)
         LEFT JOIN cache."table_version" v ON v."table" = t.name
       )
       SELECT wanted."fullKey", e."value"
       FROM wanted
       LEFT JOIN cache."entry" e ON e."key" = wanted."fullKey" AND e."expiresAt" > now()`,
      [tables, key],
    )
    return rows[0]!
  },

  async set(fullKey, value, ttlSeconds) {
    await cacheDb.query(
      `INSERT INTO cache."entry" ("key", "value", "expiresAt") VALUES ($1, $2, now() + make_interval(secs => $3))
       ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value", "expiresAt" = excluded."expiresAt"`,
      [fullKey, value, ttlSeconds],
    )
  },

  // Always in the same order, so two servers clearing the same tables can't deadlock.
  async bumpVersions(tables) {
    await cacheDb.query(
      `INSERT INTO cache."table_version" ("table", "version")
       SELECT name, 1 FROM (SELECT DISTINCT unnest($1::text[]) AS name) t ORDER BY name
       ON CONFLICT ("table") DO UPDATE SET "version" = cache."table_version"."version" + 1`,
      [tables],
    )
  },

  async deleteExpired() {
    const { rowCount } = await cacheDb.query(`DELETE FROM cache."entry" WHERE "expiresAt" <= now()`)
    return rowCount ?? 0
  },
}
