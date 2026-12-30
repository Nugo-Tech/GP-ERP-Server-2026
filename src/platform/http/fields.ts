import { z } from "zod"
import { Prisma } from "#generated/prisma/client.js"

// Reusable zod field types, so services can return Prisma rows as-is (no mapping to DTOs).
//
//   Dates:  use z.date() in response schemas — sent as ISO strings, documented as date-time.
//   Money:  use money — Prisma Decimal ↔ JSON number.
//   Quantities: use quantity (responses) and quantityInput (bodies) — Prisma Decimal ↔ JSON number.
//   Counters: use bigintNumber — Prisma BigInt ↔ JSON number.

/** Prisma Decimal column. Responses send a JSON number; request bodies accept a number and give you a Decimal. */
export const money = z
  .codec(z.number(), z.instanceof(Prisma.Decimal), {
    decode: (n) => new Prisma.Decimal(n),
    encode: (d) => d.toNumber(),
  })
  .meta({ type: "number", example: 1250.5 })

const quantityOf = (allowed: z.ZodType<number, number>) =>
  z.codec(allowed, z.instanceof(Prisma.Decimal), {
    decode: (n) => new Prisma.Decimal(n),
    encode: (d) => d.toNumber(),
  })

/** Whether a number has at most 2 decimals, what a quantity column keeps. */
export const hasQuantityDecimals = (n: number) => new Prisma.Decimal(n).decimalPlaces() <= 2

// `abort`: a wrong quantity stops there, so a list's own checks (which use the Decimal) never see the plain number.
const sentQuantity = z
  .number()
  .max(1_000_000, { abort: true })
  .refine(hasQuantityDecimals, { error: "Use at most 2 decimals", abort: true })

/** A Prisma Decimal(12, 2) quantity in a response: a JSON number. */
export const quantity = quantityOf(z.number()).meta({ type: "number", example: 1.5 })

/**
 * A quantity a client sends, more than 0. Only a product sold in fractions may have decimals: the service checks it
 * (assertQuantityFits, #money/quantities.ts).
 */
export const quantityInput = quantityOf(sentQuantity.positive({ error: "Must be more than 0", abort: true })).meta({ type: "number", exclusiveMinimum: 0, maximum: 1_000_000, example: 1.5 })

/** The same, where 0 means none. */
export const quantityOrNoneInput = quantityOf(sentQuantity.nonnegative({ abort: true })).meta({ type: "number", minimum: 0, maximum: 1_000_000, example: 1.5 })

/** Prisma BigInt counter (e.g. Product.stockVersion). Sent as a JSON number, which is exact up to 2^53. */
export const bigintNumber = z
  .codec(z.number().int().nonnegative(), z.bigint(), {
    decode: (n) => BigInt(n),
    encode: (b) => Number(b),
  })
  .meta({ type: "integer", example: 1042 })

/** `:id` route param for uuid primary keys. */
export const idParams = z.object({ id: z.uuid() })

/** A @db.Date column: "2026-11-04" in requests and responses, a Date at UTC midnight in code. */
export const dateOnly = z
  .codec(z.iso.date(), z.date(), {
    decode: (day) => new Date(`${day}T00:00:00.000Z`),
    encode: (date) => date.toISOString().slice(0, 10),
  })
  .meta({ type: "string", format: "date", example: "2026-11-04" })
