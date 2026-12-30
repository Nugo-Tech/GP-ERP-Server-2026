import { db } from "#core/db.js"
import { Prisma } from "#generated/prisma/client.js"
import { getSettings } from "#modules/admin/settings/settings.service.js"
import { assertAmountRange, assertLineCount, assertPeriod } from "./item-report.rules.js"
import type { ItemReportQuery } from "./item-report.schema.js"

// The two days' midnights in the company's timezone, worked out by the database like the other date filters.
async function getPeriod({ from, to }: { from: string; to: string }) {
  const { timezone } = await getSettings()
  const [period] = await db.$queryRaw<{ start: Date; end: Date }[]>`
    SELECT (${from}::date::timestamp AT TIME ZONE ${timezone}) AS start,
           ((${to}::date + 1)::timestamp AT TIME ZONE ${timezone}) AS "end"`
  if (!period) throw new Error("The period could not be worked out")
  return period
}

/** Which invoices the filters choose, whatever their date. */
function invoiceFilterWhere({ branch, type, customer, salesManager, paymentMethod }: ItemReportQuery) {
  return {
    isDeleted: false,
    ...(branch === undefined ? {} : { branchId: branch }),
    ...(type === undefined ? {} : { type }),
    ...(customer === undefined ? {} : { customerId: customer }),
    ...(salesManager === undefined ? {} : { salesManagerId: salesManager }),
    ...(paymentMethod === undefined ? {} : { paymentMethod }),
  } satisfies Prisma.InvoiceWhereInput
}

/** Which lines the filters choose, of an invoice or a credit note: the amount goes by the line's own total. */
function lineFilterWhere({ product, category, minAmount, maxAmount }: ItemReportQuery) {
  return {
    ...(product === undefined ? {} : { productId: product }),
    ...(category === undefined ? {} : { product: { categoryId: category } }),
    ...(minAmount === undefined && maxAmount === undefined
      ? {}
      : { lineTotal: { ...(minAmount === undefined ? {} : { gte: minAmount }), ...(maxAmount === undefined ? {} : { lte: maxAmount }) } }),
  }
}

/** The invoice lines the report lists. Refuses a period, amount range or number of lines the report doesn't take. */
async function invoiceLineWhere(query: ItemReportQuery) {
  const { from, to, minAmount, maxAmount } = query
  assertPeriod(from, to)
  assertAmountRange(minAmount, maxAmount)
  const { start, end } = await getPeriod(query)
  const where = {
    isDeleted: false,
    invoice: { ...invoiceFilterWhere(query), status: "finalized", finalizedAt: { gte: start, lt: end } },
    ...lineFilterWhere(query),
  } satisfies Prisma.InvoiceItemWhereInput
  assertLineCount(await db.invoiceItem.count({ where }))
  return where
}

/**
 * The lines of the credit notes approved in the period, chosen by the same filters. A credited service charge is no
 * item, as on the invoices. Only goods that came back count as quantity.
 */
async function listCreditedLines(query: ItemReportQuery) {
  const { start, end } = await getPeriod(query)
  const creditNote = { status: "approved", isDeleted: false, approvedAt: { gte: start, lt: end }, invoice: invoiceFilterWhere(query) } satisfies Prisma.CreditNoteWhereInput
  const where = { isDeleted: false, isServiceCharge: false, creditNote, ...lineFilterWhere(query) } satisfies Prisma.CreditNoteItemWhereInput
  const [rows, sums, returned] = await Promise.all([
    db.creditNoteItem.findMany({
      where,
      orderBy: [{ creditNote: { approvedAt: "desc" } }, { creditNoteId: "desc" }, { lineNo: "asc" }],
      select: {
        id: true,
        creditNoteId: true,
        quantity: true,
        description: true,
        unitPrice: true,
        subtotal: true,
        discountAmount: true,
        taxAmount: true,
        lineTotal: true,
        creditNote: {
          select: {
            creditNoteNumber: true,
            type: true,
            approvedAt: true,
            customer: { select: { name: true } },
            invoice: { select: { invoiceNumber: true, salesManager: { select: { name: true } } } },
          },
        },
        product: { select: { sku: true, title: true, category: { select: { name: true } } } },
      },
    }),
    db.creditNoteItem.aggregate({ where, _count: true, _sum: { subtotal: true, discountAmount: true, taxAmount: true, lineTotal: true } }),
    db.creditNoteItem.aggregate({ where: { ...where, creditNote: { ...creditNote, type: "goodsReturn" } }, _sum: { quantity: true } }),
  ])
  return {
    rows: rows.map(({ creditNote: note, product, quantity, ...row }) => ({
      ...row,
      quantity: note.type === "goodsReturn" ? quantity : zero(),
      creditNoteNumber: note.creditNoteNumber,
      type: note.type,
      // Always set on an approved note; the fallback only satisfies the types. So does the product's: only a service charge has none.
      date: note.approvedAt ?? new Date(0),
      invoiceNumber: note.invoice.invoiceNumber ?? "",
      salesManagerName: note.invoice.salesManager.name,
      customerName: note.customer.name,
      sku: product?.sku ?? "",
      productName: product?.title ?? "",
      categoryName: product?.category.name ?? "",
    })),
    totals: {
      lines: sums._count,
      quantity: returned._sum.quantity ?? zero(),
      subtotal: sums._sum.subtotal ?? zero(),
      discount: sums._sum.discountAmount ?? zero(),
      vat: sums._sum.taxAmount ?? zero(),
      total: sums._sum.lineTotal ?? zero(),
    },
  }
}

function zero() {
  return new Prisma.Decimal(0)
}

export async function itemReport(query: ItemReportQuery) {
  const where = await invoiceLineWhere(query)
  const [rows, sums, creditNotes] = await Promise.all([
    db.invoiceItem.findMany({
      where,
      orderBy: [{ invoice: { finalizedAt: "desc" } }, { invoiceId: "desc" }, { lineNo: "asc" }],
      select: {
        id: true,
        invoiceId: true,
        quantity: true,
        unitPrice: true,
        lineTotal: true,
        invoice: { select: { invoiceNumber: true, type: true, finalizedAt: true, customer: { select: { name: true } } } },
        product: { select: { sku: true, title: true } },
      },
    }),
    db.invoiceItem.aggregate({
      where,
      _count: true,
      _sum: { quantity: true, subtotal: true, discountAmount: true, taxAmount: true, lineTotal: true },
    }),
    listCreditedLines(query),
  ])
  const totals = {
    lines: sums._count,
    quantity: sums._sum.quantity ?? zero(),
    subtotal: sums._sum.subtotal ?? zero(),
    discount: sums._sum.discountAmount ?? zero(),
    vat: sums._sum.taxAmount ?? zero(),
    total: sums._sum.lineTotal ?? zero(),
  }
  return {
    rows: rows.map(({ invoice, product, ...row }) => ({
      ...row,
      // Always set on a finalized invoice; the fallbacks only satisfy the types.
      invoiceNumber: invoice.invoiceNumber ?? "",
      type: invoice.type,
      finalizedAt: invoice.finalizedAt ?? new Date(0),
      customerName: invoice.customer.name,
      sku: product.sku,
      productName: product.title,
    })),
    totals,
    creditNotes,
    net: {
      quantity: totals.quantity.sub(creditNotes.totals.quantity),
      subtotal: totals.subtotal.sub(creditNotes.totals.subtotal),
      discount: totals.discount.sub(creditNotes.totals.discount),
      vat: totals.vat.sub(creditNotes.totals.vat),
      total: totals.total.sub(creditNotes.totals.total),
    },
  }
}

export async function itemReportDetails(query: ItemReportQuery) {
  const where = await invoiceLineWhere(query)
  return db.invoiceItem.findMany({
    where,
    orderBy: [{ invoice: { finalizedAt: "desc" } }, { invoiceId: "desc" }, { lineNo: "asc" }],
    select: {
      description: true,
      quantity: true,
      unitCost: true,
      unitPrice: true,
      discountType: true,
      discountValue: true,
      subtotal: true,
      discountAmount: true,
      taxAmount: true,
      lineTotal: true,
      invoice: {
        select: {
          invoiceNumber: true,
          finalizedAt: true,
          customer: { select: { name: true } },
          salesManager: { select: { name: true } },
        },
      },
      product: { select: { sku: true, title: true, category: { select: { name: true } } } },
    },
  })
}
