-- hand-written: what the printed documents show again, as in the old system. Only adds: three optional columns and two
-- enums; no existing row changes. Added, not recreated (the tables have data), so in the database they sit after the
-- audit columns; schema.prisma keeps the audit columns last.
-- paymentTerms: null = made before it came back, or imported; printed "On Delivery", as every old document was.
CREATE TYPE "PaymentTerms" AS ENUM ('cashOnDelivery', 'advancePayment');
CREATE TYPE "CollectionMethod" AS ENUM ('delivery', 'pickup');

ALTER TABLE "Quotation" ADD COLUMN "paymentTerms" "PaymentTerms";
ALTER TABLE "Invoice"
  ADD COLUMN "paymentTerms" "PaymentTerms",
  ADD COLUMN "collectionMethod" "CollectionMethod";

-- A technician's, printed on the repair received note and the repair report.
ALTER TABLE "User" ADD COLUMN "phone" TEXT;
