import { dbEvents, listenTo } from "#cache/db-events.plugin.js"
import { logger } from "#core/logger.js"

// Live credit notes. After every committed insert or update of a CreditNote row, from any writer, its trigger
// (migration 20261229150000_credit_notes) sends the id on this channel, and db-events passes it on. Clients
// then reload just those rows (GET /api/v1/credit-notes/by-ids). Postgres doesn't store notifications: the ones sent
// while this server was disconnected are covered by the stream's `resync` (modules/system/events).
export const CREDIT_NOTE_CHANGE_CHANNEL = "credit_note_change"

const log = logger.child({ module: "credit-notes" })

/** Calls `onChange` with the id of every credit note that changes. Returns a function that stops watching. */
export async function watchCreditNoteChanges(onChange: (id: number) => void): Promise<() => void> {
  const onNotification = (channel: string, payload: string) => {
    if (channel !== CREDIT_NOTE_CHANGE_CHANNEL) return
    const id = parseCreditNoteChange(payload)
    if (id !== null) onChange(id)
    else log.error({ payload }, "ignored an invalid credit_note_change notification")
  }

  dbEvents.on("notification", onNotification)
  await listenTo(CREDIT_NOTE_CHANGE_CHANNEL)
  return () => {
    dbEvents.off("notification", onNotification)
  }
}

/** The trigger's payload (the credit note id as text), or null if it isn't one. */
export function parseCreditNoteChange(payload: string): number | null {
  if (!/^[1-9]\d*$/.test(payload)) return null
  const id = Number(payload)
  return Number.isSafeInteger(id) ? id : null
}
