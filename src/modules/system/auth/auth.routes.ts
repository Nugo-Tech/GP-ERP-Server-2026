import { isIP } from "node:net"
import rateLimit, { normalizeIP } from "@fastify/rate-limit"
import type { FastifyRequest } from "fastify"
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod"
import { env } from "#config/env.js"
import { UnauthorizedError } from "#http/errors.js"
import { sessionCookie } from "#security/sessions.js"
import { currentUser } from "#security/current-user.js"
import { TooManyLoginAttemptsError } from "./auth.errors.js"
import { type LoginBody, loginBody } from "./auth.schema.js"
import { login, logout } from "./auth.service.js"

// Failed sign-ins allowed before the next one is refused. The second limit stops one address trying many accounts; it is
// wide because a whole office can share an address. Counted in this server's memory, so a restart clears them.
const LOGIN_LIMIT_WINDOW = "5 minutes"
const MAX_FAILED_LOGINS_PER_ACCOUNT = 5
const MAX_FAILED_LOGINS_PER_ADDRESS = 50

/** The client's address. An IPv6 client has a whole /64 network to pick addresses from, so the network counts as one. */
function addressOf(req: FastifyRequest) {
  const fromHost = env.CLIENT_IP_HEADER && req.headers[env.CLIENT_IP_HEADER]
  return normalizeIP(typeof fromHost === "string" && isIP(fromHost) ? fromHost : req.ip, 64)
}

const routes: FastifyPluginAsyncZod = async (app) => {
  await app.register(rateLimit, { global: false, timeWindow: LOGIN_LIMIT_WINDOW })
  const loginLimits = [
    app.createRateLimit({
      max: MAX_FAILED_LOGINS_PER_ACCOUNT,
      // Per address too, so nobody can lock a user out from elsewhere by failing on purpose.
      keyGenerator: (req) => `account:${addressOf(req)}:${(req.body as LoginBody).email}`,
    }),
    app.createRateLimit({ max: MAX_FAILED_LOGINS_PER_ADDRESS, keyGenerator: (req) => `address:${addressOf(req)}` }),
  ]

  // Counted before the password is checked, so attempts sent at the same moment can't all slip through.
  async function countLoginAttempt(req: FastifyRequest) {
    for (const countAttempt of loginLimits) {
      const limit = await countAttempt(req)
      if (!limit.isAllowed && limit.isExceeded) throw new TooManyLoginAttemptsError(limit.ttlInSeconds)
    }
  }

  async function uncountLoginAttempt(req: FastifyRequest) {
    for (const countAttempt of loginLimits) await countAttempt(req, { refund: true })
  }

  app.post("/login", { schema: { body: loginBody, response: { 200: currentUser } }, config: { public: true } }, async (req, reply) => {
    await countLoginAttempt(req)
    const { sessionId, user } = await login(req.body).catch(async (err: unknown) => {
      // Only a wrong email or password counts: a fault of the server must not lock anyone out.
      if (!(err instanceof UnauthorizedError)) await uncountLoginAttempt(req)
      throw err
    })
    await uncountLoginAttempt(req)
    reply.setCookie(sessionCookie.name, sessionId, sessionCookie.options)
    return user
  })

  // Public so it always clears the cookie, even when the session has already expired.
  app.post("/logout", { config: { public: true } }, async (req, reply) => {
    const sessionId = req.cookies[sessionCookie.name]
    if (sessionId) await logout(sessionId)
    return reply.clearCookie(sessionCookie.name, sessionCookie.clearOptions).status(204).send()
  })

  app.get("/me", { schema: { response: { 200: currentUser } } }, (req) => req.user)
}

export default routes
