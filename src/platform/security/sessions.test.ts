import { beforeEach, describe, expect, it, vi } from "vitest"
import { env } from "#config/env.js"
import { db } from "#core/db.js"
import { sessions } from "./sessions.js"

vi.mock("#core/db.js", () => ({
  db: { session: { create: vi.fn(), deleteMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() } },
}))

const createdAt = new Date("2026-01-01T00:00:00Z")
const session = { userId: "USER00001", createdAt: createdAt.toISOString() }
/** A session row that expires `seconds` from now. */
const rowExpiringIn = (seconds: number) =>
  ({ userId: session.userId, createdAt, expiresAt: new Date(Date.now() + seconds * 1000) }) as never

beforeEach(() => {
  vi.resetAllMocks()
})

describe("sessions.touch", () => {
  it("only reads the row of a session used moments ago", async () => {
    vi.mocked(db.session.findFirst).mockResolvedValue(rowExpiringIn(env.SESSION_TTL_SECONDS - 5))

    expect(await sessions.touch("abc")).toEqual(session)
    expect(db.session.updateMany).not.toHaveBeenCalled()
  })

  it("moves the expiry forward once the session is older", async () => {
    vi.mocked(db.session.findFirst).mockResolvedValue(rowExpiringIn(60))

    expect(await sessions.touch("abc")).toEqual(session)
    const { expiresAt } = vi.mocked(db.session.updateMany).mock.calls[0]![0].data as { expiresAt: Date }
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + (env.SESSION_TTL_SECONDS - 60) * 1000)
  })

  it("returns null for an unknown or expired session", async () => {
    vi.mocked(db.session.findFirst).mockResolvedValue(null)

    expect(await sessions.touch("abc")).toBeNull()
    expect(db.session.updateMany).not.toHaveBeenCalled()
  })
})

describe("sessions.peek", () => {
  it("never extends the session", async () => {
    vi.mocked(db.session.findFirst).mockResolvedValue(rowExpiringIn(60))

    expect(await sessions.peek("abc")).toEqual(session)
    expect(db.session.updateMany).not.toHaveBeenCalled()
  })
})
