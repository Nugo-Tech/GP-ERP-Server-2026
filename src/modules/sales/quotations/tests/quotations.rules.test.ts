import { describe, expect, it } from "vitest"
import { cancelledStatusOf, confirmedStatuses, editableStatuses, openQuotationStatuses } from "../quotations.rules.js"

describe("the statuses a quotation is open in", () => {
  it("are the editable and the confirmed ones", () => {
    expect([...openQuotationStatuses].sort()).toEqual([...editableStatuses, ...confirmedStatuses].sort())
  })
})

describe("cancelledStatusOf", () => {
  it("says the stage it was cancelled at", () => {
    expect(cancelledStatusOf("active")).toBe("cancelled")
    expect(cancelledStatusOf("expired")).toBe("cancelled")
    expect(cancelledStatusOf("paymentConfirmed")).toBe("cancelledAfterPayment")
    expect(cancelledStatusOf("creditConfirmed")).toBe("cancelledAfterCredit")
    expect(cancelledStatusOf("invoiceCreated")).toBe("cancelledAfterFinalized")
  })
})
