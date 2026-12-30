-- hand-written: Quantities with up to 2 decimals (1.5 m of cable), for products ticked "Sold in fractions" (docs/database.md,
-- Quantities). Every stored quantity keeps its value (3 becomes 3.00). Nothing is removed. Changing a column's type
-- rewrites its table and blocks it meanwhile: a few seconds, applied while nobody works.

-- AlterTable
ALTER TABLE "Product" ADD COLUMN "soldInFractions" BOOLEAN NOT NULL DEFAULT false;

-- hand-written: a serial number is one whole unit.
ALTER TABLE "Product" ADD CONSTRAINT "Product_sold_in_fractions_check" CHECK (NOT "soldInFractions" OR "trackingType" = 'quantity');

-- hand-written: a column named in a trigger can't change its type, so this trigger is dropped and made again, the same
-- as in 20261204180000_live_stock_figures.
DROP TRIGGER "Product_set_stock_version" ON "Product";

-- AlterTable
ALTER TABLE "Product"
  ALTER COLUMN "stockAvailable" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "stockCommitted" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "stockInTransit" SET DATA TYPE DECIMAL(12,2);

CREATE TRIGGER "Product_set_stock_version"
BEFORE UPDATE OF "stockAvailable", "stockCommitted", "stockInTransit" ON "Product"
FOR EACH ROW
WHEN ((OLD."stockAvailable", OLD."stockCommitted", OLD."stockInTransit")
  IS DISTINCT FROM (NEW."stockAvailable", NEW."stockCommitted", NEW."stockInTransit"))
EXECUTE FUNCTION set_stock_version();

ALTER TABLE "StockMovement"
  ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "balanceAfter" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "StockLevel"
  ALTER COLUMN "onHand" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "reserved" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "QuotationItem" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "InvoiceItem" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "CreditNoteItem" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "InternalRequisitionItem"
  ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "stockInHand" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "PurchaseOrderItem" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "GoodsReceivedNoteItem"
  ALTER COLUMN "orderedQuantity" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "receivedQuantity" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "GoodsReceivedNoteDeliveryItem" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "StockTransferItem"
  ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "sentQuantity" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "receivedQuantity" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "StockTransferShipmentItem" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "StockTransferReceiptItem" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2);

ALTER TABLE "RepairPart" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(12,2);

-- hand-written: a line may be less than one unit (0.5), so "at least 1" becomes "more than 0". The rest of each check is
-- unchanged.
ALTER TABLE "InternalRequisitionItem" DROP CONSTRAINT "InternalRequisitionItem_quantity_check";
ALTER TABLE "InternalRequisitionItem" ADD CONSTRAINT "InternalRequisitionItem_quantity_check" CHECK ("quantity" > 0);

ALTER TABLE "PurchaseOrderItem" DROP CONSTRAINT "PurchaseOrderItem_amounts_check";
ALTER TABLE "PurchaseOrderItem" ADD CONSTRAINT "PurchaseOrderItem_amounts_check" CHECK (
  "quantity" > 0 AND "unitPrice" > 0 AND "discountValue" >= 0
  AND "taxRate" BETWEEN 0 AND 100
  AND ("discountType" <> 'none' OR "discountValue" = 0)
  AND ("discountType" <> 'percentage' OR "discountValue" <= 100)
);

ALTER TABLE "GoodsReceivedNoteItem" DROP CONSTRAINT "GoodsReceivedNoteItem_quantity_check";
ALTER TABLE "GoodsReceivedNoteItem" ADD CONSTRAINT "GoodsReceivedNoteItem_quantity_check"
  CHECK ("orderedQuantity" > 0 AND "receivedQuantity" >= 0);

ALTER TABLE "GoodsReceivedNoteDeliveryItem" DROP CONSTRAINT "GoodsReceivedNoteDeliveryItem_quantity_check";
ALTER TABLE "GoodsReceivedNoteDeliveryItem" ADD CONSTRAINT "GoodsReceivedNoteDeliveryItem_quantity_check" CHECK ("quantity" > 0);

ALTER TABLE "StockTransferItem" DROP CONSTRAINT "StockTransferItem_quantities_check";
ALTER TABLE "StockTransferItem" ADD CONSTRAINT "StockTransferItem_quantities_check"
  CHECK ("quantity" > 0 AND "receivedQuantity" >= 0 AND "receivedQuantity" <= "sentQuantity" AND "sentQuantity" <= "quantity");
