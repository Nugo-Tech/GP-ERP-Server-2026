-- Credit notes (docs/decisions/credit-notes.md): what a customer gets back on a finalized invoice. Only adds: three
-- tables, one nullable column on StockMovement, checks and triggers. No row is changed or removed.

-- CreateEnum
CREATE TYPE "CreditNoteType" AS ENUM ('goodsReturn', 'amountOnly');

CREATE TYPE "CreditNoteStatus" AS ENUM ('pending', 'approved', 'rejected', 'cancelled');

-- AlterTable
ALTER TABLE "StockMovement" ADD COLUMN     "creditNoteId" INTEGER;

-- CreateTable
CREATE TABLE "CreditNote" (
    "id" SERIAL NOT NULL,
    "creditNoteNumber" TEXT NOT NULL,
    "type" "CreditNoteType" NOT NULL,
    "status" "CreditNoteStatus" NOT NULL,
    "invoiceId" INTEGER NOT NULL,
    "customerId" TEXT NOT NULL,
    "warehouseId" INTEGER,
    "reason" TEXT,
    "subtotal" DECIMAL(14,2) NOT NULL,
    "discountTotal" DECIMAL(14,2) NOT NULL,
    "taxTotal" DECIMAL(14,2) NOT NULL,
    "grandTotal" DECIMAL(14,2) NOT NULL,
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMPTZ(3),
    "cancelledBy" TEXT,
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelReason" TEXT,
    "isImported" BOOLEAN NOT NULL DEFAULT false,
    "requestKey" TEXT,
    "branchId" INTEGER NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modifiedBy" TEXT,
    "modifiedAt" TIMESTAMPTZ(3),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "CreditNote_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CreditNoteItem" (
    "id" SERIAL NOT NULL,
    "creditNoteId" INTEGER NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "invoiceItemId" INTEGER,
    "isServiceCharge" BOOLEAN NOT NULL DEFAULT false,
    "productId" TEXT,
    "description" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPrice" DECIMAL(14,2) NOT NULL,
    "taxRate" DECIMAL(5,2) NOT NULL,
    "subtotal" DECIMAL(14,2) NOT NULL,
    "discountAmount" DECIMAL(14,2) NOT NULL,
    "taxAmount" DECIMAL(14,2) NOT NULL,
    "lineTotal" DECIMAL(14,2) NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modifiedBy" TEXT,
    "modifiedAt" TIMESTAMPTZ(3),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "CreditNoteItem_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CreditNoteSerialItem" (
    "id" SERIAL NOT NULL,
    "creditNoteItemId" INTEGER NOT NULL,
    "serialItemId" INTEGER NOT NULL,
    "invoiceSerialItemId" INTEGER,
    "createdBy" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modifiedBy" TEXT,
    "modifiedAt" TIMESTAMPTZ(3),
    "isDeleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "CreditNoteSerialItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_creditNoteNumber_key" ON "CreditNote"("creditNoteNumber");

CREATE UNIQUE INDEX "CreditNote_requestKey_key" ON "CreditNote"("requestKey");

CREATE INDEX "CreditNote_status_id_idx" ON "CreditNote"("status", "id");

CREATE INDEX "CreditNote_invoiceId_idx" ON "CreditNote"("invoiceId");

CREATE INDEX "CreditNote_customerId_idx" ON "CreditNote"("customerId");

CREATE INDEX "CreditNote_warehouseId_idx" ON "CreditNote"("warehouseId");

CREATE INDEX "CreditNote_branchId_idx" ON "CreditNote"("branchId");

CREATE INDEX "CreditNote_approvedAt_idx" ON "CreditNote"("approvedAt");

CREATE INDEX "CreditNote_approvedBy_idx" ON "CreditNote"("approvedBy");

CREATE INDEX "CreditNote_cancelledBy_idx" ON "CreditNote"("cancelledBy");

CREATE INDEX "CreditNote_creditNoteNumber_trgm_idx" ON "CreditNote" USING GIN ("creditNoteNumber" gin_trgm_ops);

CREATE INDEX "CreditNoteItem_creditNoteId_lineNo_idx" ON "CreditNoteItem"("creditNoteId", "lineNo");

CREATE INDEX "CreditNoteItem_invoiceItemId_idx" ON "CreditNoteItem"("invoiceItemId");

CREATE INDEX "CreditNoteItem_productId_idx" ON "CreditNoteItem"("productId");

CREATE INDEX "CreditNoteSerialItem_creditNoteItemId_idx" ON "CreditNoteSerialItem"("creditNoteItemId");

CREATE INDEX "CreditNoteSerialItem_serialItemId_idx" ON "CreditNoteSerialItem"("serialItemId");

CREATE INDEX "CreditNoteSerialItem_invoiceSerialItemId_idx" ON "CreditNoteSerialItem"("invoiceSerialItemId");

CREATE INDEX "StockMovement_creditNoteId_idx" ON "StockMovement"("creditNoteId");

-- AddForeignKey
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_creditNoteId_fkey" FOREIGN KEY ("creditNoteId") REFERENCES "CreditNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_approvedBy_fkey" FOREIGN KEY ("approvedBy") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_cancelledBy_fkey" FOREIGN KEY ("cancelledBy") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_modifiedBy_fkey" FOREIGN KEY ("modifiedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CreditNoteItem" ADD CONSTRAINT "CreditNoteItem_creditNoteId_fkey" FOREIGN KEY ("creditNoteId") REFERENCES "CreditNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNoteItem" ADD CONSTRAINT "CreditNoteItem_invoiceItemId_fkey" FOREIGN KEY ("invoiceItemId") REFERENCES "InvoiceItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNoteItem" ADD CONSTRAINT "CreditNoteItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNoteItem" ADD CONSTRAINT "CreditNoteItem_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CreditNoteItem" ADD CONSTRAINT "CreditNoteItem_modifiedBy_fkey" FOREIGN KEY ("modifiedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CreditNoteSerialItem" ADD CONSTRAINT "CreditNoteSerialItem_creditNoteItemId_fkey" FOREIGN KEY ("creditNoteItemId") REFERENCES "CreditNoteItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNoteSerialItem" ADD CONSTRAINT "CreditNoteSerialItem_serialItemId_fkey" FOREIGN KEY ("serialItemId") REFERENCES "SerialItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNoteSerialItem" ADD CONSTRAINT "CreditNoteSerialItem_invoiceSerialItemId_fkey" FOREIGN KEY ("invoiceSerialItemId") REFERENCES "InvoiceSerialItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CreditNoteSerialItem" ADD CONSTRAINT "CreditNoteSerialItem_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CreditNoteSerialItem" ADD CONSTRAINT "CreditNoteSerialItem_modifiedBy_fkey" FOREIGN KEY ("modifiedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- hand-written: a movement has at most one source document
ALTER TABLE "StockMovement" DROP CONSTRAINT "StockMovement_source_check";
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_source_check"
  CHECK (num_nonnulls("invoiceId", "goodsReceivedNoteId", "stockTransferId", "creditNoteId") <= 1);

-- hand-written: amounts always add up, on the note and on each line. An imported old note is worked out from its own
-- price and discount (a 100% discount gives 0), so it fits too.
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_amounts_check" CHECK (
  "subtotal" >= 0 AND "discountTotal" >= 0 AND "taxTotal" >= 0 AND "discountTotal" <= "subtotal"
  AND "grandTotal" = "subtotal" - "discountTotal" + "taxTotal"
);
ALTER TABLE "CreditNoteItem" ADD CONSTRAINT "CreditNoteItem_amounts_check" CHECK (
  "quantity" >= 0 AND "unitPrice" >= 0 AND "taxRate" >= 0
  AND "subtotal" >= 0 AND "discountAmount" >= 0 AND "taxAmount" >= 0 AND "discountAmount" <= "subtotal"
  AND "lineTotal" = "subtotal" - "discountAmount" + "taxAmount"
);

-- hand-written: a line credits a product or the invoice's service charge. The charge is no invoice line and no goods.
ALTER TABLE "CreditNoteItem" ADD CONSTRAINT "CreditNoteItem_service_charge_check" CHECK (
  ("isServiceCharge" AND "productId" IS NULL AND "invoiceItemId" IS NULL AND "quantity" = 0)
  OR (NOT "isServiceCharge" AND "productId" IS NOT NULL)
);

-- hand-written: returned goods come back into a warehouse; a price correction moves nothing. An imported note's goods
-- are already in the stock figures that came over, so it names no warehouse.
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_warehouse_check" CHECK (
  CASE WHEN "isImported" OR "type" = 'amountOnly' THEN "warehouseId" IS NULL ELSE "warehouseId" IS NOT NULL END
);

-- hand-written: what each status must hold. The old system kept no reason, approver or canceller.
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_status_check" CHECK (
  ("isImported" OR "reason" IS NOT NULL)
  AND (NOT "isImported" OR "status" IN ('approved', 'cancelled'))
  AND ("status" = 'approved') = ("approvedAt" IS NOT NULL)
  AND ("approvedBy" IS NULL OR "status" = 'approved')
  AND ("status" <> 'approved' OR "isImported" OR "approvedBy" IS NOT NULL)
  AND CASE WHEN "status" = 'cancelled'
    THEN "isImported" OR num_nonnulls("cancelReason", "cancelledBy", "cancelledAt") = 3
    ELSE num_nonnulls("cancelReason", "cancelledBy", "cancelledAt") = 0 END
);

-- hand-written: an approved note is counted in its month's sales, so nothing a report reads from it changes any more,
-- like a finalized invoice (Invoice_revenue_guard).
CREATE FUNCTION credit_note_revenue_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" = 'approved' AND (
    NEW."status" IS DISTINCT FROM OLD."status" OR NEW."type" IS DISTINCT FROM OLD."type"
    OR NEW."invoiceId" IS DISTINCT FROM OLD."invoiceId" OR NEW."customerId" IS DISTINCT FROM OLD."customerId"
    OR NEW."warehouseId" IS DISTINCT FROM OLD."warehouseId" OR NEW."branchId" IS DISTINCT FROM OLD."branchId"
    OR NEW."subtotal" IS DISTINCT FROM OLD."subtotal" OR NEW."discountTotal" IS DISTINCT FROM OLD."discountTotal"
    OR NEW."taxTotal" IS DISTINCT FROM OLD."taxTotal" OR NEW."grandTotal" IS DISTINCT FROM OLD."grandTotal"
    OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt" OR NEW."isDeleted" IS DISTINCT FROM OLD."isDeleted") THEN
    RAISE EXCEPTION 'Credit note % is approved: it can''t change', OLD."id"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'CreditNote_revenue_guard';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "CreditNote_revenue_guard" BEFORE UPDATE ON "CreditNote"
  FOR EACH ROW EXECUTE FUNCTION credit_note_revenue_guard();

CREATE FUNCTION credit_note_item_revenue_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."creditNoteId" IS DISTINCT FROM OLD."creditNoteId" OR NEW."invoiceItemId" IS DISTINCT FROM OLD."invoiceItemId"
    OR NEW."isServiceCharge" IS DISTINCT FROM OLD."isServiceCharge"
    OR NEW."productId" IS DISTINCT FROM OLD."productId" OR NEW."quantity" IS DISTINCT FROM OLD."quantity"
    OR NEW."subtotal" IS DISTINCT FROM OLD."subtotal" OR NEW."discountAmount" IS DISTINCT FROM OLD."discountAmount"
    OR NEW."taxAmount" IS DISTINCT FROM OLD."taxAmount" OR NEW."lineTotal" IS DISTINCT FROM OLD."lineTotal"
    OR NEW."isDeleted" IS DISTINCT FROM OLD."isDeleted")
    AND EXISTS (SELECT 1 FROM "CreditNote" WHERE "id" = OLD."creditNoteId" AND "status" = 'approved') THEN
    RAISE EXCEPTION 'Credit note % is approved: its lines can''t change', OLD."creditNoteId"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'CreditNoteItem_revenue_guard';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "CreditNoteItem_revenue_guard" BEFORE UPDATE ON "CreditNoteItem"
  FOR EACH ROW EXECUTE FUNCTION credit_note_item_revenue_guard();

-- hand-written: cache invalidation (docs/automatic.md)
CREATE TRIGGER "CreditNote_notify_change" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "CreditNote" FOR EACH STATEMENT EXECUTE FUNCTION notify_change();
CREATE TRIGGER "CreditNoteItem_notify_change" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "CreditNoteItem" FOR EACH STATEMENT EXECUTE FUNCTION notify_change();
CREATE TRIGGER "CreditNoteSerialItem_notify_change" AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "CreditNoteSerialItem" FOR EACH STATEMENT EXECUTE FUNCTION notify_change();

-- hand-written: live updates of the list and the detail
CREATE TRIGGER "CreditNote_notify_credit_note_change" AFTER INSERT OR UPDATE ON "CreditNote"
  FOR EACH ROW EXECUTE FUNCTION notify_document_change('credit_note_change');
