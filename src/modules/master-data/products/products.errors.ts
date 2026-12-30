import { AppError } from "#http/errors.js"

/** New units are added or registered only for a serial-tracked product (any product's units can be removed). */
export class TrackingMismatchError extends AppError {
  constructor(sku: string) {
    super(409, "TRACKING_MISMATCH", `${sku} is counted by quantity: add stock to it with a quantity`)
  }
}

export class ProductDeletedError extends AppError {
  constructor(sku: string) {
    super(409, "PRODUCT_DELETED", `${sku} is deleted, so its stock can't be changed`)
  }
}

/** A product in use always has an active category, so it can't come back into a deleted one. */
export class ProductCategoryDeletedError extends AppError {
  constructor(sku: string, category: string) {
    super(409, "PRODUCT_CATEGORY_DELETED", `${sku} can't be restored because its category "${category}" is deleted: restore the category first, or pick another one`)
  }
}

/** A product still holding stock can't be deleted: its stock is adjusted out first, so no stock hides behind a deleted product. */
export class ProductHasStockError extends AppError {
  constructor(sku: string, onHand: number, inTransit: number) {
    super(
      409,
      "PRODUCT_HAS_STOCK",
      `${sku} still has ${onHand} on hand${inTransit > 0 ? ` and ${inTransit} in transit` : ""}: adjust its stock to 0 before deleting it`,
      { onHand, inTransit },
    )
  }
}

/** "Sold in fractions" can't be taken off while a part of a unit is in stock: it could never leave as whole units. */
export class ProductHasFractionsError extends AppError {
  constructor(sku: string) {
    super(409, "PRODUCT_HAS_FRACTIONS", `${sku} has a part of a unit in stock: adjust its stock to whole units before taking off "Sold in fractions"`)
  }
}

/** Only a pending adjustment can be approved, rejected or cancelled: a decided one has already done what it does. */
export class StockAdjustmentNotPendingError extends AppError {
  constructor(id: number, status: string) {
    super(409, "STOCK_ADJUSTMENT_NOT_PENDING", `Stock adjustment ${id} is ${status}, not waiting for approval`, { status })
  }
}

export class NotAdjustmentRequesterError extends AppError {
  constructor(id: number) {
    super(403, "NOT_ADJUSTMENT_REQUESTER", `Only the one who asked for stock adjustment ${id} can cancel it`)
  }
}
