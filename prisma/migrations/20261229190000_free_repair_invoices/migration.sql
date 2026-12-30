-- hand-written: a repair can be free of charge, as a warranty claim can. A repair invoice of 0.00 is finalized from its
-- draft, with nothing to confirm; one with something to pay still only once confirmed. The rest of the rule is as it was.
ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_confirmation_check";
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_confirmation_check" CHECK (
  ("status" NOT IN ('paymentConfirmed', 'creditConfirmed')
    OR (("repairId" IS NOT NULL OR "warrantyClaimId" IS NOT NULL) AND "confirmedBy" IS NOT NULL AND "confirmedAt" IS NOT NULL))
  AND ("status" <> 'creditConfirmed' OR "paymentMethod" = 'credit')
  AND ("status" <> 'paymentConfirmed' OR "paymentMethod" <> 'credit')
  AND (("repairId" IS NULL AND "warrantyClaimId" IS NULL) OR "grandTotal" = 0
    OR "status" NOT IN ('finalized', 'cancelledAfterFinalized') OR "confirmedBy" IS NOT NULL)
);
