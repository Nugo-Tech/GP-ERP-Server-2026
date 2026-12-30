import { describe, expect, it } from "vitest"
import { z } from "zod"
import { Prisma } from "#generated/prisma/client.js"
import { quantity, quantityInput, quantityOrNoneInput } from "#http/fields.js"
import { assertQuantityFits, sumQuantities } from "./quantities.js"

const d = (value: number | string) => new Prisma.Decimal(value)

describe("quantities", () => {
  it("add up exactly", () => {
    expect(sumQuantities([d("0.1"), d("0.2"), 3]).toString()).toBe("3.3")
    expect(sumQuantities([]).toNumber()).toBe(0)
  })

  it("have decimals only for a product sold in fractions", () => {
    expect(() => assertQuantityFits({ sku: "CABLE", soldInFractions: true }, d("1.5"))).not.toThrow()
    expect(() => assertQuantityFits({ sku: "FAN", soldInFractions: false }, d("2.00"))).not.toThrow()
    expect(() => assertQuantityFits({ sku: "FAN", soldInFractions: false }, d("1.5"))).toThrow("FAN is sold in whole units, so its quantity can't be 1.5")
  })

  it("are sent and received as JSON numbers", () => {
    expect(z.encode(quantity, d("1.50"))).toBe(1.5)
    expect(quantityInput.parse(1.5).toString()).toBe("1.5")
    expect(quantityOrNoneInput.parse(0).toString()).toBe("0")
  })

  it.each([0, -1, 1.505, 1_000_001, "1", null])("a client can't send %s", (value) => {
    expect(quantityInput.safeParse(value).success).toBe(false)
  })
})
