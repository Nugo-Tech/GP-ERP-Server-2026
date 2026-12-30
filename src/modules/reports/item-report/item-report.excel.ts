// exceljs is loaded on the first export, not at startup: it is slow to import and the server must start fast.
import type ExcelJS from "exceljs"
import type { Prisma } from "#generated/prisma/client.js"
import { getSettings } from "#modules/admin/settings/settings.service.js"
import type { ItemReportQuery } from "./item-report.schema.js"
import { itemReport, itemReportDetails } from "./item-report.service.js"

const moneyFormat = "#,##0.00"

type Column = Partial<ExcelJS.Column> & { money?: boolean }

const itemColumns: Column[] = [
  { header: "Invoice No", key: "number", width: 18 },
  { header: "Invoice Date", key: "date", width: 12 },
  { header: "Sales Person", key: "salesPerson", width: 20 },
  { header: "Customer Name", key: "customer", width: 32 },
  { header: "SKU", key: "sku", width: 18 },
  { header: "Item Description", key: "description", width: 40 },
  { header: "Product Name", key: "productName", width: 32 },
  { header: "Category", key: "category", width: 18 },
  { header: "Cost Price (LKR)", key: "unitCost", width: 15, money: true },
  { header: "Price (LKR)", key: "unitPrice", width: 15, money: true },
  { header: "Quantity", key: "quantity", width: 9 },
  { header: "Discount", key: "discount", width: 12, money: true },
  { header: "Total Discount (LKR)", key: "discountAmount", width: 15, money: true },
  { header: "Sub Total (LKR)", key: "subtotal", width: 16, money: true },
  { header: "VAT 18 % (LKR)", key: "taxAmount", width: 15, money: true },
  { header: "Total Invoice Value with VAT (LKR)", key: "lineTotal", width: 18, money: true },
]

const creditedColumns: Column[] = [
  { header: "Credit Note No", key: "number", width: 18 },
  { header: "Date", key: "date", width: 12 },
  { header: "Kind", key: "type", width: 15 },
  { header: "Invoice No", key: "invoiceNumber", width: 18 },
  { header: "Sales Person", key: "salesPerson", width: 20 },
  { header: "Customer Name", key: "customer", width: 32 },
  { header: "SKU", key: "sku", width: 18 },
  { header: "Item Description", key: "description", width: 40 },
  { header: "Product Name", key: "productName", width: 32 },
  { header: "Category", key: "category", width: 18 },
  { header: "Price (LKR)", key: "unitPrice", width: 15, money: true },
  { header: "Quantity Returned", key: "quantity", width: 9 },
  { header: "Sub Total (LKR)", key: "subtotal", width: 16, money: true },
  { header: "Total Discount (LKR)", key: "discountAmount", width: 15, money: true },
  { header: "VAT (LKR)", key: "taxAmount", width: 15, money: true },
  { header: "Total Credited with VAT (LKR)", key: "lineTotal", width: 18, money: true },
]

const creditNoteTypes = { goodsReturn: "Goods returned", amountOnly: "Amount only" } as const

/** A percentage as text ("10%"), a fixed discount as an amount. */
function discountCell({ discountType, discountValue }: { discountType: string; discountValue: Prisma.Decimal }) {
  if (discountType === "percentage") return `${discountValue.toString()}%`
  if (discountType === "fixed") return discountValue.toNumber()
  return ""
}

function addSheet(book: ExcelJS.Workbook, name: string, columns: Column[]) {
  const worksheet = book.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] })
  worksheet.columns = columns.map(({ money, ...column }) => (money ? { ...column, style: { numFmt: moneyFormat } } : column))
  worksheet.getRow(1).font = { bold: true }
  return worksheet
}

export async function itemReportExcel(query: ItemReportQuery) {
  const [lines, report, { timezone }] = await Promise.all([itemReportDetails(query), itemReport(query), getSettings()])
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, dateStyle: "short" })
  const amount = (value: Prisma.Decimal) => value.toNumber()

  const { Workbook } = (await import("exceljs")).default
  const book = new Workbook()
  const itemSheet = addSheet(book, "Items", itemColumns)
  for (const line of lines) {
    itemSheet.addRow({
      number: line.invoice.invoiceNumber ?? "",
      date: line.invoice.finalizedAt ? day.format(line.invoice.finalizedAt) : "",
      salesPerson: line.invoice.salesManager.name,
      customer: line.invoice.customer.name,
      sku: line.product.sku,
      description: line.description,
      productName: line.product.title,
      category: line.product.category.name,
      unitCost: amount(line.unitCost),
      unitPrice: amount(line.unitPrice),
      quantity: line.quantity.toNumber(),
      discount: discountCell(line),
      discountAmount: amount(line.discountAmount),
      subtotal: amount(line.subtotal),
      taxAmount: amount(line.taxAmount),
      lineTotal: amount(line.lineTotal),
    })
  }
  const { rows: credited, totals: creditTotals } = report.creditNotes
  const addTotalRow = (worksheet: ExcelJS.Worksheet, number: string, sums: typeof report.net) => {
    worksheet.addRow({
      number,
      quantity: sums.quantity.toNumber(),
      discountAmount: amount(sums.discount),
      subtotal: amount(sums.subtotal),
      taxAmount: amount(sums.vat),
      lineTotal: amount(sums.total),
    }).font = { bold: true }
  }
  addTotalRow(itemSheet, `Total: ${report.totals.lines} lines`, report.totals)
  addTotalRow(itemSheet, `Less: ${creditTotals.lines} credit note lines`, creditTotals)
  addTotalRow(itemSheet, "Net sales", report.net)

  const creditSheet = addSheet(book, "Credit notes", creditedColumns)
  for (const line of credited) {
    creditSheet.addRow({
      number: line.creditNoteNumber,
      date: day.format(line.date),
      type: creditNoteTypes[line.type],
      invoiceNumber: line.invoiceNumber,
      salesPerson: line.salesManagerName,
      customer: line.customerName,
      sku: line.sku,
      description: line.description,
      productName: line.productName,
      category: line.categoryName,
      unitPrice: amount(line.unitPrice),
      quantity: line.quantity.toNumber(),
      subtotal: amount(line.subtotal),
      discountAmount: amount(line.discountAmount),
      taxAmount: amount(line.taxAmount),
      lineTotal: amount(line.lineTotal),
    })
  }
  addTotalRow(creditSheet, `Total: ${creditTotals.lines} lines`, creditTotals)

  return Buffer.from(await book.xlsx.writeBuffer())
}
