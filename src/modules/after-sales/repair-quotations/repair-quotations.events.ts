import { dbEvents, listenTo } from "#cache/db-events.plugin.js"
import { logger } from "#core/logger.js"

// Live repair quotations. After every committed insert or update of a Quotation row of type service, from any writer, its
// trigger Quotation_notify_repair_quotation_change (migration 20261229170100_after_sales_quotations) sends the id on this
// channel, and db-events passes it on. Clients then reload just those rows (GET /api/v1/repair-quotations/by-ids).
// Postgres doesn't store notifications: the ones sent while this server was disconnected are covered by the stream's
// `resync` (modules/system/events).
export const REPAIR_QUOTATION_CHANGE_CHANNEL = "repair_quotation_change"

const log = logger.child({ module: "repair-quotations" })

/** Calls `onChange` with the id of every repair quotation that changes. Returns a function that stops watching. */
export async function watchRepairQuotationChanges(onChange: (id: number) => void): Promise<() => void> {
  const onNotification = (channel: string, payload: string) => {
    if (channel !== REPAIR_QUOTATION_CHANGE_CHANNEL) return
    const id = parseRepairQuotationChange(payload)
    if (id !== null) onChange(id)
    else log.error({ payload }, "ignored an invalid repair_quotation_change notification")
  }

  dbEvents.on("notification", onNotification)
  await listenTo(REPAIR_QUOTATION_CHANGE_CHANNEL)
  return () => {
    dbEvents.off("notification", onNotification)
  }
}

/** The trigger's payload (the quotation's id as text), or null if it isn't one. */
export function parseRepairQuotationChange(payload: string): number | null {
  if (!/^[1-9]\d*$/.test(payload)) return null
  const id = Number(payload)
  return Number.isSafeInteger(id) ? id : null
}
