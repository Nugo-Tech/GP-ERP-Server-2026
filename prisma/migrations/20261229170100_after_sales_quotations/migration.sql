-- Quotations for repairs and warranty claims (docs/plans/after-sales-quotations.md), part 2. A repair and a warranty
-- claim can have a quotation before their invoice: a `Quotation` of type service with repairId, or warranty with
-- warrantyClaimId, neither with a sales order. Only adds: every existing quotation is a sales one and keeps its order.
-- hand-written:

-- AlterTable
ALTER TABLE "Quotation" ADD COLUMN     "type" "SalesDocumentType" NOT NULL DEFAULT 'sales',
ADD COLUMN     "repairId" INTEGER,
ADD COLUMN     "warrantyClaimId" INTEGER,
ADD COLUMN     "serviceCharge" DECIMAL(14,2),
ADD COLUMN     "serviceTaxRate" DECIMAL(5,2),
ADD COLUMN     "confirmedAt" TIMESTAMPTZ(3),
ADD COLUMN     "isImported" BOOLEAN NOT NULL DEFAULT false,
ALTER COLUMN "salesOrderId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "Quotation_repairId_idx" ON "Quotation"("repairId");

CREATE INDEX "Quotation_warrantyClaimId_idx" ON "Quotation"("warrantyClaimId");

-- AddForeignKey
ALTER TABLE "Quotation" ADD CONSTRAINT "Quotation_repairId_fkey" FOREIGN KEY ("repairId") REFERENCES "Repair"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Quotation" ADD CONSTRAINT "Quotation_warrantyClaimId_fkey" FOREIGN KEY ("warrantyClaimId") REFERENCES "Troubleshoot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One open quotation per repair and per claim. Not "one that isn't cancelled": an old job may have several that were
-- invoiced, and a quotation stays invoiceCreated when its invoice is cancelled.
CREATE UNIQUE INDEX "Quotation_repairId_open_key" ON "Quotation"("repairId")
  WHERE "status" IN ('active', 'expired', 'paymentConfirmed', 'creditConfirmed') AND NOT "isDeleted";

CREATE UNIQUE INDEX "Quotation_warrantyClaimId_open_key" ON "Quotation"("warrantyClaimId")
  WHERE "status" IN ('active', 'expired', 'paymentConfirmed', 'creditConfirmed') AND NOT "isDeleted";

-- A sales quotation starts a sales order; a service one prices a repair and a warranty one a claim, without an order. An
-- imported one may name no repair or claim (the old system had some that didn't).
ALTER TABLE "Quotation" ADD CONSTRAINT "Quotation_type_fields_check" CHECK (
  CASE "type"
    WHEN 'sales' THEN "salesOrderId" IS NOT NULL AND "repairId" IS NULL AND "warrantyClaimId" IS NULL
    WHEN 'service' THEN "salesOrderId" IS NULL AND "warrantyClaimId" IS NULL AND ("repairId" IS NOT NULL OR "isImported")
    ELSE "salesOrderId" IS NULL AND "repairId" IS NULL AND ("warrantyClaimId" IS NOT NULL OR "isImported")
  END
);

-- The charge and its VAT rate come together, as on the invoice: never on a sale, always on a repair's (0.00 when free),
-- and on a claim's only when there is a fee.
ALTER TABLE "Quotation" ADD CONSTRAINT "Quotation_service_charge_check" CHECK (
  ("serviceCharge" IS NULL) = ("serviceTaxRate" IS NULL)
  AND CASE "type"
    WHEN 'sales' THEN "serviceCharge" IS NULL
    WHEN 'service' THEN "serviceCharge" IS NOT NULL AND "serviceCharge" >= 0
    ELSE "serviceCharge" IS NULL OR "serviceCharge" > 0
  END
);

-- A repair's or claim's quotation hands its confirmation to its invoice, which needs who and when
-- (Invoice_confirmation_check). An old one may not know them.
ALTER TABLE "Quotation" ADD CONSTRAINT "Quotation_confirmation_check" CHECK (
  "type" = 'sales' OR "isImported" OR "status" NOT IN ('paymentConfirmed', 'creditConfirmed')
  OR ("confirmedById" IS NOT NULL AND "confirmedAt" IS NOT NULL)
);

-- A repair's and a claim's invoice may now be made from a quotation: the rest of each rule is as it was.
ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_repair_check";
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_repair_check" CHECK (
  "repairId" IS NULL
  OR ("type" = 'service' AND "serviceCharge" IS NOT NULL AND "salesOrderId" IS NULL)
);

ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_warranty_claim_check";
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_warranty_claim_check" CHECK (
  "warrantyClaimId" IS NULL
  OR ("type" = 'warranty' AND "salesOrderId" IS NULL AND "repairId" IS NULL AND "troubleshootId" IS NULL
    AND ("serviceCharge" IS NULL) = ("serviceTaxRate" IS NULL)
    AND ("serviceCharge" IS NULL OR "serviceCharge" > 0))
);

-- Cancelling a quotation says why, as cancelling its invoice does.
ALTER TABLE "RepairJobEvent" DROP CONSTRAINT "RepairJobEvent_reason_check";
ALTER TABLE "RepairJobEvent" ADD CONSTRAINT "RepairJobEvent_reason_check" CHECK (
  "action" NOT IN ('repairReopened', 'cancelled', 'reopened', 'invoiceCancelled', 'quotationCancelled')
  OR ("reason" IS NOT NULL AND btrim("reason") <> '')
);

ALTER TABLE "TroubleshootEvent" DROP CONSTRAINT "TroubleshootEvent_detail_check";
ALTER TABLE "TroubleshootEvent" ADD CONSTRAINT "TroubleshootEvent_detail_check" CHECK (
  "action" NOT IN ('invoiceCancelled', 'quotationCancelled') OR ("detail" IS NOT NULL AND btrim("detail") <> '')
);

-- Live repair and warranty quotations, each on its own channel so only the users who see them get them
-- (REPAIR_QUOTATIONS.VIEW, WARRANTY_QUOTATIONS.VIEW). Quotation_notify_quotation_change still announces every quotation
-- on quotation_change; GET /quotations/by-ids leaves these out.
CREATE TRIGGER "Quotation_notify_repair_quotation_change"
AFTER INSERT OR UPDATE ON "Quotation"
FOR EACH ROW
WHEN (NEW."type" = 'service')
EXECUTE FUNCTION notify_document_change('repair_quotation_change');

CREATE TRIGGER "Quotation_notify_warranty_quotation_change"
AFTER INSERT OR UPDATE ON "Quotation"
FOR EACH ROW
WHEN (NEW."type" = 'warranty')
EXECUTE FUNCTION notify_document_change('warranty_quotation_change');
