-- hand-written: GRNs are approved before their first goods go into stock (docs/decisions/document-lifecycles.md rule 7).
-- Enum values only: a new value can't be used in the transaction that adds it, and nothing here needs to. No existing
-- row changes and nothing is deleted. A draft GRN stays a draft and now needs approval (Admin -> Approvals turns that
-- off); a GRN with goods in stock already keeps its status and needs none.
-- Each one before 'partiallyCompleted', in this order: the order of the schema.
ALTER TYPE "GoodsReceivedNoteStatus" ADD VALUE IF NOT EXISTS 'pending' BEFORE 'partiallyCompleted';
ALTER TYPE "GoodsReceivedNoteStatus" ADD VALUE IF NOT EXISTS 'approved' BEFORE 'partiallyCompleted';
ALTER TYPE "GoodsReceivedNoteStatus" ADD VALUE IF NOT EXISTS 'rejected' BEFORE 'partiallyCompleted';
