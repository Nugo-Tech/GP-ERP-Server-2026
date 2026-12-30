import { expect } from "vitest"
import { Prisma } from "#generated/prisma/client.js"

// Money and quantities are Decimals. With this, toEqual, toMatchObject and toHaveBeenCalledWith compare one by its value,
// so a test can say `stockAvailable: 5` or `quantity: 1.5`. toBe still needs .toNumber().
function decimalEquality(a: unknown, b: unknown) {
  const isDecimal = Prisma.Decimal.isDecimal
  if (isDecimal(a) && (isDecimal(b) || typeof b === "number")) return a.equals(b)
  if (isDecimal(b) && typeof a === "number") return b.equals(a)
  return undefined
}

expect.addEqualityTesters([decimalEquality])
