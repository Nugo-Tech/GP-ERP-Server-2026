-- hand-written: a delivered note imported from the old system may have no person: that system kept only that it was
-- delivered. Every other delivered note still says when and by whom. Looser than before, so every existing row fits; no
-- row changes.
ALTER TABLE "DeliveryNote" DROP CONSTRAINT "DeliveryNote_delivered_check";
ALTER TABLE "DeliveryNote" ADD CONSTRAINT "DeliveryNote_delivered_check" CHECK (
  "status"::text <> 'delivered' OR ("deliveredAt" IS NOT NULL AND ("deliveredById" IS NOT NULL OR "isImported"))
);
