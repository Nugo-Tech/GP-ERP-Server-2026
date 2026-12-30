import { db } from "#core/db.js"
import { Prisma } from "#generated/prisma/client.js"
import { getSettings } from "#modules/admin/settings/settings.service.js"
import { assertAmountRange, assertPeriod, assertRowCount, statusWhere } from "./invoice-report.rules.js"
import type { InvoiceReportQuery } from "./invoice-report.schema.js"

// The two days' midnights in the company's timezone, worked out by the database like the other date filters.
async function getPeriod({ from, to }: { from: string; to: string }) {
  const { timezone } = await getSettings()
  const [period] = await db.$queryRaw<{ start: Date; end: Date }[]>`
    SELECT (${from}::date::timestamp AT TIME ZONE ${timezone}) AS start,
           ((${to}::date + 1)::timestamp AT TIME ZONE ${timezone}) AS "end"`
  if (!period) throw new Error("The period could not be worked out")
  return period
}

/** Which invoices the filters choose, whatever their date and amount. */
function invoiceFilterWhere({ branch, type, customer, salesManager, paymentMethod }: InvoiceReportQuery) {
  return {
    isDeleted: false,
    ...(branch === undefined ? {} : { branchId: branch }),
    ...(type === undefined ? {} : { type }),
    ...(customer === undefined ? {} : { customerId: customer }),
    ...(salesManager === undefined ? {} : { salesManagerId: salesManager }),
    ...(paymentMethod === undefined ? {} : { paymentMethod }),
  } satisfies Prisma.InvoiceWhereInput
}

/** The amount filter goes by each document's own total: an invoice's, or a credit note's. */
function grandTotalWhere({ minAmount, maxAmount }: InvoiceReportQuery) {
  if (minAmount === undefined && maxAmount === undefined) return {}
  return { grandTotal: { ...(minAmount === undefined ? {} : { gte: minAmount }), ...(maxAmount === undefined ? {} : { lte: maxAmount }) } }
}

/** The invoices the report lists. Refuses a period, amount range or number of invoices the report doesn't take. */
async function invoiceWhere(query: InvoiceReportQuery) {
  const { from, to, minAmount, maxAmount } = query
  assertPeriod(from, to)
  assertAmountRange(minAmount, maxAmount)
  const { start, end } = await getPeriod(query)
  const where = { ...statusWhere(query.status, start, end), ...invoiceFilterWhere(query), ...grandTotalWhere(query) } satisfies Prisma.InvoiceWhereInput
  assertRowCount(await db.invoice.count({ where }))
  return where
}

/** The credit notes approved in the period, on the same invoices the report's filters choose. */
async function listApprovedCreditNotes(query: InvoiceReportQuery) {
  const { start, end } = await getPeriod(query)
  const where = {
    status: "approved",
    isDeleted: false,
    approvedAt: { gte: start, lt: end },
    invoice: invoiceFilterWhere(query),
    ...grandTotalWhere(query),
  } satisfies Prisma.CreditNoteWhereInput
  const [rows, sums] = await Promise.all([
    db.creditNote.findMany({
      where,
      orderBy: [{ approvedAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        creditNoteNumber: true,
        type: true,
        approvedAt: true,
        reason: true,
        subtotal: true,
        discountTotal: true,
        taxTotal: true,
        grandTotal: true,
        invoiceId: true,
        invoice: { select: { invoiceNumber: true, branch: { select: { name: true } }, salesManager: { select: { name: true } } } },
        customer: { select: { code: true, name: true } },
      },
    }),
    db.creditNote.aggregate({ where, _count: true, _sum: { subtotal: true, discountTotal: true, taxTotal: true, grandTotal: true } }),
  ])
  return {
    rows: rows.map(({ invoice, customer, approvedAt, ...row }) => ({
      ...row,
      date: approvedAt ?? new Date(0), // always set on an approved one; the fallback only satisfies the types
      invoiceNumber: invoice.invoiceNumber ?? "",
      branchName: invoice.branch.name,
      salesManagerName: invoice.salesManager.name,
      customerCode: customer.code,
      customerName: customer.name,
    })),
    totals: {
      creditNotes: sums._count,
      subtotal: sums._sum.subtotal ?? zero(),
      discount: sums._sum.discountTotal ?? zero(),
      vat: sums._sum.taxTotal ?? zero(),
      total: sums._sum.grandTotal ?? zero(),
    },
  }
}

// Every report lists the latest first, by the date the row shows (statusWhere mixes finalizedAt and createdAt), then id.
function latestFirst<T extends { id: number; finalizedAt: Date | null; createdAt: Date }>(invoices: T[]) {
  const time = (invoice: T) => (invoice.finalizedAt ?? invoice.createdAt).getTime()
  return invoices.sort((a, b) => time(b) - time(a) || b.id - a.id)
}

function zero() {
  return new Prisma.Decimal(0)
}

export async function invoiceReport(query: InvoiceReportQuery) {
  const where = await invoiceWhere(query)
  const isFinalizedReport = (query.status ?? "finalized") === "finalized"
  const [rows, sums, cancelled, creditNotes] = await Promise.all([
    db.invoice.findMany({
      where,
      orderBy: [{ finalizedAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        invoiceNumber: true,
        type: true,
        status: true,
        finalizedAt: true,
        createdAt: true,
        paymentMethod: true,
        grandTotal: true,
        branchId: true,
        customer: { select: { name: true } },
        salesManager: { select: { name: true } },
        branch: { select: { name: true } },
      },
    }),
    db.invoice.aggregate({ where, _count: true, _sum: { subtotal: true, discountTotal: true, taxTotal: true, grandTotal: true } }),
    isFinalizedReport
      ? db.invoice.aggregate({ where: { ...where, status: "cancelledAfterFinalized" }, _count: true, _sum: { grandTotal: true } })
      : null,
    // Sales are the finalized invoices less the credit notes; a list of drafts or cancelled ones has none.
    isFinalizedReport ? listApprovedCreditNotes(query) : null,
  ])
  const totals = {
    invoices: sums._count,
    subtotal: sums._sum.subtotal ?? zero(),
    discount: sums._sum.discountTotal ?? zero(),
    vat: sums._sum.taxTotal ?? zero(),
    total: sums._sum.grandTotal ?? zero(),
  }
  return {
    rows: latestFirst(rows).map(({ customer, salesManager, branch, invoiceNumber, finalizedAt, createdAt, ...row }) => ({
      ...row,
      // A draft has no number yet.
      invoiceNumber: invoiceNumber ?? "",
      date: finalizedAt ?? createdAt,
      customerName: customer.name,
      salesManagerName: salesManager.name,
      branchName: branch.name,
    })),
    totals,
    cancelled: cancelled && { invoices: cancelled._count, total: cancelled._sum.grandTotal ?? zero() },
    creditNotes,
    net: creditNotes && {
      subtotal: totals.subtotal.sub(creditNotes.totals.subtotal),
      discount: totals.discount.sub(creditNotes.totals.discount),
      vat: totals.vat.sub(creditNotes.totals.vat),
      total: totals.total.sub(creditNotes.totals.total),
    },
  }
}

export async function invoiceReportDetails(query: InvoiceReportQuery) {
  const where = await invoiceWhere(query)
  const nameOnly = { select: { name: true } } as const
  const invoices = await db.invoice.findMany({
    where,
    orderBy: [{ finalizedAt: "desc" }, { id: "desc" }],
    include: {
      customer: { select: { code: true, name: true, phones: true, email: true, contactPerson: true, vatNumber: true } },
      salesManager: nameOnly,
      itemPreparer: nameOnly,
      finalizer: nameOnly,
      creator: nameOnly,
      branch: nameOnly,
      quotation: { select: { quotationNumber: true } },
      items: {
        where: { isDeleted: false },
        orderBy: { lineNo: "asc" },
        include: { product: { select: { sku: true } } },
      },
    },
  })
  return latestFirst(invoices)
}
