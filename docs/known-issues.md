# Known issues

Problems found in the code but not fixed yet. Delete an entry when it's fixed.

Last checked: 2026-12-30.

## Older databases: times the app saved read 5:30 early

The app's database session runs in UTC (`src/platform/core/db.ts`), so a saved time is the true instant, whatever the
server's default time zone is. Before that it ran in the server's default, `Asia/Colombo` here, and the Prisma adapter
sends a time without its offset, so each time the app saved was stored 5:30 early.

- **Which databases:** those with rows saved before the change (`ERP-DB`, `GP-ERP-SYSTEM-PROD`). A database first used
  after it has none.
- **What reads early:** every time the app saved then, by 5:30: `createdAt`, `modifiedAt`, `finalizedAt`, `cancelledAt`,
  `issuedAt`, the old-data imports' times, … A time between 00:00 and 05:30 shows the day before. SQL reports already
  read them so; now the app does too.
- **What is right:** times the database made itself (`now()` in SQL, column defaults used by SQL migrations). The app
  used to show them 5:30 late. Also the calendar dates (`@db.Date`) and `changedAtMs`.
- **Right after the switch:** saved sessions end 5:30 sooner, so some users sign in again, and a product change waiting
  for its 24 hours is synced up to 5:30 sooner.
- **The old users import** (`npm run old-erp`) compares creation dates, so on `GP-ERP-SYSTEM-PROD` its preview shows
  every user's as 5:30 different.

The rows are left as they are: nothing in a row says which way it was written, so a blanket shift would break the right
ones.

## Comments that don't match the ids

- `schema.prisma`: the comment above `model Customer` says `CUS000001`; ids are `CUST000001`.

## Duplicate indexes

- `@@index([id])` on Customer and Supplier repeats the primary key's index. The migrations that created them are
  applied, so remove the line from both models and drop `Customer_id_idx` and `Supplier_id_idx` in a new migration.

## Found in the review before the test deployment (2026-12-30)

- **The app must send an `Idempotency-Key` for stock adjustments** (`POST /products/:id/stock-adjustments`). The server
  returns the first adjustment for a repeated key, but until the client sends one a retry is applied twice.
- Deleting a category or branch at the same moment something starts using it isn't locked, so both can succeed.
- `serial-items.service.units.ts`: a serial can't equal a pallet number, but a new pallet number isn't checked against
  existing serials.
- `numbers.service.ts`: `getSettings()` runs inside the caller's transaction. It is nearly always cached; just after a
  settings change, many creates at once each need a second connection.
- When one repair holds a unit that has a serial but isn't scanned yet, another repair's new serial, or lowering a GRN
  delivery, can be refused (409) until that unit is scanned. No figure goes wrong.
- To decide: a GP claim accepts a deleted customer, who may still be the real buyer.
- `invoice-report` and `item-report` limit their invoices but not their credit notes.
- `npm audit` lists problems in tools and in exceljs's zip reader. None is reachable through the API (the server only
  writes Excel files). Prisma's and exceljs's fixes are major versions.
- The `scripts/import-old-*.ts` scripts are replaced by `old-erp-migration` and unsafe on a migrated database.
