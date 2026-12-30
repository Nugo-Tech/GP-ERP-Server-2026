import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod"
import { readRequestKey } from "#http/requestKey.js"
import { actorOf } from "#security/auth.plugin.js"
import { rejectBody } from "#modules/admin/approvals/approvals.schema.js"
import {
  cancelCreditNoteBody,
  createCreditNoteBody,
  creditableInvoice,
  creditableInvoiceQuery,
  creditNote,
  creditNoteIdParams,
  creditNoteIdsQuery,
  creditNotePage,
  creditNoteSummaryList,
  listCreditNotesQuery,
  updateCreditNoteBody,
} from "./credit-notes.schema.js"
import { getCreditableInvoice, getCreditableInvoiceOfNote } from "./credit-notes.service.invoice.js"
import {
  approveCreditNote,
  cancelCreditNote,
  createCreditNote,
  getCreditNote,
  listCreditNotes,
  listCreditNotesByIds,
  rejectCreditNote,
  updateCreditNote,
} from "./credit-notes.service.js"

const REFUSALS =
  "409 `CREDIT_NOTE_INVOICE` when the invoice or its goods can't be credited, `CREDIT_LIMIT` for more goods or money than " +
  "is left, `RETURNED_UNITS` when the picked units don't fit, `TOTALS_CHANGED` when `expectedGrandTotal` differs."

// Each action has its own route and permission (approving and rejecting are separate grants).
const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/",
    {
      schema: { querystring: listCreditNotesQuery, response: { 200: creditNotePage } },
      config: { permission: "CREDIT_NOTES.VIEW", cache: ["CreditNote", "Invoice", "Customer", "User"] },
    },
    (req) => listCreditNotes(req.query),
  )

  // The rows a live `creditNote` event names (GET /api/v1/events). Not cached: the event can arrive before the CreditNote
  // cache is cleared, and a cached copy would bring the old row back.
  app.get(
    "/by-ids",
    {
      schema: { querystring: creditNoteIdsQuery, response: { 200: creditNoteSummaryList } },
      config: { permission: "CREDIT_NOTES.VIEW" },
    },
    (req) => listCreditNotesByIds(req.query.ids),
  )

  // Not cached, like the next one: it is what the form is about to spend.
  app.get(
    "/creditable",
    {
      schema: {
        querystring: creditableInvoiceQuery,
        response: { 200: creditableInvoice },
        description: "What a new credit note on this invoice can credit: every line with what is left and its units. 409 `CREDIT_NOTE_INVOICE` when it can't be credited.",
      },
      config: { permission: "CREDIT_NOTES.CREATE" },
    },
    (req) => getCreditableInvoice(req.query.invoiceId),
  )

  app.get(
    "/:id/creditable",
    {
      schema: { params: creditNoteIdParams, response: { 200: creditableInvoice }, description: "The same for editing a credit note: what it credits itself is free." },
      config: { permission: "CREDIT_NOTES.EDIT" },
    },
    (req) => getCreditableInvoiceOfNote(req.params.id),
  )

  app.get(
    "/:id",
    {
      schema: { params: creditNoteIdParams, response: { 200: creditNote } },
      config: {
        permission: "CREDIT_NOTES.VIEW",
        cache: ["CreditNote", "CreditNoteItem", "CreditNoteSerialItem", "SerialItem", "Invoice", "Customer", "Product", "User", "Approval"],
      },
    },
    (req) => getCreditNote(req.params.id),
  )

  app.post(
    "/",
    {
      schema: {
        body: createCreditNoteBody,
        response: { 201: creditNote },
        description: `On a finalized invoice. Saved as pending, or approved at once when credit notes don't need approval (Admin → Approvals). ${REFUSALS}`,
      },
      config: { permission: "CREDIT_NOTES.CREATE" },
    },
    async (req, reply) => reply.status(201).send(await createCreditNote(req.body, actorOf(req), readRequestKey(req.headers))),
  )

  app.patch(
    "/:id",
    {
      schema: {
        params: creditNoteIdParams,
        body: updateCreditNoteBody,
        response: { 200: creditNote },
        description: `Pending and rejected only (409 \`CREDIT_NOTE_NOT_EDITABLE\`). Send every field; saving a rejected one submits it again. ${REFUSALS}`,
      },
      config: { permission: "CREDIT_NOTES.EDIT" },
    },
    (req) => updateCreditNote(req.params.id, req.body, actorOf(req)),
  )

  app.post(
    "/:id/approve",
    {
      schema: {
        params: creditNoteIdParams,
        response: { 200: creditNote },
        description: "Pending only (409 `CREDIT_NOTE_NOT_PENDING`). Returned goods go into stock and the reports count it from now on; nothing changes it any more.",
      },
      config: { permission: "CREDIT_NOTES.APPROVE" },
    },
    (req) => approveCreditNote(req.params.id, actorOf(req)),
  )

  app.post(
    "/:id/reject",
    {
      schema: {
        params: creditNoteIdParams,
        body: rejectBody,
        response: { 200: creditNote },
        description: "Pending only (409 `CREDIT_NOTE_NOT_PENDING`). It can then be edited and submitted again.",
      },
      config: { permission: "CREDIT_NOTES.REJECT" },
    },
    (req) => rejectCreditNote(req.params.id, req.body.reason, actorOf(req)),
  )

  app.post(
    "/:id/cancel",
    {
      schema: {
        params: creditNoteIdParams,
        body: cancelCreditNoteBody,
        response: { 200: creditNote },
        description: "Pending and rejected only (409 `CREDIT_NOTE_NOT_CANCELLABLE`): nothing moved yet.",
      },
      config: { permission: "CREDIT_NOTES.CANCEL" },
    },
    (req) => cancelCreditNote(req.params.id, req.body.reason, actorOf(req)),
  )
}

export default routes
