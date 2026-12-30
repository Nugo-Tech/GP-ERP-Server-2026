# Known issues

Problems found in the code but not fixed yet. Delete an entry when it's fixed.

Last checked: 2026-11-03.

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

## Suppliers: small bugs in the module

- `suppliers.routes.ts`: `GET /:id` has no `cache: ["Supplier"]`.
- `suppliers.service.ts`: `getSupplier` says "Customer … not found", and `?q=` doesn't search `code` although the
  query's description says it does.

## Comments that don't match the ids

- `schema.prisma`: the comment above `model Customer` says `CUS000001`; ids are `CUST000001`.

## Duplicate indexes

- `@@index([id])` on Customer and Supplier repeats the primary key's index. The migrations that created them are
  applied, so remove the line from both models and drop `Customer_id_idx` and `Supplier_id_idx` in a new migration.
