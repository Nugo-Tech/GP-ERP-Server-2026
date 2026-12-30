# Decisions and state

What is true now: the owner's decisions, and what is still open. When something changes, change it here; don't add a
history. The records in `records/` prove what happens to the data.

## How the work runs

The owner decides, a step's agent does the work, a separate agent reviews it, and the coordinator updates this file.
Nobody imports into a database, deletes data or commits to Git without the owner's approval of that action.

## Whole migration

- It goes into the new database `GP-ERP-SYSTEM-PROD`. `ERP-DB` is the earlier one and is never written.
- One branch, with every user in it. Two warehouses: Main and Replacement.
- Users come first; the order of the other steps is in `old-erp.plan.ts`.

## Step 1: users and roles

- **Teams:** Finance, Sales, Procurement, Warehouse and Technical (formerly After Sales). Each has exactly one admin; the
  rest are its team. Beside them: Management and System Admin.
- **Admins:** Finance, Tyronne Don Paul. Sales, Sumith Gilbert. Procurement, Dilhani Perera. Warehouse, John Fernando.
  Technical, Thilina Weerasinghe.
- **System Admin:** Methindu Muhandiram and Madhawa Rathnayaka, software engineers.
- **Management:** the directors. Nirash Goonewardena is the managing director; Cao Wenhui (Tracy) and Nuwan Goonewardena are
  the others.
- **Super Admin:** a separate account linked to no person; it already exists in the new database.
- **Shared logins belong to:** Accounts-3, Nimesha Hasanthi. Accounts-5, Sandun Udara. Accounts-6, Maneesha Bambarenda.
  Warehouse, John Fernando.
- **Same person:** Damith Pushpasiri is Damith Hemantha. Premiya is Harsha Tharindu.
- **Not in the new system:** Mark Thirimawithana, Sajana Gamage.
- **Accounts are created** for people who never had one, such as the warehouse workers.
- **Prices and stock transfers:** any of the five team admins; team members can't. Management approves transfers.
- **Credit:** only the Sales admin confirms it.
- **Finalizing invoices and receiving goods:** the Warehouse team as well as its admin.
- **Service and warranty invoices:** made by the Technical team; payments confirmed by Finance.
- **Stock adjustments:** the Procurement admin may make them too.
- **Passwords:** the Super Admin sets each person's first password in the app.
- **Before the first day, the Super Admin must:** set the passwords, and fill the five dropdown lists (sales manager, item
  preparer, item verifier, item issuer, technician). Without the lists, no quotation can be made or invoice finalized.
- **State:** imported into `GP-ERP-SYSTEM-PROD` on 2026-12-22 and checked: 13 roles (one empty, for System Bot) and 40
  users, 28 active and 12 deactivated, as `USER00002` to `USER00041`. From now on, people and roles change in the app.
  Don't run the import again without reading its preview: someone whose name and email both changed, or a renamed role,
  would be added twice.
- **Open:** the Sales team can give a special price on a quotation line, and the Finance team can change a line's price on
  a draft invoice. Stopping only that needs a change in the ERP.

## Whole import (owner, 2026-12-29)

- Values the old data lacks are stored as normal data, with no label in the app. They are listed in the migration's records.
- No stock count. The old stock figure comes over, garbage becomes 0, and stock adjustments correct it later.
- Deleted and missing customers and products are created as deleted and stay linked to their documents.

### Answers to `reports/00-START-HERE.md`, by question number

Where an answer differs from a report's suggestion, it wins. The other fixes in the reports' tables are approved.

- **1, 2. Credit notes:** built in the ERP as a feature, and the old ones come over linked to their invoice, lines, units
  and customer. Reports count them. Nothing may stop the figures from balancing.
- **3, 8, 19. After sales:** everything comes over. A completed repair keeps its old charge, with its parts as text.
  Faulty units already replaced become `replaced`.
- **4. Sales manager:** the quotation's maker where the quotation exists, else System Bot.
- **5, 6. Warranty on sold lines:** exactly as the old invoice has it. A line without one stays without one; none is
  filled in from other sales.
- **6. Warranty of three products** (the product itself, for new sales): PVMJA66D45L640W and PVMJA645XXXXXXX 12 years,
  with the text "12 Years / 30 Years Linear Performance Warranty". INVGRWOFG5KXXXX none.
- **7. The 8 invoices with a rupee discount after VAT:** the customer's total stays; discount and VAT are worked out by the
  new method (discount divided by 1.18, before VAT), so their VAT is LKR 18,610.28 less than printed.
- **9, 11. Products:** of near-identical SKUs, the one the documents use. The 266 hidden, unused ones stay out, with
  their stock.
- **Products** (`02`, every suggestion approved, except): a product's warranty comes from Contentful, else none, never from
  its old invoices. Costs and prices of 0 come as 0; the owner sets them later.
- **Suppliers:** every one has a country, taken from its address.
- **10. Time zone:** fixed before the first import.
- **Customers** (`03`; this replaces the earlier decision to merge repeated ones): no customer is added, removed or
  changed, because Finance uses the exact names and codes. Repeated ones stay as they are, "Copy" in the name included.
  Documents with a mistyped code go to the customer meant. A customer who is only on documents is created as deleted
  (`NON-GP-001`, ZTE Lanka). An empty country stays empty, and Ireland stays on the 2 that have it. Active = a finalized
  invoice in the last year, else inactive; there is no dormant or archived. The sales person is a link to the user, empty
  for "Dorment-Clients". Birthdays come over; the names of the document files don't (files come later, with R2).
  Invalid VAT, TIN and PV numbers come as written; `reports/customers-to-correct.xlsx` lists them for the customers.
- **Quotations** (`04`, every suggestion approved, except row 6):
  - **5.** A paid quotation that was deleted and never invoiced comes as cancelled after payment. Only invoices count as income, never a
    quotation marked payment confirmed.
  - **6.** Service and warranty quotations come over too, linked to their repair or claim; 2 name no repair.
    An open one whose repair or claim was invoiced from another quotation comes as cancelled, "Replaced by GPQ-…".
    The ERP gets quotations for repairs and warranty claims; their invoices can also be made without one
    (`docs/plans/after-sales-quotations.md`).
  - **7, 12.** Rupee discounts are taken off before VAT, and the customer's total stays the same. **10.** The 2 mistyped
    customer codes are corrected.
- **Invoices** (`05`, every suggestion approved, except):
  - **1.** The 6 service invoices saved without a type come at 0.00, as printed, 26SEP_GP01_445 too. The charge stays in
    the internal notes.
  - **10.** The 7 whose cancel was asked and never decided aren't cancelled; nor are their delivery notes (`06`, row 6).
  - **11.** Fractions of a unit are accepted (1.5 m of cable), so those 5 lines keep their real quantity and price, and the
    2 products (`CABKLCE6MMXXXXX`, `HWALCLNLT2XXXXX`) come ticked "Sold in fractions".
- **Delivery notes** (`06`, every suggestion approved): Pending ones older than 7 days are issued.
- **Permissions:** Warehouse team: enter GRN deliveries and put them in stock; its admin also cancels a GRN before
  stock. Procurement admin and Management: approve or reject GRNs. Management: approve or reject stock adjustments.
- **Permissions, credit notes:** Finance team makes and edits, its admin cancels, Management approves or rejects; Sales
  and Warehouse see them.
- **Permissions, repair and warranty quotations** (approved 29 December 2026): as their invoices. Technical team views, makes
  and edits; its admin also changes prices and fees, and cancels. Finance team views and confirms payment and credit; its
  admin also undoes a confirmation. Management views.
- **13. Old delivered notes:** delivered, at the old time, by System Bot (`06`, row 3).
- **14. Finalized on a later day than printed:** the finalized day.
- **15. Payment receipts:** come over into their own tables, for a later report.
- **18.** The 7 serials put back by hand stay sold. **20.** Changed by `05`, row 1. **21.** Accepted.

- **Credit notes and receipts** (`08`): every suggestion approved; receipts as in 15 above, so no Excel file is made.
- **Serial numbers** (`09`, every suggestion approved, except):
  - **1. Warranty on sold units:** a unit sold without one stays without one, as in 5 and 6 above (the owner's last word).
  - **5.** A repair or claim whose serial number is no unit of ours and that names no invoice of ours is non-GP; its
    customer stays as text. One that names an invoice of ours stays linked to it and its customer.
  - **11.** Packages that link to their products come later, as a module.
  - **15.** `02` wins: never more units in stock than stock, or no new serial could be added to that product.
- **After sales** (`10`, every suggestion approved): **7.** A repair or warranty claim may be free. A 0.00 repair invoice is
  finalized without a payment method or a confirmation, as a warranty one.

## Step 8: requisitions, purchase orders, GRNs

The owner's answers of 2026-12-29 to `reports/07-procurement.md`, by its row number. Where they differ from the
report's suggestion, they win.

- **1, 2. GRNs without an order:** create an international IR, or for a local supplier an IR and a PO (GPGRN-0024, at 379.85).
  Created by System Bot, approved by the Super Admin.
- **3, 4, 6, 7, 15:** as suggested. GPGRN-0021 becomes delivery 2 of GPGRN-0019; GPGRN-0123 moves to GPIR-0104; the
  received product goes on the lines of GPIR-0076 and GPIR-0113.
- **5. The 4 short GRNs:** completed (not "incomplete delivery"), by the Super Admin.
- **8. GPPO-0012:** import it as cancelled after approval.
- **9. Amounts:** calculated from the full old price, then each value is rounded to 2 decimals.
- **10. Old IRs:** approval was switched off then, so their approval is automatic.
- **11. Old POs:** approved by Cao Wenhui. GPPO-0001 was cancelled before approval and has none.
- **12. GRN approvals:** the new ERP gets GRN approval, so the 144 old ones come over with their approver and date.
- **13. Cancelled without a name:** System Bot where the ERP needs one; it needs only a reason and a date.
- **14. International not filled in:** worked out, as suggested.

## For later steps

- **Invoices (6):** decide who finalized GP-19142; the old ERP says Sajana Gamage. Also,
  an uploader is not always the sales manager; don't fill `salesManagerId` from it blindly.
- **Delivery notes (7):** some old notes have one person as both verifier and issuer; a setting per warehouse decides
  whether the new ERP allows it.
- **Products and stock (3, 12):** the old ERP still assembles system packages; the new ERP has no module for them yet.
