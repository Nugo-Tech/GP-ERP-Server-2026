import { describe, expect, it } from "vitest"
import { assertAmountRange, assertLineCount, assertPeriod } from "../item-report.rules.js"
import { MAX_LINES } from "../item-report.schema.js"

describe("item report limits", () => {
  it("takes a period of up to a year, leap years included", () => {
    expect(() => assertPeriod("2026-12-01", "2026-12-31")).not.toThrow()
    expect(() => assertPeriod("2028-01-01", "2028-12-31")).not.toThrow()
    expect(() => assertPeriod("2026-12-21", "2026-12-21")).not.toThrow()
  })

  it("refuses a period over a year or backwards", () => {
    expect(() => assertPeriod("2026-01-01", "2027-01-02")).toThrow("one year or less")
    expect(() => assertPeriod("2026-12-31", "2026-12-01")).toThrow("on or before")
  })

  it("refuses more lines than the report shows", () => {
    expect(() => assertLineCount(MAX_LINES)).not.toThrow()
    expect(() => assertLineCount(MAX_LINES + 1)).toThrow("Choose a shorter period")
  })

  it("refuses an amount range whose lowest is above its highest", () => {
    expect(() => assertAmountRange("10000", "50000")).not.toThrow()
    expect(() => assertAmountRange("10000.50", "10000.50")).not.toThrow()
    expect(() => assertAmountRange("10000", undefined)).not.toThrow()
    expect(() => assertAmountRange("50000", "9999.99")).toThrow("at most the highest")
  })
})
