import type { CacheStore } from "#cache/cache.store.js"

// The cache's storage kept in Maps, so cache logic can be unit-tested without a database.
export function fakeCacheStore(): CacheStore {
  const entries = new Map<string, string>()
  const versions = new Map<string, number>()
  return {
    find: async (tables, key) => {
      const fullKey = `${tables.map((table) => `${table}@${versions.get(table) ?? 0}`).join(",")}:${key}`
      return { fullKey, value: entries.get(fullKey) ?? null }
    },
    set: async (fullKey, value) => {
      entries.set(fullKey, value)
    },
    bumpVersions: async (tables) => {
      for (const table of tables) versions.set(table, (versions.get(table) ?? 0) + 1)
    },
    deleteExpired: async () => 0,
  }
}
