import { logger } from "#core/logger.js"
import { getSettings, today } from "#modules/admin/settings/settings.service.js"
import { updateCustomerActivity } from "#modules/master-data/customers/customers.service.activity.js"

// Jobs that run at midnight in the company's timezone. A check every minute sees the day change, so a new timezone in
// Settings or a computer that slept needs no special handling, and a job that failed is tried again a minute later.
// Started by server.ts, not by the app, so tests don't run it. If the server is down at midnight, the next one catches up.

const CHECK_EVERY_MS = 60_000

const log = logger.child({ module: "schedules" })

/** Starts the midnight jobs. Returns a function that stops them. */
export function startSchedules(): () => void {
  let lastRunDay: number | undefined
  const runIfNewDay = async () => {
    const day = today((await getSettings()).timezone).getTime()
    lastRunDay ??= day // on start: wait for the next midnight
    if (day === lastRunDay) return
    await updateCustomerActivity()
    lastRunDay = day
  }
  const check = () => void runIfNewDay().catch((err: unknown) => log.error({ err }, "midnight jobs failed"))
  check()
  const timer = setInterval(check, CHECK_EVERY_MS)
  timer.unref()
  return () => clearInterval(timer)
}
