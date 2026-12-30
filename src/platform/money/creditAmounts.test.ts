import { describe, expect, it } from "vitest"
import { creditForAmount, creditForQuantity, leftToCredit, type CreditFigures } from "./creditAmounts.js"

const NOTHING: CreditFigures = { quantity: 0n, subtotal: 0n, discount: 0n, vat: 0n, total: 0n }
const line = (quantity: bigint, subtotal: bigint, discount: bigint, vat: bigint): CreditFigures => ({ quantity, subtotal, discount, vat, total: subtotal - discount + vat })
const add = (a: CreditFigures, b: CreditFigures): CreditFigures => ({
  quantity: a.quantity + b.quantity,
  subtotal: a.subtotal + b.subtotal,
  discount: a.discount + b.discount,
  vat: a.vat + b.vat,
  total: a.total + b.total,
})

/** The same numbers on every run, so a failure can be repeated. */
function numbers(seed: number) {
  let state = seed
  return (max: number) => {
    state = (state * 48271) % 2147483647
    return state % max
  }
}

function expectSound(credit: CreditFigures, left: CreditFigures) {
  expect(credit.total).toBe(credit.subtotal - credit.discount + credit.vat)
  expect(credit.discount).toBeLessThanOrEqual(credit.subtotal)
  for (const field of ["subtotal", "discount", "vat", "total"] as const) {
    expect(credit[field]).toBeGreaterThanOrEqual(0n)
    expect(credit[field]).toBeLessThanOrEqual(left[field])
  }
}

describe("creditAmounts", () => {
  it("gives three units of 100.00 back as 33.33, 33.34 and 33.33", () => {
    const charged = line(3n, 10000n, 0n, 0n)
    const first = creditForQuantity(charged, 1n)
    const second = creditForQuantity(leftToCredit(charged, first), 1n)
    const third = creditForQuantity(leftToCredit(charged, add(first, second)), 1n)
    expect([first.total, second.total, third.total]).toEqual([3333n, 3334n, 3333n])
  })

  it("splits an amount into its VAT and discount like the line", () => {
    // 1,000.00 less 10%, VAT 18%: 1,062.00. Half of it back.
    expect(creditForAmount(line(1n, 100000n, 10000n, 16200n), 53100n)).toEqual({ quantity: 0n, subtotal: 50000n, discount: 5000n, vat: 8100n, total: 53100n })
  })

  it("credits a whole line exactly, however it is split into returns", () => {
    const next = numbers(20261229)
    for (let round = 0; round < 4000; round++) {
      const quantity = BigInt(1 + next(40))
      const subtotal = BigInt(next(50_000_000))
      const discount = (subtotal * BigInt(next(101))) / 100n
      // Not quantity × price, and a VAT that isn't exactly 18%: imported lines are like that.
      const charged = line(quantity, subtotal, discount, ((subtotal - discount) * BigInt(next(2000))) / 10000n)
      let credited = NOTHING
      while (credited.quantity < quantity) {
        const left = leftToCredit(charged, credited)
        const credit = creditForQuantity(left, 1n + BigInt(next(Number(left.quantity))))
        expectSound(credit, left)
        credited = add(credited, credit)
      }
      expect(credited).toEqual(charged)
    }
  })

  it("stays exact when price corrections, returns and cancelled notes are mixed", () => {
    const next = numbers(7)
    for (let round = 0; round < 4000; round++) {
      const quantity = BigInt(1 + next(12))
      const subtotal = BigInt(1 + next(9_000_000))
      const discount = (subtotal * BigInt(next(60))) / 100n
      const charged = line(quantity, subtotal, discount, ((subtotal - discount) * 1800n + 5000n) / 10000n)
      const live: CreditFigures[] = []
      const credited = () => live.reduce(add, NOTHING)
      for (let step = 0; step < 6; step++) {
        const left = leftToCredit(charged, credited())
        const choice = next(3)
        if (choice === 0 && live.length > 0) live.splice(next(live.length), 1) // cancelled or rejected
        else if (choice === 1 && left.total > 0n) {
          const credit = creditForAmount(left, 1n + BigInt(next(Number(left.total))))
          expectSound(credit, left)
          live.push(credit)
        } else if (left.quantity > 0n) {
          const credit = creditForQuantity(left, 1n + BigInt(next(Number(left.quantity))))
          expectSound(credit, left)
          live.push(credit)
        }
      }
      // Whatever is left: the rest of the money when no goods are left, else the rest of the goods.
      const left = leftToCredit(charged, credited())
      if (left.quantity > 0n) live.push(creditForQuantity(left, left.quantity))
      else if (left.total > 0n) live.push(creditForAmount(left, left.total))
      const { quantity: _, ...amounts } = credited()
      const { quantity: __, ...chargedAmounts } = charged
      expect(amounts).toEqual(chargedAmounts)
    }
  })

  it("credits nothing for a free line, but still takes its goods back", () => {
    expect(creditForQuantity(line(2n, 50000n, 50000n, 0n), 1n)).toEqual({ quantity: 1n, subtotal: 25000n, discount: 25000n, vat: 0n, total: 0n })
    expect(() => creditForAmount(line(2n, 50000n, 50000n, 0n), 1n)).toThrow()
  })

  it("leaves nothing, never a minus, on a line an old note credited beyond what was charged", () => {
    const left = leftToCredit(line(3n, 30000n, 1000n, 5220n), line(5n, 50000n, 0n, 9000n))
    expect(left).toEqual({ quantity: 0n, subtotal: 1000n, discount: 1000n, vat: 0n, total: 0n })
  })

  it("refuses more than is left, and nothing at all", () => {
    const left = line(2n, 10000n, 0n, 1800n)
    for (const quantity of [0n, -1n, 3n]) expect(() => creditForQuantity(left, quantity)).toThrow()
    for (const total of [0n, -1n, 11801n]) expect(() => creditForAmount(left, total)).toThrow()
  })
})
