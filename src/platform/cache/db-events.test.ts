import { EventEmitter } from "node:events"
import Fastify, { type FastifyInstance } from "fastify"
import fp from "fastify-plugin"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cache } from "./cache.js"
import dbEventsPlugin, { DB_CHANGE_CHANNEL, dbEvents } from "./db-events.plugin.js"

// The plugin with a fake Postgres connection and a cache that fails when told to.

const { connections, onListen } = vi.hoisted(() => ({ connections: [] as unknown[], onListen: { run: async () => {} } }))

vi.mock("pg", async () => {
  const { EventEmitter } = await import("node:events")
  class Client extends EventEmitter {
    constructor() {
      super()
      connections.push(this)
    }
    connect = async () => {}
    query = () => onListen.run()
    end = vi.fn(async () => {})
    escapeIdentifier = (name: string) => `"${name}"`
  }
  return { default: { Client } }
})
vi.mock("./cache.js", () => ({ cache: { invalidate: vi.fn(), invalidateAll: vi.fn() } }))

const connection = (index: number) => connections[index] as EventEmitter & { end: ReturnType<typeof vi.fn> }
const change = (table: string, index = 0) => connection(index).emit("notification", { channel: DB_CHANGE_CHANNEL, payload: table })
const invalidate = vi.mocked(cache.invalidate)
const invalidateAll = vi.mocked(cache.invalidateAll)

let app: FastifyInstance
let changed: string[]
const onChange = (table: string) => changed.push(table)

beforeEach(async () => {
  vi.useFakeTimers()
  connections.length = 0
  onListen.run = async () => {}
  invalidate.mockReset().mockResolvedValue()
  invalidateAll.mockReset().mockResolvedValue()
  changed = []
  dbEvents.on("change", onChange)
  app = Fastify()
  await app.register(fp(async () => {}, { name: "connections" }))
  await app.register(dbEventsPlugin)
})

afterEach(async () => {
  dbEvents.off("change", onChange)
  await app.close()
  vi.useRealTimers()
})

describe("a failed cache invalidation", () => {
  it("is tried again until it works, and only then is the change announced", async () => {
    invalidate.mockRejectedValueOnce(new Error("no connection")).mockRejectedValueOnce(new Error("no connection"))
    change("Role")
    await vi.advanceTimersByTimeAsync(200)
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(changed).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(invalidate.mock.calls).toEqual([["Role"], ["Role"], ["Role"]])
    expect(changed).toEqual(["Role"])
  })

  it("doesn't hold up other tables, and changes that arrive meanwhile share its retry", async () => {
    let isDown = true
    invalidate.mockImplementation(async (table) => {
      if (isDown && table === "Role") throw new Error("no connection")
    })
    change("Role")
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 50; i++) change("Role")
    change("Product")
    await vi.advanceTimersByTimeAsync(0)
    expect(changed).toEqual(["Product"])
    expect(invalidate).toHaveBeenCalledTimes(2)
    isDown = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(changed).toEqual(["Product", "Role"])
  })

  it("stops once the app closes", async () => {
    invalidate.mockRejectedValue(new Error("no connection"))
    change("Role")
    await vi.advanceTimersByTimeAsync(0)
    await app.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(changed).toEqual([])
  })

  it("after a reconnect holds back `reconnect` until the whole cache is dropped", async () => {
    const onReconnect = vi.fn()
    dbEvents.once("reconnect", onReconnect)
    invalidateAll.mockRejectedValueOnce(new Error("no connection"))
    connection(0).emit("error", new Error("dropped"))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(invalidateAll).toHaveBeenCalledTimes(1)
    expect(onReconnect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onReconnect).toHaveBeenCalledTimes(1)
  })
})

describe("a lost connection", () => {
  it("that reports several errors is replaced by one", async () => {
    connection(0).emit("error", new Error("terminating connection"))
    connection(0).emit("error", new Error("Connection terminated unexpectedly"))
    await vi.advanceTimersByTimeAsync(60_000)
    connection(0).emit("error", new Error("late"))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connections).toHaveLength(2)
    expect(connection(0).end).toHaveBeenCalledTimes(1)
    expect(connection(1).end).not.toHaveBeenCalled()
  })

  it("that drops again while it LISTENs is replaced by one", async () => {
    connection(0).emit("error", new Error("dropped"))
    // As pg does: the running query fails and the client reports the error too.
    onListen.run = async () => {
      connection(1).emit("error", new Error("dropped"))
      throw new Error("dropped")
    }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(connections).toHaveLength(2)
    onListen.run = async () => {}
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connections).toHaveLength(3)
    change("Product", 2)
    await vi.advanceTimersByTimeAsync(0)
    expect(changed).toEqual(["Product"])
  })
})
