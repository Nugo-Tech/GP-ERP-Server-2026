import { db } from "#core/db.js"
import { Prisma } from "#generated/prisma/client.js"
import { getSettings } from "#modules/admin/settings/settings.service.js"
import { assertMonth, averagePerDay, daysOf, MONTHS, monthsUpTo, percentChange, percentOf } from "./sales-summary.rules.js"
import type { SalesSummaryQuery } from "./sales-summary.schema.js"

type DayRow = { day: string; count: number; net: Prisma.Decimal; vat: Prisma.Decimal; total: Prisma.Decimal }

/**
 * What the figures are made of: the sales, cancels and credit notes of each day from `firstMonth` to the end of `month`,
 * and the net sales of `month` by category and by its 10 best customers.
 */
async function readSales(query: SalesSummaryQuery, { firstMonth, month, timezone }: { firstMonth: string; month: string; timezone: string }) {
  const start = Prisma.sql`((${firstMonth} || '-01')::date::timestamp AT TIME ZONE ${timezone})`
  const monthStart = Prisma.sql`((${month} || '-01')::date::timestamp AT TIME ZONE ${timezone})`
  const end = Prisma.sql`(((${month} || '-01')::date + interval '1 month')::timestamp AT TIME ZONE ${timezone})`
  const filters = Prisma.sql`i."isDeleted" = false AND i.type::text = ANY(${query.types})
    ${query.branchId === undefined ? Prisma.empty : Prisma.sql`AND i."branchId" = ${query.branchId}`}
    ${query.salesPersonId === undefined ? Prisma.empty : Prisma.sql`AND c."salesPersonId" = ${query.salesPersonId}`}`
  const sold = (from: Prisma.Sql) =>
    Prisma.sql`i.status IN ('finalized', 'cancelledAfterFinalized') AND i."finalizedAt" >= ${from} AND i."finalizedAt" < ${end}`
  const cancelled = (from: Prisma.Sql) =>
    Prisma.sql`i.status = 'cancelledAfterFinalized' AND i."cancelledAt" >= ${from} AND i."cancelledAt" < ${end}`
  const byDay = (date: string, when: Prisma.Sql) => db.$queryRaw<DayRow[]>`
    SELECT to_char(i.${Prisma.raw(`"${date}"`)} AT TIME ZONE ${timezone}, 'YYYY-MM-DD') AS day, count(*)::int AS count,
           sum(i."grandTotal" - i."taxTotal") AS net, sum(i."taxTotal") AS vat, sum(i."grandTotal") AS total
    FROM "Invoice" i JOIN "Customer" c ON c.id = i."customerId"
    WHERE ${filters} AND ${when}
    GROUP BY day`
  // Under its invoice's branch, type and customer, so each group's sales are its invoices less its credit notes.
  const credited = (from: Prisma.Sql) =>
    Prisma.sql`cn.status = 'approved' AND NOT cn."isDeleted" AND cn."approvedAt" >= ${from} AND cn."approvedAt" < ${end}`
  const signedNet = (net: Prisma.Sql) =>
    Prisma.sql`coalesce(sum(${net}) FILTER (WHERE ${sold(monthStart)}), 0) - coalesce(sum(${net}) FILTER (WHERE ${cancelled(monthStart)}), 0)`

  const [salesDays, cancelledDays, creditedDays, categories, customers] = await Promise.all([
    byDay("finalizedAt", sold(start)),
    byDay("cancelledAt", cancelled(start)),
    db.$queryRaw<DayRow[]>`
      SELECT to_char(cn."approvedAt" AT TIME ZONE ${timezone}, 'YYYY-MM-DD') AS day, count(*)::int AS count,
             sum(cn."grandTotal" - cn."taxTotal") AS net, sum(cn."taxTotal") AS vat, sum(cn."grandTotal") AS total
      FROM "CreditNote" cn JOIN "Invoice" i ON i.id = cn."invoiceId" JOIN "Customer" c ON c.id = i."customerId"
      WHERE ${filters} AND ${credited(start)}
      GROUP BY day`,
    db.$queryRaw<{ name: string; net: Prisma.Decimal }[]>`
      WITH products AS (
        SELECT it."productId", ${signedNet(Prisma.sql`it."lineTotal" - it."taxAmount"`)} AS net
        FROM "Invoice" i JOIN "Customer" c ON c.id = i."customerId"
        JOIN "InvoiceItem" it ON it."invoiceId" = i.id AND it."isDeleted" = false
        WHERE ${filters} AND ((${sold(monthStart)}) OR (${cancelled(monthStart)}))
        GROUP BY 1
        UNION ALL
        SELECT it."productId", -sum(it."lineTotal" - it."taxAmount")
        FROM "CreditNote" cn JOIN "Invoice" i ON i.id = cn."invoiceId" JOIN "Customer" c ON c.id = i."customerId"
        JOIN "CreditNoteItem" it ON it."creditNoteId" = cn.id AND it."isDeleted" = false AND NOT it."isServiceCharge"
        WHERE ${filters} AND ${credited(monthStart)}
        GROUP BY 1
      )
      SELECT coalesce(cat.name, 'No category') AS name, sum(s.net) AS net
      FROM products s JOIN "Product" p ON p.id = s."productId" LEFT JOIN "Category" cat ON cat.id = p."categoryId"
      GROUP BY 1
      ORDER BY net DESC, name`,
    db.$queryRaw<{ id: string; name: string; salesPerson: string | null; net: Prisma.Decimal; invoiceCount: number }[]>`
      WITH customers AS (
        SELECT i."customerId", ${signedNet(Prisma.sql`i."grandTotal" - i."taxTotal"`)} AS net,
               count(*) FILTER (WHERE ${sold(monthStart)}) AS invoices
        FROM "Invoice" i JOIN "Customer" c ON c.id = i."customerId"
        WHERE ${filters} AND ((${sold(monthStart)}) OR (${cancelled(monthStart)}))
        GROUP BY 1
        UNION ALL
        SELECT i."customerId", -sum(cn."grandTotal" - cn."taxTotal"), 0
        FROM "CreditNote" cn JOIN "Invoice" i ON i.id = cn."invoiceId" JOIN "Customer" c ON c.id = i."customerId"
        WHERE ${filters} AND ${credited(monthStart)}
        GROUP BY 1
      )
      SELECT c.id, c.name, u.name AS "salesPerson", sum(s.net) AS net, sum(s.invoices)::int AS "invoiceCount"
      FROM customers s JOIN "Customer" c ON c.id = s."customerId" LEFT JOIN "User" u ON u.id = c."salesPersonId"
      GROUP BY c.id, u.name
      ORDER BY net DESC, c.name
      LIMIT 10`,
  ])
  return { salesDays, cancelledDays, creditedDays, categories, customers }
}

function sumOf(rows: DayRow[]) {
  return rows.reduce(
    (sum, row) => ({ count: sum.count + row.count, net: sum.net.plus(row.net), vat: sum.vat.plus(row.vat), total: sum.total.plus(row.total) }),
    { count: 0, net: zero(), vat: zero(), total: zero() },
  )
}

function money(amount: Prisma.Decimal) {
  return amount.toFixed(2)
}

function zero() {
  return new Prisma.Decimal(0)
}

export async function salesSummary(query: SalesSummaryQuery) {
  const { timezone } = await getSettings()
  const [now] = await db.$queryRaw<{ today: string }[]>`SELECT to_char(now() AT TIME ZONE ${timezone}, 'YYYY-MM-DD') AS today`
  if (!now) throw new Error("Today could not be worked out")
  const month = query.month ?? now.today.slice(0, 7)
  assertMonth(month, now.today.slice(0, 7))

  // One month more than shown, so the oldest shown month has a change too.
  const months = monthsUpTo(month, MONTHS + 1)
  const { salesDays, cancelledDays, creditedDays, categories, customers } = await readSales(query, { firstMonth: months.at(-1)!, month, timezone })

  const monthRows = months.map((each) => {
    const sales = sumOf(salesDays.filter((row) => row.day.startsWith(each)))
    const cancels = sumOf(cancelledDays.filter((row) => row.day.startsWith(each)))
    const credits = sumOf(creditedDays.filter((row) => row.day.startsWith(each)))
    return {
      month: each,
      invoiceCount: sales.count,
      cancelledCount: cancels.count,
      creditNoteCount: credits.count,
      salesNet: sales.net,
      cancelledNet: cancels.net,
      creditedNet: credits.net,
      net: sales.net.minus(cancels.net).minus(credits.net),
      vat: sales.vat.minus(cancels.vat).minus(credits.vat),
      totalWithVat: sales.total.minus(cancels.total).minus(credits.total),
    }
  })
  const shown = monthRows.slice(0, MONTHS).map((row, index) => ({ ...row, changePercent: percentChange(row.net, monthRows[index + 1]!.net) }))
  const chosen = shown[0]!

  const daysIn = (each: string) =>
    daysOf(each, now.today).map((date) => {
      const sales = salesDays.find((row) => row.day === date)
      const cancels = cancelledDays.find((row) => row.day === date)
      const credits = creditedDays.find((row) => row.day === date)
      const salesNet = sales?.net ?? zero()
      return { date, salesNet, net: salesNet.minus(cancels?.net ?? zero()).minus(credits?.net ?? zero()) }
    })
  const days = daysIn(month)
  const daysWithSales = days.filter((day) => !day.salesNet.isZero()).length
  const highestDay = daysWithSales === 0 ? null : days.reduce((best, day) => (day.net.gt(best.net) ? day : best))

  return {
    month,
    months: shown.map((row) => ({
      ...row,
      salesNet: money(row.salesNet),
      cancelledNet: money(row.cancelledNet),
      creditedNet: money(row.creditedNet),
      net: money(row.net),
      vat: money(row.vat),
      totalWithVat: money(row.totalWithVat),
      days: daysIn(row.month).map((day) => ({ date: day.date, net: money(day.net) })),
    })),
    totals: {
      net: money(chosen.net),
      vat: money(chosen.vat),
      totalWithVat: money(chosen.totalWithVat),
      invoiceCount: chosen.invoiceCount,
      cancelledCount: chosen.cancelledCount,
      cancelledNet: money(chosen.cancelledNet),
      creditNoteCount: chosen.creditNoteCount,
      creditedNet: money(chosen.creditedNet),
      growthPercent: chosen.changePercent,
      averagePerDay: money(averagePerDay(chosen.net, daysWithSales)),
      highestDay: highestDay && { date: highestDay.date, net: money(highestDay.net) },
      daysWithSales,
    },
    days: days.map((day) => ({ date: day.date, net: money(day.net) })),
    categories: categories.map((row) => ({ name: row.name, net: money(row.net), percentOfMonth: percentOf(row.net, chosen.net) })),
    customers: customers.map((row) => ({ ...row, net: money(row.net) })),
  }
}
