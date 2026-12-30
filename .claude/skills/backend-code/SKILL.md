---
name: backend-code
description: How GP ERP server code is written. Use whenever writing, changing, reviewing, refactoring or debugging any file in GP-ERP-Server (src/, prisma/, test/, scripts/): module layout, the order inside each kind of file, naming, services, schemas, rules, routes, transactions, money, errors, caching, tests, comments. Read it before the first edit.
---

# Backend code: correct first, simple to read, every rule in one place

The server is the only guard of the company's money and stock. Someone who has never seen this code, a developer or an
agent, must be able to find a feature from the folder, file and function names alone, read it once from top to bottom,
and trust that nothing else does it differently. When goals clash: **correct → fast → simple to read → short**.

## Principles

1. **One source of truth.** Every business rule, calculation, status list and check lives in exactly one place. Before
   writing one, search for it (`lock`, `assert`, `check`, `next…`, `…Amounts`). If it exists, call it; if it is in the
   wrong place, move it to its owner. The frontend copies small helpers on purpose; the backend does not.
2. **Each module owns its data.** Only the stock module changes stock, only numbers numbers documents, only approvals
   records approvals. Another module calls the owner's exported function and never writes the owner's tables.
3. **Dependencies point down:** `routes → service → (rules, other modules' services) → platform`. `platform/` never
   imports `modules/`. Something several modules need that belongs to none of them goes into `platform/`.
4. **One responsibility** per file and per function.
5. **The simplest form that works.** Plain exported functions with plain arguments. No classes (except errors),
   controllers, repositories, dependency injection, base services or generic factories.
6. **Fail early and clearly.** Refuse a broken rule with an `AppError` and a plain sentence. Never swallow an error or
   return a half-done result.

SOLID serves readability here, not the other way round. When applying a principle would add a layer, an indirection or
an abstraction with one user, keep the direct code. Correctness, module ownership and one source of truth are never
traded away.

## Where code goes

The areas and modules are listed in `src/modules/README.md`; the reference module is `src/modules/master-data/customers/`.
Every area has a `README.md` to update when a module's behaviour changes. A new area needs the owner's approval.

| File | Holds | Never holds |
|---|---|---|
| `<name>.routes.ts` | URLs: schema, permission, cache tables, then one service call | business rules, database queries, inline zod schemas |
| `<name>.schema.ts` | zod request and response shapes, and the types inferred from them | database access, business decisions |
| `<name>.service.ts` | business operations: reads, writes, transactions, locks | `request`, `reply`, HTTP status codes |
| `<name>.rules.ts` | business constants (statuses, codes, labels) and pure decisions | database access, I/O, zod schemas |
| `<name>.errors.ts` | the module's `AppError` subclasses | |
| `<name>.events.ts` | the live events it sends | |
| `<name>.service.<part>.ts`, `<name>.rules.<part>.ts` | a part split off by meaning (`invoices.service.stock.ts`) | |
| `<name>.<system>.ts` | talking to an outside system (`troubleshoots.email.ts`) | |
| `tests/` | `*.test.ts` (unit) and `*.int.test.ts` (real database) | |

- Create only the files a module needs. Anything that reads the database is a `service`, never a `rules` file.
- There are no `utils`, `helpers` or `common` files: the name says nothing. A helper belongs to its module, or in the
  `platform/` folder that names its subject (`money`, `http`, …).
- Split a service past about 400 lines when it holds separate subjects, and name each part after its subject. Never
  split only to make a file shorter.
- `app.ts` mounts `<area>/<name>/<name>.routes.ts` at `/api/v1/<name>` by itself. A routes file may export `urlPrefix`
  to keep an older URL. Never rename a URL, permission key, error code or event when moving or renaming code.
- Imports: a `#alias` across folders, `./x.js` inside the module, `../x.js` from its `tests/`; always `.js`. Import
  another module only through its service, rules, schema or errors.

## The order inside each file

Every file of a kind reads in the same order. Leave out the parts a file doesn't need, and don't add numbered or
banner comments ("// 3. Helpers"): the order itself is the convention.

**All files.** Imports come first, together, with no blank lines between them: external packages, `#generated`,
`#` aliases, then `./` files. One blank line between top-level declarations.

**Rules**
1. Business constants (`as const satisfies …`)
2. Types derived from them
3. Collections derived from them
4. Pure decision functions

**Schema**
1. Reusable validators (ids, phone numbers)
2. Enums
3. Request schemas: params, query strings, bodies
4. Response schemas
5. Inferred types

A schema built from another must come after it, so when a request reuses a response's shape, or the reverse, define the
shared piece first. That is the only reason to leave this order.

**Service**
1. Constants, Prisma `include`/`select` objects and the types derived from them
2. Private helpers: mapping, `where` builders, loading and locking, steps of a larger operation
3. Exported functions: reads (list, sync, get, choices), create, update, lifecycle actions in the order a document goes
   through them, delete
4. Validation helpers (`assert…`), private or exported

A `const` runs when the file loads, so one that another top-level `const` uses must stand above it. `function`
declarations can be called from above.

**Routes**
1. The plugin, with its endpoints in this order: reads, create, update, lifecycle actions, delete (the service's order)
2. `export default routes`

## Names

A name says what a thing is or does, in the words the users use (invoice, claim, delivery note). Clear beats short, and
short beats long: don't repeat what the file or type already says.

| Kind | Form | Examples |
|---|---|---|
| Reads | `list…`, `get…`, `find…` (may find nothing) | `listCustomers`, `getInvoice` |
| Writes and actions | the business verb | `createInvoice`, `finalizeInvoice`, `commitStock` |
| Checks that throw | `assert…` | `assertActiveCustomer` |
| Yes/no | `is…`, `has…`, `can…`, `may…` | `isApprovalRequired` |
| Locks | `lock…` | `lockInvoiceForCancel` |
| Mapping | `to…` | `toCustomer` |
| Prisma query objects | `…Include`, `…Select`, `…Where` | `invoiceDetailInclude` |
| Prisma-derived types | what the record is | `CustomerWithSalesPerson`, not `Saved` or `Row` |
| Request schemas | `…Params`, `…Query`, `…Body` | `updateCustomerBody` |
| Response schemas | the entity, `…Row`, `…List`, `…Page` | `customer`, `customerRow` |

- Avoid names that fit anything: `data`, `row`, `result`, `item`, `info`, `config`, `temp`, `made`, `live`, `handle`,
  `process`. Say `customer`, `lockedInvoice`, `existingInvoiceId`. Accepted because everyone knows them: `tx`, `db`,
  `where`, `req`, `reply`, `actor`, Prisma's own keys (`data`, `select`), and a short name in a one-line callback.
- A boolean reads as a statement: `isCancelled`, not `cancelFlag`.

## Functions

- One function does one operation. A public function that writes reads as its steps: **load and lock → check →
  calculate → write**. When a step takes more than a few lines and has a clear name, make it a private function
  (`lockEditableInvoice`, `replaceInvoiceLines`); the public function then tells the story.
- Don't extract a step that is only one or two clear lines, or that needs so many arguments that the call is harder to
  read than the code.
- The same checks after a lock in several functions of a module are one rule: write them once. Keep the order of checks
  the same; it decides which error a user sees.
- Return early instead of nesting. No nested ternaries. Replace a dense conditional spread or a long boolean with named
  constants or an `if`.
- Arguments are plain values plus `actor: Actor`. Use an object when there are more than about four.
- Types: strict, no `any` (use `unknown` and check it), no `@ts-ignore`, no `!` on database data. Prefer inferred types,
  `satisfies` for constant objects, and a discriminated union for states with different fields. Avoid `as`.

## Validation

- The shape of a request is checked once, by zod at the edge. A service doesn't repeat it; it checks what only the
  database knows (the record exists, is active, has the right status).
- An update schema never has defaults: zod's `.partial()` keeps them, and a PATCH would reset fields. An empty array
  means "clear the list"; a missing field means "leave it".
- A response schema doesn't repeat id or format patterns: old records may not match, and a read must not fail for it.

## Data and transactions

- Writes that belong together run in one `db.$transaction`. Pass `tx` down; inside a transaction never use `db`.
- Lock what you're about to change before checking it (`SELECT … FOR UPDATE`, ordered by id), with the owner's lock
  function where there is one. The lock order is in `src/modules/README.md`.
- Validate inside the transaction when the answer could change before the write and that would break a rule; then lock
  the row it depends on, because a transaction alone doesn't hold it still. Otherwise check before it, to keep locks
  short.
- Every document create takes `Idempotency-Key`: the route passes `readRequestKey(req.headers)`, and the transaction
  starts with `documentMadeWith(tx, table, requestKey)`, before any number, lock or stock move.
- Stock changes only through the stock module's movement functions, document numbers only through `nextDocumentNumber`,
  approvals only through the approvals module.
- Set `createdBy`, `modifiedBy` and `modifiedAt` from the actor. Business records are soft deleted (`isDeleted`).
- Read only what the caller needs (`select`). Lists are paged or windowed; never load a whole document table, and never
  query inside a loop when one query can do it.
- Back a rule with a database constraint (unique, foreign key, check) wherever the database can express it.

## Money

Use `Decimal(14, 2)` and `Prisma.Decimal` arithmetic only; `toNumber()` only for the response. Amounts are calculated in
`#money`; `documentAmounts.ts` has a character-for-character copy in the client, so change both or neither. Never trust
or store a total sent by a client. Rounding, VAT and precision change only with the owner's approval and tests that
compare old and new results.

## Errors

Throw an `AppError` subclass from `#http/errors.js` (`BadRequestError`, `NotFoundError`, `ForbiddenError`, …) or from
`<name>.errors.ts`, with a sentence a user understands. Never build an error response by hand or let a raw database
message reach a client.

## HTTP

GET reads, POST creates or runs a lifecycle action (`/:id/finalize`), PATCH updates the fields sent, PUT replaces a
whole set, DELETE deletes. Every route has its permission next to it. Page, search and sync with `#http/pagination.js`.

## Caching

A GET route lists every table its response reads in `config.cache`. Database triggers clear the cache when a write
commits, for every server instance. Services never clear it. A table missing from the list means stale data: check it
whenever a response gains a field from another table.

## Comments

Names and structure explain *what*; a comment is only for the *why* they can't show: a business rule, the reason for a
lock or an order of steps, a workaround, a plan decision (`plan D20`). A complex or critical function gets one short
paragraph above it. No restating the code, no history, no dates, no counts that go stale. If a comment explains a
confusing name or block, fix the code instead.

## Tests

- Rules and pure functions get unit tests in the module's `tests/` (`npm test`, no database). Test first what moves
  money, stock, serial numbers, document statuses and permissions.
- Every new route goes into the access matrix (`test/app.test.ts`).
- Integration tests use the real shared database: write them, but run `npm run test:int` only when the owner agrees.

## Refactoring without changing behaviour

A readability change must not change what the server does. Keep exactly the same: URLs, request and response fields,
permission keys, error codes and messages, event names, cache tables, SQL, the order of locks, checks and writes, what
runs inside a transaction, and every amount and rounding. Don't edit applied migrations or generated files. A test's
expected values don't change. If you find a bug, report it separately; don't fix it inside a refactoring.

## Before reporting done

`npm run typecheck`, `npm run lint`, `npm test` and `npm run build` pass. Say what you checked and what you didn't, and
hand frontend changes (endpoints, fields, permission keys) to the user.
