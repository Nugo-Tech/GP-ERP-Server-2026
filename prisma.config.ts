import "dotenv/config"
import { defineConfig } from "prisma/config"

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx --conditions=development prisma/seed.ts",
  },
  datasource: {
    // Not env(), which throws when it is missing: a host's build runs `prisma generate` without the database.
    url: process.env.DATABASE_URL ?? "",
  },
})
