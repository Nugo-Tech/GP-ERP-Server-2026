import type { Prisma } from "#generated/prisma/client.js"
import { BadRequestError } from "#http/errors.js"
import { assertQuantityFits, sumQuantities } from "#money/quantities.js"
import type { Actor } from "#security/auth.plugin.js"
import { lockProducts, reserve, reserveForInvoice, unreserve, unreserveForInvoice, type StockMovementSource } from "#modules/warehouse/stock/stock.service.js"
import { StockTransferInvoiceError, StockTransferQuantityError } from "./stock-transfers.errors.js"
import { changesByProduct, holdingStatuses, type TransferLine } from "./stock-transfers.rules.js"

// The stock the lines of a transfer hold in its source: locked, checked, reserved and given back. Each function runs in
// the caller's transaction, after it has locked the transfer.

type Tx = Prisma.TransactionClient

/** The invoices the lines name, each once, in id order. */
function invoiceIdsOf(lines: readonly { invoiceId: number | null }[]) {
  return [...new Set(lines.flatMap((line) => (line.invoiceId === null ? [] : [line.invoiceId])))].toSorted((a, b) => a - b)
}

async function lockInvoices(tx: Tx, invoiceIds: readonly number[]) {
  if (invoiceIds.length > 0) await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ANY(${invoiceIds}::int[]) ORDER BY id FOR UPDATE`
}

/** Which of the invoices are still finalized: one cancelled meanwhile has nothing committed left. */
async function finalizedInvoiceIds(tx: Tx, invoiceIds: number[]) {
  const finalized = await tx.invoice.findMany({ where: { id: { in: invoiceIds }, status: "finalized" }, select: { id: true } })
  return new Set(finalized.map((invoice) => invoice.id))
}

/** Locks the invoices the lines name, then their products (both in id order). */
export async function lockInvoicesAndProducts(tx: Tx, lines: readonly TransferLine[]) {
  await lockInvoices(tx, invoiceIdsOf(lines))
  await lockProducts(tx, lines.map((line) => line.productId))
}

/** Locks the invoices the lines name, and returns the ids of the lines whose invoice is still finalized. */
export async function lockLinesForInvoice(tx: Tx, lines: readonly { id: number; invoiceId: number | null }[]) {
  const invoiceIds = invoiceIdsOf(lines)
  if (invoiceIds.length === 0) return new Set<number>()
  await lockInvoices(tx, invoiceIds)
  const finalized = await finalizedInvoiceIds(tx, invoiceIds)
  return new Set(lines.filter((line) => line.invoiceId !== null && finalized.has(line.invoiceId)).map((line) => line.id))
}

/** Reserves lines in the source: plain lines from available stock, invoice lines from the invoice's commitment. */
export async function reserveLines(tx: Tx, warehouseId: number, lines: readonly TransferLine[], source: StockMovementSource, actor: Actor) {
  await reserve(tx, warehouseId, changesByProduct(lines.filter((line) => line.invoiceId === null)), source, actor)
  await reserveForInvoice(tx, warehouseId, changesByProduct(lines.filter((line) => line.invoiceId !== null)), source, actor)
}

/** Gives a reservation back: available again, or committed again to an invoice that is still finalized. */
export async function releaseLines(tx: Tx, warehouseId: number, lines: readonly TransferLine[], source: StockMovementSource, actor: Actor) {
  const finalized = await finalizedInvoiceIds(tx, invoiceIdsOf(lines))
  const isForInvoice = (line: TransferLine) => line.invoiceId !== null && finalized.has(line.invoiceId)
  await unreserve(tx, warehouseId, changesByProduct(lines.filter((line) => !isForInvoice(line))), source, actor)
  await unreserveForInvoice(tx, warehouseId, changesByProduct(lines.filter(isForInvoice)), source, actor)
}

/**
 * Checks the lines of a transfer (`transferId`: the one being edited, null on create): every product exists and isn't
 * deleted, and a line that names an invoice moves only what that invoice has to move. Available and free stock are
 * checked by the stock module as it reserves.
 */
export async function assertLines(tx: Tx, lines: readonly TransferLine[], transferId: number | null) {
  const products = await tx.product.findMany({
    where: { id: { in: [...new Set(lines.map((line) => line.productId))] } },
    select: { id: true, sku: true, soldInFractions: true, isDeleted: true },
  })
  const productsById = new Map(products.map((product) => [product.id, product]))
  const invoiceLines: { sku: string; productId: string; quantity: Prisma.Decimal; invoiceId: number }[] = []
  for (const { productId, quantity, invoiceId } of lines) {
    const product = productsById.get(productId)
    if (!product || product.isDeleted) throw new BadRequestError(`Product ${productId} doesn't exist or is deleted`)
    assertQuantityFits(product, quantity)
    if (invoiceId !== null) invoiceLines.push({ sku: product.sku, productId, quantity, invoiceId })
  }
  for (const line of invoiceLines) await assertInvoiceCovers(tx, line, transferId)
}

/**
 * An invoice line moves at most what the finalized invoice sold of the product and isn't already on another transfer,
 * and only while the invoice's delivery note is still a draft.
 */
async function assertInvoiceCovers(
  tx: Tx,
  { sku, productId, quantity, invoiceId }: { sku: string; productId: string; quantity: Prisma.Decimal; invoiceId: number },
  transferId: number | null,
) {
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      invoiceNumber: true,
      status: true,
      deliveryNotes: { where: { status: "draft" }, select: { id: true } },
      items: { where: { productId, isDeleted: false }, select: { quantity: true } },
    },
  })
  if (!invoice) throw new StockTransferInvoiceError(`Invoice ${invoiceId} doesn't exist`)
  const number = invoice.invoiceNumber ?? `Invoice ${invoiceId}`
  if (invoice.status !== "finalized") throw new StockTransferInvoiceError(`${number} isn't finalized, so it has no committed stock to move`)
  if (invoice.deliveryNotes.length === 0) throw new StockTransferInvoiceError(`${number} has no draft delivery note: it is already issued or cancelled`)
  const sold = sumQuantities(invoice.items.map((item) => item.quantity))
  if (sold.isZero()) throw new StockTransferInvoiceError(`${sku} isn't on ${number}`)

  const linesElsewhere = await tx.stockTransferItem.findMany({
    where: {
      invoiceId,
      productId,
      isDeleted: false,
      stockTransfer: { status: { in: holdingStatuses }, ...(transferId !== null && { id: { not: transferId } }) },
    },
    select: { quantity: true, receivedQuantity: true },
  })
  const movable = sold.sub(sumQuantities(linesElsewhere.map((line) => line.quantity.sub(line.receivedQuantity))))
  if (quantity.gt(movable)) {
    throw new StockTransferQuantityError(`${number} has ${movable} of ${sku} that can be moved (${sold} sold, the rest on other transfers)`)
  }
}
