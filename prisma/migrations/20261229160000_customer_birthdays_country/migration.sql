-- hand-written: a customer's country may be unknown, and a customer keeps the birthdays of its people. Every existing row
-- keeps its country and gets an empty list; no value changes.
ALTER TABLE "Customer" ALTER COLUMN "country" DROP NOT NULL;
ALTER TABLE "Customer" ADD COLUMN "birthdays" JSONB NOT NULL DEFAULT '[]';
