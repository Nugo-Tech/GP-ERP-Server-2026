import { describe, expect, it } from "vitest"
import { parseWarrantyQuotationChange } from "../warranty-quotations.events.js"

// notify_document_change() sends NEW."id"::text (migration 20261229170100_after_sales_quotations).
describe("parseWarrantyQuotationChange", () => {
  it("reads the trigger's payload", () => {
    expect(parseWarrantyQuotationChange("2604")).toBe(2604)
  })

  it.each([
    ["empty", ""],
    ["not a number", "QT26DEC01000001"],
    ["zero", "0"],
    ["negative", "-3"],
    ["fractional", "1.5"],
    ["JSON", JSON.stringify({ id: 1 })],
    ["too large", "99999999999999999999"],
  ])("rejects %s", (_, text) => {
    expect(parseWarrantyQuotationChange(text)).toBeNull()
  })
})
