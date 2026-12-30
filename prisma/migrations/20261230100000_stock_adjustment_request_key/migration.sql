-- Idempotent stock adjustments (platform/http/requestKey.ts): an adjustment keeps the Idempotency-Key of the request
-- that saved it, unique, so a repeated save doesn't change stock twice. Only adds a nullable column and its index.

ALTER TABLE "StockAdjustment" ADD COLUMN "requestKey" TEXT;
CREATE UNIQUE INDEX "StockAdjustment_requestKey_key" ON "StockAdjustment"("requestKey");
