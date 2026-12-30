-- Quotations for repairs and warranty claims (docs/plans/after-sales-quotations.md), part 1: the new enum values, the
-- steps of such a quotation in its job's or claim's history. On their own, because a value added with ADD VALUE can't be
-- used in the transaction that adds it; part 2 uses them in CHECKs. No data change.
-- hand-written:

ALTER TYPE "RepairJobAction" ADD VALUE 'quotationCreated';
ALTER TYPE "RepairJobAction" ADD VALUE 'quotationPaymentConfirmed';
ALTER TYPE "RepairJobAction" ADD VALUE 'quotationCreditConfirmed';
ALTER TYPE "RepairJobAction" ADD VALUE 'quotationConfirmationUndone';
ALTER TYPE "RepairJobAction" ADD VALUE 'quotationCancelled';

ALTER TYPE "TroubleshootAction" ADD VALUE 'quotationCreated';
ALTER TYPE "TroubleshootAction" ADD VALUE 'quotationPaymentConfirmed';
ALTER TYPE "TroubleshootAction" ADD VALUE 'quotationCreditConfirmed';
ALTER TYPE "TroubleshootAction" ADD VALUE 'quotationConfirmationUndone';
ALTER TYPE "TroubleshootAction" ADD VALUE 'quotationCancelled';
