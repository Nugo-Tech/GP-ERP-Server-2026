import type { CreditNoteStatus } from "#generated/prisma/client.js"
import { AppError } from "#http/errors.js"

/** The invoice, or its goods, can't be credited (credit-notes.rules.ts says why). */
export class CreditNoteInvoiceError extends AppError {
  constructor(message: string) {
    super(409, "CREDIT_NOTE_INVOICE", message)
  }
}

/** More goods or money than the invoice still has to credit. */
export class CreditLimitError extends AppError {
  constructor(message: string) {
    super(409, "CREDIT_LIMIT", message)
  }
}

/** The units picked for a returned line don't fit it. */
export class ReturnedUnitsError extends AppError {
  constructor(message: string) {
    super(409, "RETURNED_UNITS", message)
  }
}

/** Editing is for pending and rejected credit notes only. */
export class CreditNoteNotEditableError extends AppError {
  constructor(number: string, status: CreditNoteStatus) {
    super(409, "CREDIT_NOTE_NOT_EDITABLE", `${number} is ${status}, so it can't be edited`)
  }
}

/** Approving and rejecting are for pending credit notes only. */
export class CreditNoteNotPendingError extends AppError {
  constructor(number: string, status: CreditNoteStatus) {
    super(409, "CREDIT_NOTE_NOT_PENDING", `${number} is ${status}, not pending`)
  }
}

/** Once approved, the goods and the money moved: the note stays as it is. */
export class CreditNoteNotCancellableError extends AppError {
  constructor(number: string, status: CreditNoteStatus) {
    super(
      409,
      "CREDIT_NOTE_NOT_CANCELLABLE",
      status === "approved"
        ? `${number} is approved: its stock and amounts are counted, so it can't be cancelled`
        : `${number} is already cancelled`,
    )
  }
}
