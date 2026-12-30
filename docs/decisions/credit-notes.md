# Credit notes: decisions

A credit note gives a customer back part or all of a finalized invoice: goods that came back, or an amount only. It is
the return that rule 6 of [document-lifecycles.md](document-lifecycles.md) asks for: goods that left are never undone
by a cancel, they come back on a document of their own. Code: `src/modules/sales/credit-notes`, amounts in
`src/platform/money/creditAmounts.ts` with an identical client copy.

Built on 2026-12-29 on the owner's instruction: "make sure credit notes won't break any balancing of finance". Each
rule has its reason; change one only with the owner.

## The rules

1. **A credit note belongs to one finalized invoice, and never changes it.** The invoice keeps its amounts, status and
   lines. Its page shows its credit notes and what is left to credit.
   Why: an invoice is a printed tax document, and its month's figures are closed.

2. **Two kinds.** *Goods returned*: units come back into a warehouse the user picks. *Amount only*: a price correction,
   nothing moves.

3. **An invoice is corrected in one way only.** While its goods are still here (delivery note a draft, or cancelled),
   the invoice is cancelled, not credited. Once they left it can't be cancelled, so it is credited.
   Why: a cancel and a credit note for the same goods would count them twice.
   - An imported invoice can't be cancelled, so it can always be credited; its goods can come back unless a live
     delivery note says they never left. No delivery note means it was delivered in the old system.
   - A repair's and a warranty claim's invoice made here can't be credited: cancelling it is their own reverse, which
     also takes the job or the replacement back. Old imported service and warranty invoices can.

4. **Never more than was sold or charged.** Over all its pending and approved credit notes, a line gives back at most
   its quantity and its amounts, and the invoice at most its total. Pending ones count, and every save locks the
   invoice, so two people can't credit the same thing. A rejected or cancelled one frees what it held.

5. **Amounts are shares of the invoice's stored amounts, never worked out again.** Each credit takes its share of what
   is still *left* of the line's subtotal, discount and VAT, rounded half up; the last one takes the rest.
   - Goods: units returned ÷ units left. Amount only: the amount (VAT included) ÷ the total left, split into VAT and
     discount as the line is.
   Why: imported lines don't always equal quantity × price, and rounding each credit on its own would lose cents.
   This way all the notes together come to exactly what was charged, however they are split.
   - After a price correction, returned goods give back what is still charged for them, not the old price.
   - A free line (0.00) can be returned; it credits 0.00. It has no amount to credit.
   - A service charge is no line and no goods: it is credited as an amount only, on a line of its own.

6. **Money and stock move once, at approval**, which Admin → Approvals can switch off (approved on save). Then the goods
   go on hand in the chosen warehouse, their units are in stock again, and the reports count the note.
   Why: principle 1. It takes sales down and puts stock up.

7. **An approved credit note never changes and is never cancelled** (the database refuses it too). A wrong one is put
   right with a new sale or a stock adjustment.
   Why: its goods and its month's figures are counted. A pending or rejected one is edited or cancelled freely.

8. **Units that were sold with a serial number come back by it.** Only as many as were sold without one may be returned
   without. A unit that was replaced under warranty, or that is in an open repair or claim, can't be returned.
   The unit leaves the invoice and can be sold again; its history stays, and the printed invoice still shows it.

9. **Sales = invoices − credit notes, everywhere.** A credit note counts as a minus in the month it was **approved**,
   under its invoice's branch, kind, customer and sales person. Its invoice's own month never changes.
   Why: a closed month stays closed, and a branch's sales less its returns must be its own. The checks:
   `checkCreditNoteAmounts()` and the tests in `modules/reports`.

## Old credit notes (imported)

They are kept as the old system worked them out (price × quantity less the note's own discount), marked `isImported`,
read only, and moved no stock here. They count in the reports on their old date, and against what the invoice has left:

- A line credited beyond what was charged simply has nothing left; nothing goes below zero.
- A line for a product that isn't on the invoice has no invoice line. It still counts against the invoice's total.
- An amount-only note keeps the quantity it was priced on, but that is not goods returned.
- `warehouseId`, `reason` and, when unknown, the approver are empty. `approvedAt` is the old note's date.
