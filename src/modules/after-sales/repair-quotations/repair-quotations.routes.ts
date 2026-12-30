import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod"
import { readRequestKey } from "#http/requestKey.js"
import { actorOf } from "#security/auth.plugin.js"
import {
  cancelRepairQuotationBody,
  createRepairQuotationBody,
  listRepairQuotationsQuery,
  repairQuotation,
  repairQuotationIdParams,
  repairQuotationIdsQuery,
  repairQuotationPage,
  repairQuotationSummaryList,
  updateRepairQuotationBody,
} from "./repair-quotations.schema.js"
import {
  cancelRepairQuotation,
  confirmRepairQuotation,
  createRepairQuotation,
  getRepairQuotation,
  listRepairQuotations,
  listRepairQuotationsByIds,
  undoRepairQuotationConfirmation,
  updateRepairQuotation,
} from "./repair-quotations.service.js"

// Each action has its own route and permission (docs/plans/after-sales-quotations.md). A repair quotation is a `Quotation`
// with its own live event (`repairQuotation`, GET /api/v1/events, repair-quotations.events.ts); /quotations/… refuse or leave it
// out. POST /repair-invoices invoices it.
const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/",
    {
      schema: { querystring: listRepairQuotationsQuery, response: { 200: repairQuotationPage } },
      config: {
        permission: "REPAIR_QUOTATIONS.VIEW",
        cache: ["Quotation", "Customer", "Repair", "RepairReceivedNote", "RepairReceivedNoteItem", "User"],
      },
    },
    (req) => listRepairQuotations(req.query),
  )

  // The rows a live `repairQuotation` event names. Not cached: the event can arrive before the Quotation cache is cleared, and
  // a cached copy would bring the old row back.
  app.get(
    "/by-ids",
    {
      schema: { querystring: repairQuotationIdsQuery, response: { 200: repairQuotationSummaryList } },
      config: { permission: "REPAIR_QUOTATIONS.VIEW" },
    },
    (req) => listRepairQuotationsByIds(req.query.ids),
  )

  app.get(
    "/:id",
    {
      schema: { params: repairQuotationIdParams, response: { 200: repairQuotation } },
      config: {
        permission: "REPAIR_QUOTATIONS.VIEW",
        cache: ["Quotation", "QuotationItem", "Invoice", "Customer", "Product", "Repair", "RepairPart", "RepairReceivedNote", "RepairReceivedNoteItem", "User"],
      },
    },
    (req) => getRepairQuotation(req.params.id),
  )

  app.post(
    "/",
    {
      schema: {
        body: createRepairQuotationBody,
        response: { 201: repairQuotation },
        description:
          "An active quotation for a repair in progress or completed (409 `REPAIR_STATUS` otherwise; 409 `QUOTATION_OPEN` when it " +
          "has one not invoiced yet, `REPAIR_INVOICE_EXISTS` when it has an invoice that isn't cancelled). One line per spare part, " +
          "priced from the product unless `prices` says otherwise, no discounts, plus the repair's service charge (`serviceCharge` " +
          "is required while the repair has none: 400), each with VAT, exactly as its invoice will have them. The customer is the " +
          "note's unless `customerId` is sent (required for a non-GP item: 400). Other prices or another charge need " +
          "`REPAIR_QUOTATIONS.CHANGE_PRICES`, and 0 for a non-GP repair without a charge `REPAIRS.NO_CHARGE` (403).",
      },
      config: { permission: "REPAIR_QUOTATIONS.CREATE" },
    },
    async (req, reply) => reply.status(201).send(await createRepairQuotation(req.body, actorOf(req), req.user.permissions, readRequestKey(req.headers))),
  )

  app.patch(
    "/:id",
    {
      schema: {
        params: repairQuotationIdParams,
        body: updateRepairQuotationBody,
        response: { 200: repairQuotation },
        description:
          "Active or expired only (409 `QUOTATION_STATUS`; a confirmed one is undone first). Sending `prices` or `serviceCharge` " +
          "(`prices: []` will do) reads the lines again from the repair's spare parts and prices every one (current cost and VAT " +
          "rate); a part whose price isn't sent keeps its own. Changing a price or the charge needs " +
          "`REPAIR_QUOTATIONS.CHANGE_PRICES` (403); sending the ones it has isn't a change.",
      },
      config: { permission: "REPAIR_QUOTATIONS.EDIT" },
    },
    (req) => updateRepairQuotation(req.params.id, req.body, actorOf(req), req.user.permissions),
  )

  app.post(
    "/:id/confirm-payment",
    {
      schema: {
        params: repairQuotationIdParams,
        response: { 200: repairQuotation },
        description:
          "Active or expired becomes paymentConfirmed (409 `QUOTATION_STATUS`; 409 `PARTS_CHANGED` while the repair's spare parts " +
          "aren't the ones quoted: update it first; 409 `CONFIRMATION_MISMATCH` when it is 0.00: its invoice is made without " +
          "confirming). Its invoice then starts payment confirmed. Written to the job's history.",
      },
      config: { permission: "REPAIR_QUOTATIONS.CONFIRM_PAYMENT" },
    },
    (req) => confirmRepairQuotation(req.params.id, "payment", actorOf(req)),
  )

  app.post(
    "/:id/confirm-credit",
    {
      schema: {
        params: repairQuotationIdParams,
        response: { 200: repairQuotation },
        description: "As confirm-payment, for a customer given credit: it becomes creditConfirmed.",
      },
      config: { permission: "REPAIR_QUOTATIONS.CONFIRM_CREDIT" },
    },
    (req) => confirmRepairQuotation(req.params.id, "credit", actorOf(req)),
  )

  app.post(
    "/:id/undo-confirmation",
    {
      schema: {
        params: repairQuotationIdParams,
        response: { 200: repairQuotation },
        description: "A payment or credit confirmed quotation back to active (409 `QUOTATION_STATUS`). Written to the job's history.",
      },
      config: { permission: "REPAIR_QUOTATIONS.UNDO_CONFIRMATION" },
    },
    (req) => undoRepairQuotationConfirmation(req.params.id, actorOf(req)),
  )

  app.post(
    "/:id/cancel",
    {
      schema: {
        params: repairQuotationIdParams,
        body: cancelRepairQuotationBody,
        response: { 200: repairQuotation },
        description:
          "With a reason, kept in the job's history too (409 `QUOTATION_STATUS` when already cancelled; 409 " +
          "`INVOICE_NOT_CANCELLED` until the invoice made from it is cancelled). It isn't reopened: a new one is made instead.",
      },
      config: { permission: "REPAIR_QUOTATIONS.CANCEL" },
    },
    (req) => cancelRepairQuotation(req.params.id, req.body.reason, actorOf(req)),
  )
}

export default routes
