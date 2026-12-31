import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { getSettings } from "#modules/admin/settings/settings.service.js"
import { updateCustomerActivity } from "#modules/master-data/customers/customers.service.activity.js"
import { startSchedules } from "../schedules.service.js"

vi.mock("#modules/admin/settings/settings.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#modules/admin/settings/settings.service.js")>()),
  getSettings: vi.fn(),
}))
vi.mock("#modules/master-data/customers/customers.service.activity.js", () => ({ updateCustomerActivity: vi.fn() }))

const MINUTE = 60_000
let stop: () => void

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime("2026-12-31T18:00:00Z") // 23:30 in Colombo
  vi.mocked(getSettings).mockResolvedValue({ timezone: "Asia/Colombo" } as Awaited<ReturnType<typeof getSettings>>)
  vi.mocked(updateCustomerActivity).mockReset().mockResolvedValue({ activated: 0, deactivated: 0 })
  stop = startSchedules()
})

afterEach(() => {
  stop()
  vi.useRealTimers()
})

it("runs once at each midnight of the company's timezone, not at start", async () => {
  await vi.advanceTimersByTimeAsync(29 * MINUTE)
  expect(updateCustomerActivity).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2 * MINUTE)
  expect(updateCustomerActivity).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(23 * 60 * MINUTE)
  expect(updateCustomerActivity).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(60 * MINUTE)
  expect(updateCustomerActivity).toHaveBeenCalledTimes(2)
})

it("tries again a minute later when a job fails", async () => {
  vi.mocked(updateCustomerActivity).mockRejectedValueOnce(new Error("database down"))
  await vi.advanceTimersByTimeAsync(30 * MINUTE) // midnight
  expect(updateCustomerActivity).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(5 * MINUTE)
  expect(updateCustomerActivity).toHaveBeenCalledTimes(2)
})
