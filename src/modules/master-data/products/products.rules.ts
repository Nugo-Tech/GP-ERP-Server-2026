import type { TrackingType } from "#generated/prisma/client.js"
import { BadRequestError } from "#http/errors.js"
import type { StockAdjustmentChange } from "./products.schema.js"

/** 400 for a serial-tracked product sold in fractions: a unit with a serial number is always whole. */
export function assertFractionsAllowed({ trackingType, soldInFractions }: { trackingType: TrackingType; soldInFractions: boolean }) {
  if (trackingType !== "serial" || !soldInFractions) return
  const problem = "Only a product counted by quantity can be sold in fractions"
  throw new BadRequestError(problem, { fields: { soldInFractions: problem } })
}

/** How stock on hand in the warehouse changes: + adds, - takes; registering serials for counted stock changes nothing. */
export function stockChangeOf({ quantity, add, remove }: StockAdjustmentChange) {
  if (quantity !== undefined) return quantity
  if (add) return add.length
  if (remove) return -remove.length
  return 0
}
