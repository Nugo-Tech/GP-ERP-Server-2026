import { dbEvents, listenTo } from "#cache/db-events.plugin.js"
import { logger } from "#core/logger.js"

// Live warranty quotations. After every committed insert or update of a Quotation row of type warranty, from any writer, its
// trigger Quotation_notify_warranty_quotation_change (migration 20261229170100_after_sales_quotations) sends the id on this channel,
// and db-events passes it on. Clients then reload just those rows (GET /api/v1/warranty-quotations/by-ids). Postgres doesn't
// store notifications: the ones sent while this server was disconnected are covered by the stream's `resync`
// (modules/system/events).
export const WARRANTY_QUOTATION_CHANGE_CHANNEL = "warranty_quotation_change"

const log = logger.child({ module: "warranty-quotations" })

/** Calls `onChange` with the id of every warranty quotation that changes. Returns a function that stops watching. */
export async function watchWarrantyQuotationChanges(onChange: (id: number) => void): Promise<() => void> {
  const onNotification = (channel: string, payload: string) => {
    if (channel !== WARRANTY_QUOTATION_CHANGE_CHANNEL) return
    const id = parseWarrantyQuotationChange(payload)
    if (id !== null) onChange(id)
    else log.error({ payload }, "ignored an invalid warranty_quotation_change notification")
  }

  dbEvents.on("notification", onNotification)
  await listenTo(WARRANTY_QUOTATION_CHANGE_CHANNEL)
  return () => {
    dbEvents.off("notification", onNotification)
  }
}

/** The trigger's payload (the quotation's id as text), or null if it isn't one. */
export function parseWarrantyQuotationChange(payload: string): number | null {
  if (!/^[1-9]\d*$/.test(payload)) return null
  const id = Number(payload)
  return Number.isSafeInteger(id) ? id : null
}
