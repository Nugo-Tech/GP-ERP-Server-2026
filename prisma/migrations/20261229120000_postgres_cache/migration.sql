-- hand-written: the application cache (src/platform/cache/cache.store.ts), which replaces Redis. New tables only: no
-- existing row or table changes.
-- In their own schema, so Prisma (which knows only "public") never reports them as drift. They have no notify_change
-- trigger or audit columns: they hold copies that can be lost at any time.
-- UNLOGGED: writes skip the write-ahead log, and both tables are emptied together after a crash, so an entry can never
-- outlive the version it was saved under. Keep both UNLOGGED.
CREATE SCHEMA IF NOT EXISTS cache;

CREATE UNLOGGED TABLE cache."entry" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "entry_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "entry_expiresAt_idx" ON cache."entry" ("expiresAt");

-- How many times each table's cached data was cleared; "*" is every table.
CREATE UNLOGGED TABLE cache."table_version" (
    "table" TEXT NOT NULL,
    "version" BIGINT NOT NULL,

    CONSTRAINT "table_version_pkey" PRIMARY KEY ("table")
);
