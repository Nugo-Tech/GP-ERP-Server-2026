import { defineConfig } from "vitest/config"

// Unit tests: no Postgres needed (connections are lazy and never opened).
// Integration tests (*.int.test.ts) run via `npm run test:int`.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    exclude: ["**/*.int.test.ts", "node_modules"],
    setupFiles: ["test/decimal-equality.ts"],
    // app.test.ts boots the whole app, which can take over the 10 s default on a busy machine.
    hookTimeout: 60_000,
    testTimeout: 15_000,
    env: {
      LOG_LEVEL: "silent",
      DATABASE_URL: "postgresql://unit-tests@localhost:5432/unused",
      R2_ACCOUNT_ID: "unit-tests",
      R2_ACCESS_KEY_ID: "unit-tests",
      R2_SECRET_ACCESS_KEY: "unit-tests",
      R2_BUCKET: "unit-tests",
      R2_PUBLIC_URL: "https://images.unit-tests.local",
      CONTENTFUL_WEBHOOK_SECRET: "unit-tests-webhook-secret",
    },
  },
})
