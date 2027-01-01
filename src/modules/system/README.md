# system: what every screen relies on

| Module | URL | Frontend | What it is |
|---|---|---|---|
| `auth/` | `/api/v1/auth` (`/login`, `/logout`, `/me`) | `pages/Login`, `app/auth.ts` | sign in and out; who is signed in, with their permissions |
| `events/` | `/api/v1/events` | `app/liveEvents.ts` | the one live stream (server-sent events) every open screen listens to |
| `health/` | `/api/v1/health` | none | `db` status (`ok`, `down`) |
| `numbers/` | none | none | `nextDocumentNumber(tx, type, branchId, { draft })`: every document's number |
| `schedules/` | none | none | `startSchedules()`: the jobs that run at midnight, company time |
| `sms/` | `/api/v1/sms` (`/send`, `/check`) | `pages/Sms` | sends an SMS through Dialog eSMS, from the transactional or the promotional account |

No stock or money here.

- **Numbers** look like `IN26DEC01000001`: type, year, month (company timezone), the document's branch code, and a
  counter per type, branch and month. Drafts count on their own (`…-draft`). Always called inside the transaction that
  saves the document, so a rollback gives the number back. A new document type adds its two letters to `DocumentType`.
- **Events:** the database is the source of every event (a trigger's `pg_notify` on commit), so a rolled-back change is
  never announced. See "Live updates" in `AGENTS.md`.
- **SMS:** one request sends one message, once. Nothing retries or runs on its own, and nothing is stored: who sent what
  (not the text or the numbers) is in the server log. The client gives each message its `transactionId`, and Dialog
  refuses one it has seen. `SMS_RESULT_UNKNOWN` is the only answer after which a message may have gone out: check it
  before sending again. Accounts: `ESMS_*` in `.env.example`.
