-- Payment receipts of the old system, for a later report: tables only, no screen or route. New tables only: no existing
-- row or table changes.
-- CreateEnum
CREATE TYPE "PaymentReceiptMethod" AS ENUM ('cash', 'cheque', 'bankTransfer');

-- CreateTable
CREATE TABLE "PaymentReceipt" (
    "id" SERIAL NOT NULL,
    "paymentReceiptNumber" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "receiptDate" DATE NOT NULL,
    "paymentMethod" "PaymentReceiptMethod" NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "bank" TEXT,
    "chequeNumber" TEXT,
    "chequeDate" DATE,
    "bankReference" TEXT,
    "remarks" TEXT,
    "branchId" INTEGER NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modifiedBy" TEXT,
    "modifiedAt" TIMESTAMPTZ(3),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "PaymentReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentReceiptInvoice" (
    "id" SERIAL NOT NULL,
    "paymentReceiptId" INTEGER NOT NULL,
    "invoiceId" INTEGER NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modifiedBy" TEXT,
    "modifiedAt" TIMESTAMPTZ(3),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "PaymentReceiptInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentReceiptQuotation" (
    "id" SERIAL NOT NULL,
    "paymentReceiptId" INTEGER NOT NULL,
    "quotationId" INTEGER NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modifiedBy" TEXT,
    "modifiedAt" TIMESTAMPTZ(3),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "PaymentReceiptQuotation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentReceipt_paymentReceiptNumber_key" ON "PaymentReceipt"("paymentReceiptNumber");

-- CreateIndex
CREATE INDEX "PaymentReceipt_customerId_idx" ON "PaymentReceipt"("customerId");

-- CreateIndex
CREATE INDEX "PaymentReceipt_receiptDate_idx" ON "PaymentReceipt"("receiptDate");

-- CreateIndex
CREATE INDEX "PaymentReceipt_branchId_idx" ON "PaymentReceipt"("branchId");

-- CreateIndex
CREATE INDEX "PaymentReceiptInvoice_invoiceId_idx" ON "PaymentReceiptInvoice"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentReceiptInvoice_paymentReceiptId_invoiceId_key" ON "PaymentReceiptInvoice"("paymentReceiptId", "invoiceId");

-- CreateIndex
CREATE INDEX "PaymentReceiptQuotation_quotationId_idx" ON "PaymentReceiptQuotation"("quotationId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentReceiptQuotation_paymentReceiptId_quotationId_key" ON "PaymentReceiptQuotation"("paymentReceiptId", "quotationId");

-- AddForeignKey
ALTER TABLE "PaymentReceipt" ADD CONSTRAINT "PaymentReceipt_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceipt" ADD CONSTRAINT "PaymentReceipt_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceipt" ADD CONSTRAINT "PaymentReceipt_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceipt" ADD CONSTRAINT "PaymentReceipt_modifiedBy_fkey" FOREIGN KEY ("modifiedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceiptInvoice" ADD CONSTRAINT "PaymentReceiptInvoice_paymentReceiptId_fkey" FOREIGN KEY ("paymentReceiptId") REFERENCES "PaymentReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceiptInvoice" ADD CONSTRAINT "PaymentReceiptInvoice_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceiptInvoice" ADD CONSTRAINT "PaymentReceiptInvoice_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceiptInvoice" ADD CONSTRAINT "PaymentReceiptInvoice_modifiedBy_fkey" FOREIGN KEY ("modifiedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceiptQuotation" ADD CONSTRAINT "PaymentReceiptQuotation_paymentReceiptId_fkey" FOREIGN KEY ("paymentReceiptId") REFERENCES "PaymentReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceiptQuotation" ADD CONSTRAINT "PaymentReceiptQuotation_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceiptQuotation" ADD CONSTRAINT "PaymentReceiptQuotation_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReceiptQuotation" ADD CONSTRAINT "PaymentReceiptQuotation_modifiedBy_fkey" FOREIGN KEY ("modifiedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- hand-written: a receipt is for money received, and a mistyped year (the old system has years 1, 6 and 12024) is
-- refused. The old system's first receipts are from 2022.
ALTER TABLE "PaymentReceipt" ADD CONSTRAINT "PaymentReceipt_amount_check" CHECK ("amount" > 0);
ALTER TABLE "PaymentReceipt" ADD CONSTRAINT "PaymentReceipt_date_check" CHECK (
  "receiptDate" BETWEEN DATE '2022-01-01' AND DATE '2099-12-31'
  AND ("chequeDate" IS NULL OR "chequeDate" BETWEEN DATE '2022-01-01' AND DATE '2099-12-31')
);

-- Cache invalidation: notify platform/cache/db-events.plugin.ts on any write (as scripts/migrate.ts adds them)
CREATE TRIGGER "PaymentReceipt_notify_change"
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "PaymentReceipt"
FOR EACH STATEMENT EXECUTE FUNCTION notify_change();

CREATE TRIGGER "PaymentReceiptInvoice_notify_change"
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "PaymentReceiptInvoice"
FOR EACH STATEMENT EXECUTE FUNCTION notify_change();

CREATE TRIGGER "PaymentReceiptQuotation_notify_change"
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "PaymentReceiptQuotation"
FOR EACH STATEMENT EXECUTE FUNCTION notify_change();
