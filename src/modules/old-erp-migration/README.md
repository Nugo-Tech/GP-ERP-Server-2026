# old-erp-migration: moving the old ERP's data

Moves the old ERP (MongoDB) into this one, step by step, and keeps the written proof of every step. It stands alone: no
other module imports it and it has no routes, so the folder and its line in `package.json` can be removed once the old
ERP is retired.

## Running it

```bash
npm run old-erp -- all C:/mongo-backups/gp-system-backend        # or: inventory, users
npm run old-erp -- import-users C:/mongo-backups/gp-system-backend --database <name>            # preview
npm run old-erp -- import-users C:/mongo-backups/gp-system-backend --database <name> --apply    # writes
```

The whole import:

```bash
npm run old-erp -- contentful <out dir>                                        # freezes the product names in a file
npm run old-erp -- import <backup dir> --contentful <file> --contentful <older file>                     # preview: records only, no database
npm run old-erp -- import <backup dir> --contentful <file> --contentful <older file> --database <name>   # preview, and checks that database
npm run old-erp -- import <backup dir> --contentful <file> --contentful <older file> --database <name> --apply
npm run old-erp -- check <backup dir> --contentful <file> --contentful <older file> --database <name>    # proves a finished import again
```

- `import` fills an **empty** database (`db:install`, `db:deploy`, `db:seed`). It refuses `ERP-DB`, a database other than
  `<name>`, and one with rows no finished step wrote. It writes the records first, and stops there when anything has no rule.
- Each step is one transaction and is recorded in `old_erp.import_step` with it. Run the same command again after an
  interruption: finished steps are checked against the plan and the rest continues. Another backup or Contentful file is
  refused. `--from <step>` only makes sure it continues where you expect.
- `check` compares every step's figures with a finished import and runs the final check again, with the same files. It only
  reads the database, lists every difference and writes `13-final-check-<database>.md`. It is right until the first new
  document or change: afterwards the figures differ because people work.
- **Two Contentful files, the live one first:** a SKU it no longer has comes from the older export. With the live file alone
  step 3 stops at BATDEX12V35AHXX, a product without a name.
- **Give the same files, in the same order, every time**: preview, `--apply`, each continuation and `check`. The fingerprint
  saved in the database covers the backup and every Contentful file, so other files are refused.
- **Keep the server stopped until it is done.** It would check Contentful and expire old quotations by itself.
- The triggers stay on. `<Table>_notify_change` sends one message per table, because Postgres drops repeated ones in a
  transaction. The live-update triggers send one short message per row, all at the commit: some megabytes at most for
  the largest step, where the queue holds 8 GB, and nobody listens while the server is stopped. `changedAtMs` becomes
  the time of the import, which is right: every client loads the row as new.

- It needs a `mongodump` folder and `bsondump` (MongoDB Database Tools) on the PATH.
- `inventory`, `users` and `all` only read the backup and write `records/<day of the backup>/`. They use no database.
- `import-users` uses the database of `DATABASE_URL` and stops when its name isn't `<name>`. Without `--apply` it only
  shows what it would add. It never touches `ERP-DB`. Run again, it adds only what is missing, and reports what differs.
- On a server, after `npm run build`: `node dist/src/modules/old-erp-migration/old-erp.cli.js all <backup dir> --out <dir>`.
- It ends with an error when something in the backup has no place in the plan.

The records are generated: change the decisions or the code and run it again, never the records. They hold staff names,
emails and phone numbers, so share them with care. Passwords and sign-in tokens are never written.

## Rules

1. **Nothing is lost silently.** What can't be moved, or is moved differently, is listed in the step's record.
2. **Decisions are the owner's.** They are written in a `*.decisions.ts` file and stay proposals until approved.
3. **One step at a time**, in the order of `old-erp.plan.ts`: record, the owner's approval, import, check.
4. **An import only adds**, into a new database. It never deletes or replaces rows.
5. **Amounts are never recalculated without saying so.** Numbers from the backup stay text until they become a `Decimal`.

## Progress

| Step | Record | Approved | Imported |
|---|---|---|---|
| 0 Inventory and empty database | made | – | – |
| 1 Roles and users | made | yes, decisions in `LOG.md` | 2026-12-22, `GP-ERP-SYSTEM-PROD` |
| 2 Suppliers | made | yes, decisions in `LOG.md` | – |
| 3 Categories and products | made | yes, decisions in `LOG.md` | – |
| 4 Customers | made | yes, decisions in `LOG.md` | – |
| 5 Quotations and sales orders | made | yes, decisions in `LOG.md` | – |
| 6 Invoices | made | yes, decisions in `LOG.md` | – |
| 7 Delivery notes | made | yes, decisions in `LOG.md` | – |
| 8 Requisitions, purchase orders, GRNs | made | yes, decisions in `LOG.md` | – |
| 9 Payment receipts and credit notes | made | yes, decisions in `LOG.md` | – |
| 10 Serial numbers | made | yes, decisions in `LOG.md` | – |
| 11 Repairs and warranty claims | made | yes, decisions in `LOG.md` | – |
| 12 Stock and number counters | made | yes, decisions in `LOG.md` | – |
| 13 Final check | made | – | – |

## Adding a step

A step is an `ImportStep` (`old-erp.step.ts`) in the list of `old-erp.steps.ts`. Copy `old-erp.suppliers.ts`, the smallest.

1. **Plan** (`old-erp.<name>.rules.ts`, pure and unit-tested): old records in, new rows and problems out. Read the backup
   with `context.source.read("invoices")`; a collection is read once and shared, so don't change its records.
2. **Ids:** `context.ids.text("Customer")` or `context.ids.number("Invoice")`. Link rows with them; the sequences are moved
   past them afterwards. Several steps may add to one table: the numbers go on.
3. **Links:** `context.get("users").of(oldId)` or `.named(name)` (null = no user), `context.get("customers").byCode(code,
   typedNameOf(invoice))` or `.byOldId(id)` (null = only a typed name), `context.get("products").get(key(sku))`. A sold
   line and the old line it came from, with its serial numbers: `context.get("invoices").get(key(number))?.items`; whether
   its goods left: `context.get("deliveryNotes").get(invoiceId)`. Give the next steps yours with `context.set("receipts",
   map)`; a new map gets a line in `Maps` (`old-erp.context.ts`).
4. **Values:** `old-erp.values.ts`. Numbers of the backup are text: `money()` rounds to 2 decimals, `decimal()` keeps all.
   Never `Number()` on an amount. `createdAt` is the old time.
5. **Problems:** anything no rule covers. One stops the whole import before it writes. A decision about one document goes
   into `old-erp.<name>.decisions.ts` by its number, with what the document must still look like; when it doesn't, that is a problem.
6. **Rows:** every row of an insert has the same columns, `null` where it has nothing. Order the inserts so that a row
   comes after the rows it links to. `write` is for what inserts can't do.
7. **Checks:** counts and totals, planned against stored, of the step's own rows only: they run again when an interrupted
   import continues, after other steps may have added to the same table.
8. **Record:** list by document number every value created or changed, and why. It is the only place they are listed.

## Files

| File | Holds |
|---|---|
| `old-erp.cli.ts` | the command |
| `old-erp.backup.ts` | reading the backup |
| `old-erp.plan.ts` | the steps, and where every old collection goes |
| `old-erp.inventory.ts` | step 0 |
| `old-erp.users.ts`, `.rules.ts`, `.decisions.ts` | step 1: reading, matching people, who becomes whom |
| `old-erp.users.import.ts` | step 1: adding the roles and users to the new database |
| `old-erp.import.ts`, `.rules.ts`, `.write.ts` | the import: running the steps, what it may run on, bulk inserts and checks |
| `old-erp.step.ts`, `old-erp.steps.ts` | what a step is, and the list of them |
| `old-erp.context.ts` | what the steps share: the backup, new ids, and which new row an old value became |
| `old-erp.values.ts` | old text, dates and amounts to new values |
| `old-erp.contentful.ts` | saving Contentful's products to a file and reading it |
| `old-erp.suppliers.*`, `old-erp.products.*`, `old-erp.customers.*` | steps 2, 3 and 4 |
| `old-erp.invoices.read.ts`, `old-erp.sales.amounts.ts` | what an old invoice is, and its printed amounts shared out to its lines: steps 5 and 6 use both |
| `old-erp.sales.constraints.ts` | the database's own rules for the sales documents, checked in the preview. Its test compares it with the migrations |
| `old-erp.quotations.*`, `old-erp.invoices.*`, `old-erp.deliveries.*` | steps 5, 6 and 7 |
| `old-erp.procurement.*` | step 8: `.rules.read` reads the old documents, `.rules.decisions` applies the decisions, `.rules` makes the rows, `.rules.constraints` checks them against the database's rules |
| `old-erp.receipts.*`, `old-erp.credit-notes.rules.ts` | step 9 |
| `old-erp.serials.*` | step 10: `.read` gathers everything about a serial, `.rules` decides what it is now and writes its history |
| `old-erp.after-sales.*` | step 11: `.rules` makes the rows, `.constraints` has the database's rules, `.decisions` single claims |
| `old-erp.stock.rules.ts` | what stock comes over: step 12 writes it, and step 10 never puts more units in stock |
| `old-erp.stock.ts`, `old-erp.numbers.rules.ts` | step 12: stock through the stock module, and the proof that new numbers are free |
| `old-erp.final.*`, `old-erp.check.ts` | step 13, and the command `check`, which runs it again |
| `old-erp.constraints.ts` | checking planned rows against the database's own rules, named per table in the steps' `.constraints.ts` |
| `old-erp.markdown.ts` | tables and dates in the records |
| `records/` | the generated proof, one folder per backup |
| `LOG.md` | the owner's decisions and what is open, only as they stand now |

The scripts `scripts/import-old-*.ts` are the first attempt (November 2026). Their rules are a source for the next
steps, but don't run them: `import-old-data.ts` empties tables before it writes.
