# after-sales: repairs and warranty replacements

| Module | URL | Frontend page | What it is |
|---|---|---|---|
| `repair-received-notes/` | `/api/v1/repair-received-notes` | `pages/RepairReceivedNotes` | RN: an item a customer brings in; the head of its repair job |
| `repairs/` | `/api/v1/repairs` | `pages/Repairs` | RP: the repair itself, its spare parts and service charge |
| `repair-quotations/` | `/api/v1/repair-quotations` | `pages/MoneyDocuments/RepairQuotations` | QT: the price of a repair before its invoice (optional) |
| `repair-invoices/` | `/api/v1/repair-invoices` | `pages/MoneyDocuments/RepairInvoices` | the invoice for a completed repair |
| `troubleshoots/` | `/api/v1/troubleshoots` | `pages/Troubleshoots` | TS: a warranty claim (fault report, replacement email) |
| `warranty-quotations/` | `/api/v1/warranty-quotations` | `pages/MoneyDocuments/WarrantyQuotations` | QT: what a claim's replacement will cost, before its invoice (optional) |
| `warranty-invoices/` | `/api/v1/warranty-invoices` | `pages/MoneyDocuments/WarrantyInvoices` | the invoice a warranty replacement is issued on |

Two flows. Repair: **RN → repair → (quotation) → repair invoice**. Warranty: **troubleshoot → (quotation) → warranty
invoice → delivery note**. Without an open quotation, the invoice is made directly.
The whole plan: `docs/plans/after-sales.md`; the quotations: `docs/plans/after-sales-quotations.md`.

## Repair job (repair received note + repair)

| RN status | Repair status | Means |
|---|---|---|
| `received` | | item taken in; can be edited |
| `repairConfirmed` | | Confirm Repair |
| `repairCreated` | `inProgress` | the repair was made; its parts are held |
| `repairCompleted` | `completed` | parts used, service charge set |
| `issued` | `issued` | its repair invoice was finalized |
| `cancelled` | `cancelled` | the whole job cancelled (from the note, at any step); `reopen` brings it back to that step |

- Every step is written to the job's history (`RepairJobEvent`, `repair-received-notes.service.history.ts`).
- **Stock (repairs, `repairs.service.parts.ts`):** parts are **held** when added (committed: on hand, no longer
  available); Complete **issues** them from their warehouses and their units become `usedForRepair`; reopening a
  completed repair puts them back on hand and held (`unissued`); cancelling gives everything back.
- While a repair has a live invoice, Reopen and cancelling the job are refused (`409 REPAIR_INVOICED`). While it has an
  open quotation, cancelling the job is refused (`409 QUOTATION_OPEN`).

## Repair and warranty quotations

`active` / `expired` → `paymentConfirmed` / `creditConfirmed` (undo back to `active`) → `invoiceCreated`; cancelled, with a
reason, as a sales quotation. Never deleted or reopened: a new one is made. The daily expiry mark covers them too.

- A `Quotation` of type `service` with `repairId`, or `warranty` with `warrantyClaimId`; no sales order. A repair or claim
  has at most one **open** one (not invoiced or cancelled; a unique index), and none while it has a live invoice.
- **Money:** worked out by the invoice's own functions (`priceParts` and `buildLines` in
  `repair-invoices.service.lines.ts`, `feePricing` and `warrantyInvoiceTotals`), version 1. Other prices need
  `REPAIR_QUOTATIONS.CHANGE_PRICES`, another fee `WARRANTY_QUOTATIONS.CHANGE_FEE`.
- **Repair:** made while the repair is `inProgress` or `completed`. Its lines are the repair's parts; when those change
  (`partsChanged`), it can't be confirmed or invoiced until an edit that sends `prices` reads them again
  (`409 PARTS_CHANGED`).
- **The invoice** is made from it with `quotationId` once it is confirmed (one of 0.00 at once): lines, customer
  and totals are copied, never worked out again (`quotedLine`, `quotedTotals` in `repair-quotations.rules.ts`), the invoice
  starts confirmed by the same person at the same time, and an edit can't change what was agreed (`409 QUOTED_INVOICE`).
  While a quotation is open, an invoice without it is refused (`409 QUOTATION_OPEN`), so a paid one is never forgotten.
- The rules both share, and the steps the invoices call: `repair-quotations.rules.ts`, `repair-quotations.errors.ts`,
  `repair-quotations.service.invoice.ts`.
- An imported one may name no repair or claim: it can only be read and cancelled.

## Repair invoices

`draft` → `paymentConfirmed` / `creditConfirmed` (undo back to `draft`; not when it is 0.00, a free repair, which also needs no
payment method: `canFinalize`) → `finalized`; `cancelled` (from draft or
confirmed) or `cancelledAfterFinalized`.

- An `Invoice` of type `service` with `repairId`; no sales order, no delivery note; `quotationId` when made from a quotation.
- **Money:** one line per part plus the service charge, each with VAT (`repairInvoiceTotals` in
  `repair-invoices.rules.ts`, calculation version 1). Other prices need `REPAIR_INVOICES.CHANGE_PRICES`.
- **Stock:** none (the parts left on Complete). Finalizing makes the job `issued`; cancelling a finalized one takes it
  back to `completed`.

## Troubleshoots (warranty claims)

| Status | Means |
|---|---|
| `inProgress` | the fault report is being written |
| `replacementConfirmed` | the manufacturer approved a replacement |
| `emailSent` | the customer was emailed (optional, once; again with `TROUBLESHOOTS.RESEND_EMAIL`) |
| `invoiced` | its warranty invoice was finalized |
| `issued` | that invoice's delivery note was issued: the replacement left |
| `cancelled` | cancelled |

What each status allows: `STATUSES_FOR` in `troubleshoots.rules.ts`. The email: `troubleshoots.email.ts` (SMTP).

## Warranty invoices

`draft` → (`paymentConfirmed` / `creditConfirmed` when it has a fee) → `finalized`; `cancelled` or
`cancelledAfterFinalized` (Reverse issue, needs `WARRANTY_INVOICES.REVERSE_ISSUE`).

- An `Invoice` of type `warranty` with `warrantyClaimId` (and `quotationId` when made from a quotation). Replacement lines are 0.00 with the warranty each unit gets
  (`lineWarranty` in `warranty-invoices.rules.ts`); the claim's fee is its charge (`warrantyInvoiceTotals`).
- **Stock:** moves like a sales invoice: finalizing commits the units and makes the delivery note (`finalizeStock` in
  `sales/invoices/invoices.service.stock.ts`); issuing that note issues the claim and marks the faulty unit `replaced`.
  Reverse issue brings stock and units back (`cancelStock`).
- Lines and claims: `warranty-invoices.service.lines.ts`, `warranty-invoices.service.claims.ts`.

## Guards

Some permission keys depend on what is changed, so the service checks them (the route passes `req.user.permissions`):
`REPAIRS.NO_CHARGE`, `REPAIR_INVOICES.CHANGE_PRICES`, `REPAIR_QUOTATIONS.CHANGE_PRICES`,
`WARRANTY_INVOICES.CHANGE_FEE`, `WARRANTY_QUOTATIONS.CHANGE_FEE`,
`REPAIR_RECEIVED_NOTES.CANCEL_COMPLETED`, `WARRANTY_INVOICES.REVERSE_ISSUE`, `TROUBLESHOOTS.RESEND_EMAIL`.

## Creating a document twice

Every document create here takes the `Idempotency-Key` header: a repeated create with the same key returns the
first document and takes no second number or stock (`platform/http/requestKey.ts`).
