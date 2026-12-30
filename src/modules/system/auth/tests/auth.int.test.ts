import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { App } from "#app.js"
import { env } from "#config/env.js"
import { db } from "#core/db.js"
import { sessions } from "#security/sessions.js"
import { TEST_PASSWORD, cleanupTestUsers, createTestRole, signIn, startApp, waitForChange } from "#test/helpers.js"

let app: App

beforeAll(async () => {
  app = await startApp()
})

afterAll(async () => {
  await cleanupTestUsers()
  await app.close()
})

const me = (cookie: string) => app.inject({ url: "/api/v1/auth/me", headers: { cookie } })

describe("auth", () => {
  it("rejects a wrong password without revealing whether the email exists", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "nobody@test.local", password: "x" } })
    expect(res.statusCode).toBe(401)
    expect(res.json().error.message).toBe("Invalid email or password")
  })

  it("sets an httpOnly session cookie", async () => {
    const { email } = await signIn(app, [])
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email, password: TEST_PASSWORD } })
    expect(res.cookies[0]).toMatchObject({ httpOnly: true, path: "/", sameSite: "Lax" })
  })

  it("returns the user with their role's permissions", async () => {
    const role = await createTestRole(["DASHBOARD.VIEW", "PRODUCTS.VIEW"])
    const { id, cookie } = await signIn(app, { roleId: role.id })
    expect((await me(cookie)).json()).toMatchObject({ id, roleId: role.id, roleName: role.name })
    expect((await me(cookie)).json().permissions.sort()).toEqual(["DASHBOARD.VIEW", "PRODUCTS.VIEW"])
  })

  it("applies role permission changes to existing sessions on the next request", async () => {
    const { roleId, cookie } = await signIn(app, ["CUSTOMERS.VIEW"])
    expect((await app.inject({ url: "/api/v1/customers", headers: { cookie } })).statusCode).not.toBe(403)

    const changed = waitForChange("RolePermission")
    await db.rolePermission.deleteMany({ where: { roleId } })
    await changed

    expect((await app.inject({ url: "/api/v1/customers", headers: { cookie } })).statusCode).toBe(403)
  })

  it("applies a new role on the next request", async () => {
    const { id, cookie } = await signIn(app, [])
    const role = await createTestRole(["REPORTS.VIEW"])
    const changed = waitForChange("User")
    await db.user.update({ where: { id }, data: { roleId: role.id } })
    await changed

    expect((await me(cookie)).json().permissions).toEqual(["REPORTS.VIEW"])
  })

  it("ends the session when the user is deactivated", async () => {
    const { id, cookie } = await signIn(app, [])
    const changed = waitForChange("User")
    await db.user.update({ where: { id }, data: { isDeleted: true } })
    await changed

    expect((await me(cookie)).statusCode).toBe(401)
  })

  it("logs out", async () => {
    const { cookie } = await signIn(app, [])
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: { cookie } })).statusCode).toBe(204)
    expect((await me(cookie)).statusCode).toBe(401)
  })

  describe("login limit", () => {
    const signInFrom = (remoteAddress: string, email: string, password: string) =>
      app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email, password }, remoteAddress })
    const statuses = async (attempts: ReturnType<typeof signInFrom>[]) => (await Promise.all(attempts)).map((res) => res.statusCode)

    it("refuses the 6th failed attempt on an account, even with the right password, but only from that address", async () => {
      const { email } = await signIn(app, [])
      for (let attempt = 1; attempt <= 5; attempt++) expect((await signInFrom("10.0.0.1", email, "wrong")).statusCode).toBe(401)

      const refused = await signInFrom("10.0.0.1", email.toUpperCase(), TEST_PASSWORD)
      expect(refused.statusCode).toBe(429)
      expect(refused.json().error).toMatchObject({ code: "TOO_MANY_LOGIN_ATTEMPTS", message: "Too many failed sign-in attempts. Try again in 5 minutes" })
      expect(refused.cookies).toEqual([])

      expect((await signInFrom("10.0.0.2", email, TEST_PASSWORD)).statusCode).toBe(200)
    })

    it("lets at most 5 of many simultaneous wrong attempts reach the password check", async () => {
      const { email } = await signIn(app, [])
      const results = await statuses(Array.from({ length: 12 }, () => signInFrom("10.0.0.3", email, "wrong")))
      expect(results.filter((status) => status === 401)).toHaveLength(5)
      expect(results.filter((status) => status === 429)).toHaveLength(7)
    })

    it("doesn't count successful sign-ins", async () => {
      const { email } = await signIn(app, [])
      for (let attempt = 1; attempt <= 8; attempt++) expect((await signInFrom("10.0.0.4", email, TEST_PASSWORD)).statusCode).toBe(200)
    })

    it("refuses one address trying many accounts", async () => {
      const results = await statuses(Array.from({ length: 52 }, (_, i) => signInFrom("10.0.0.5", `nobody-${i}@test.local`, "wrong")))
      expect(results.filter((status) => status === 401)).toHaveLength(50)
      expect(results.filter((status) => status === 429)).toHaveLength(2)
    })

    it("counts every address of one IPv6 network as one", async () => {
      const { email } = await signIn(app, [])
      for (let attempt = 1; attempt <= 5; attempt++) expect((await signInFrom(`2001:db8:1:1::${attempt}`, email, "wrong")).statusCode).toBe(401)
      expect((await signInFrom("2001:db8:1:1::6", email, "wrong")).statusCode).toBe(429)
      expect((await signInFrom("2001:db8:1:2::1", email, TEST_PASSWORD)).statusCode).toBe(200)
    })

    it("doesn't count a sign-in that failed because of the server", async () => {
      const { email } = await signIn(app, [])
      const create = vi.spyOn(sessions, "create").mockRejectedValue(new Error("Test: database down"))
      try {
        for (let attempt = 1; attempt <= 6; attempt++) expect((await signInFrom("10.0.0.7", email, TEST_PASSWORD)).statusCode).toBe(500)
      } finally {
        create.mockRestore()
      }
      expect((await signInFrom("10.0.0.7", email, TEST_PASSWORD)).statusCode).toBe(200)
    })

    it("counts by the address in the host's header, only when CLIENT_IP_HEADER names it", async () => {
      const { email } = await signIn(app, [])
      const from = (address: string) =>
        app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email, password: "wrong" }, remoteAddress: "10.0.0.8", headers: { "do-connecting-ip": address } })
      env.CLIENT_IP_HEADER = "do-connecting-ip"
      try {
        for (let attempt = 1; attempt <= 5; attempt++) expect((await from("203.0.113.1")).statusCode).toBe(401)
        expect((await from("203.0.113.1")).statusCode).toBe(429)
        expect((await from("203.0.113.2")).statusCode).toBe(401)
      } finally {
        delete env.CLIENT_IP_HEADER
      }
      for (let attempt = 1; attempt <= 5; attempt++) expect((await from(`203.0.113.1${attempt}`)).statusCode).toBe(401)
      expect((await from("203.0.113.19")).statusCode).toBe(429)
    })

    it("ignores an X-Forwarded-For sent by the client when no proxy is trusted", async () => {
      const { email } = await signIn(app, [])
      const forged = (attempt: number) =>
        app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email, password: "wrong" }, remoteAddress: "10.0.0.6", headers: { "x-forwarded-for": `1.1.1.${attempt}` } })
      for (let attempt = 1; attempt <= 5; attempt++) expect((await forged(attempt)).statusCode).toBe(401)
      expect((await forged(6)).statusCode).toBe(429)
    })
  })

  it("keeps /docs and /api/v1/health public", async () => {
    expect((await app.inject({ url: "/api/v1/health" })).statusCode).toBe(200)
    expect((await app.inject({ url: "/docs/json" })).statusCode).toBe(200)
  })
})
