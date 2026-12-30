import type { QuotationStatus } from "#generated/prisma/client.js"
import { AppError } from "#http/errors.js"
import { STATUS_WORDS } from "./repair-quotations.rules.js"

/** The status of a repair's or warranty claim's quotation doesn't allow the action (repair-quotations.rules.ts, ALLOWED_FROM). */
export class QuotationStatusError extends AppError {
  constructor(number: string, status: QuotationStatus, action: string) {
    super(409, "QUOTATION_STATUS", `${number} is ${STATUS_WORDS[status]}, so it can't be ${action}`, { status })
  }
}

/**
 * A repair or warranty claim (`documentNumber`) has an open quotation: at most one at a time, its invoice is made from it,
 * and its job or claim isn't cancelled meanwhile (`next` says what to do instead).
 */
export class QuotationOpenError extends AppError {
  constructor(documentNumber: string, quotationNumber: string, next: string) {
    super(409, "QUOTATION_OPEN", `${documentNumber} has quotation ${quotationNumber}, not invoiced yet: ${next}`, { quotationNumber })
  }
}

/** The repair's spare parts are no longer the ones quoted. */
export class PartsChangedError extends AppError {
  constructor(repairNumber: string, quotationNumber: string, isConfirmed: boolean) {
    const next = isConfirmed ? "undo its confirmation and update it first" : "update it first"
    super(409, "PARTS_CHANGED", `The spare parts of ${repairNumber} changed after quotation ${quotationNumber} was made: ${next}`, { quotationNumber })
  }
}

/** An invoice made from a quotation keeps what the customer agreed. */
export class QuotedInvoiceError extends AppError {
  constructor(invoiceNumber: string, quotationNumber: string) {
    super(
      409,
      "QUOTED_INVOICE",
      `${invoiceNumber} was made from quotation ${quotationNumber}, so its customer, products, prices and charge can't be changed. Cancel it to invoice other prices`,
      { quotationNumber },
    )
  }
}

/** An imported quotation that names no repair or claim can only be read and cancelled. */
export class QuotationWithoutDocumentError extends AppError {
  constructor(quotationNumber: string, document: "repair" | "warranty claim") {
    super(409, "QUOTATION_WITHOUT_DOCUMENT", `${quotationNumber} is from the old system and names no ${document}, so it can only be cancelled`)
  }
}
