import { afterAll, describe, expect, it } from "vitest"
import { db } from "#core/db.js"

// Reads only. The Prisma adapter is right about instants only in a UTC session (platform/core/db.ts).
afterAll(() => db.$disconnect())

describe("the app's database session", () => {
  it("runs in UTC, so a sent time is the true instant and a read one too", async () => {
    const sent = new Date("2026-12-01T20:15:30.123Z")
    const [row] = await db.$queryRaw<{ zone: string; ms: bigint; read: Date }[]>`
      SELECT current_setting('TimeZone') AS zone, (extract(epoch FROM ${sent}::timestamptz) * 1000)::bigint AS ms,
             to_timestamp(${sent.getTime() / 1000}::numeric::double precision) AS read`
    expect(row).toMatchObject({ zone: "UTC", ms: BigInt(sent.getTime()) })
    expect(Math.round(row!.read.getTime())).toBe(sent.getTime())
  })

  it("agrees with the database's own clock", async () => {
    const [row] = await db.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`
    expect(Math.abs(row!.now.getTime() - Date.now())).toBeLessThan(60_000)
  })
})
