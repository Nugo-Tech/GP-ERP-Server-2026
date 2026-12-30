import { createHash, randomBytes } from "node:crypto"
import type { CookieSerializeOptions } from "@fastify/cookie"
import { env } from "#config/env.js"
import { db } from "#core/db.js"

// Server-side sessions. The browser only holds a random 256-bit id in an httpOnly cookie.
//   Session table → { id: sha256(cookie id), userId, createdAt, expiresAt }
// Rows are keyed by the hash, so a leaked row can't be used to sign in. The table is read on every request (by primary
// key), never a cached copy, so ending a session takes effect at once.
// expiresAt slides SESSION_TTL_SECONDS ahead while the session is used. Expired rows are deleted on the next sign-in.

export interface Session {
  userId: string
  createdAt: string
}

const ttl = env.SESSION_TTL_SECONDS
// The expiry moves at most this often, so most requests only read the row.
const SLIDE_EVERY = Math.min(15 * 60, ttl / 2)

const hash = (id: string) => createHash("sha256").update(id).digest("base64url")
const expiresAt = () => new Date(Date.now() + ttl * 1000)

const findLive = (hashedId: string) =>
  db.session.findFirst({
    where: { id: hashedId, expiresAt: { gt: new Date() } },
    select: { userId: true, createdAt: true, expiresAt: true },
  })
const toSession = (row: { userId: string; createdAt: Date }): Session => ({ userId: row.userId, createdAt: row.createdAt.toISOString() })

export const sessions = {
  async create(userId: string): Promise<string> {
    const id = randomBytes(32).toString("base64url")
    await db.session.deleteMany({ where: { expiresAt: { lt: new Date() } } })
    await db.session.create({ data: { id: hash(id), userId, expiresAt: expiresAt() } })
    return id
  },

  /** Returns the session and extends its expiry (sliding sessions). */
  async touch(id: string): Promise<Session | null> {
    const hashedId = hash(id)
    const row = await findLive(hashedId)
    if (!row) return null
    if (row.expiresAt.getTime() < Date.now() + (ttl - SLIDE_EVERY) * 1000) {
      // updateMany: the session may have been ended since it was read, and then there is no row to update.
      await db.session.updateMany({ where: { id: hashedId }, data: { expiresAt: expiresAt() } })
    }
    return toSession(row)
  },

  /**
   * Returns the session without extending its expiry: for re-checking a long-lived connection (an event stream), which
   * must not keep an idle user signed in.
   */
  async peek(id: string): Promise<Session | null> {
    const row = await findLive(hash(id))
    return row && toSession(row)
  },

  async destroy(id: string): Promise<void> {
    await db.session.deleteMany({ where: { id: hash(id) } })
  },

  /** Signs a user out everywhere, optionally keeping one session (the caller's own). */
  async destroyAllForUser(userId: string, { except }: { except?: string } = {}): Promise<void> {
    await db.session.deleteMany({ where: { userId, id: { not: except ? hash(except) : undefined } } })
  },
}

const baseCookieOptions = {
  path: "/",
  httpOnly: true,
  sameSite: env.COOKIE_SAMESITE,
  secure: env.COOKIE_SECURE,
} satisfies CookieSerializeOptions

export const sessionCookie = {
  name: env.SESSION_COOKIE_NAME,
  /** For reply.setCookie() */
  options: { ...baseCookieOptions, maxAge: ttl } satisfies CookieSerializeOptions,
  /** For reply.clearCookie() */
  clearOptions: baseCookieOptions,
}
