import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod"
import { readRequestKey } from "#http/requestKey.js"
import { actorOf } from "#security/auth.plugin.js"
import {
  cancelWarrantyQuotationBody,
  createWarrantyQuotationBody,
  listWarrantyQuotationsQuery,
  warrantyQuotation,
  warrantyQuotationIdParams,
  warrantyQuotationIdsQuery,
  warrantyQuotationPage,
  warrantyQuotationSummaryList,
  updateWarrantyQuotationBody,
} from "./warranty-quotations.schema.js"
import {
  cancelWarrantyQuotation,
  confirmWarrantyQuotation,
  createWarrantyQuotation,
  getWarrantyQuotation,
  listWarrantyQuotations,
  listWarrantyQuotationsByIds,
  undoWarrantyQuotationConfirmation,
  updateWarrantyQuotation,
} from "./warranty-quotations.service.js"

// Each action has its own route and permission (docs/plans/after-sales-quotations.md). A warranty quotation is a `Quotation`
// with its own live event (`warrantyQuotation`, GET /api/v1/events, warranty-quotations.events.ts); /quotations/… refuse or leave it
// out. POST /warranty-invoices invoices it.
const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/",
    {
      schema: { querystring: listWarrantyQuotationsQuery, response: { 200: warrantyQuotationPage } },
      config: {
        permission: "WARRANTY_QUOTATIONS.VIEW",
        cache: ["Quotation", "Customer", "Troubleshoot", "User"],
      },
    },
    (req) => listWarrantyQuotations(req.query),
  )

  // The rows a live `warrantyQuotation` event names. Not cached: the event can arrive before the Quotation cache is cleared, and
  // a cached copy would bring the old row back.
  app.get(
    "/by-ids",
    {
      schema: { querystring: warrantyQuotationIdsQuery, response: { 200: warrantyQuotationSummaryList } },
      config: { permission: "WARRANTY_QUOTATIONS.VIEW" },
    },
    (req) => listWarrantyQuotationsByIds(req.query.ids),
  )

  app.get(
    "/:id",
    {
      schema: { params: warrantyQuotationIdParams, response: { 200: warrantyQuotation } },
      config: {
        permission: "WARRANTY_QUOTATIONS.VIEW",
        cache: ["Quotation", "QuotationItem", "Invoice", "Customer", "Product", "Troubleshoot", "User"],
      },
    },
    (req) => getWarrantyQuotation(req.params.id),
  )

  app.post(
    "/",
    {
      schema: {
        body: createWarrantyQuotationBody,
        response: { 201: warrantyQuotation },
        description:
          "An active quotation for a troubleshoot confirmed for replacement, emailed or not (409 `TROUBLESHOOT_STATUS` otherwise; " +
          "409 `QUOTATION_OPEN` when it has one not invoiced yet, `WARRANTY_INVOICE_EXISTS` when it has an invoice that isn't " +
          "cancelled). Its lines are the replacement products at 0.00. The fee is the claim's unless `fee` is sent, with VAT unless " +
          "`addVat` is false; another fee or no VAT needs `WARRANTY_QUOTATIONS.CHANGE_FEE` (403). The customer is a GP claim's own; " +
          "a non-GP claim needs `customerId`. Stock isn't checked: its invoice does.",
      },
      config: { permission: "WARRANTY_QUOTATIONS.CREATE" },
    },
    async (req, reply) => reply.status(201).send(await createWarrantyQuotation(req.body, actorOf(req), req.user.permissions, readRequestKey(req.headers))),
  )

  app.patch(
    "/:id",
    {
      schema: {
        params: warrantyQuotationIdParams,
        body: updateWarrantyQuotationBody,
        response: { 200: warrantyQuotation },
        description:
          "Active or expired only (409 `QUOTATION_STATUS`; a confirmed one is undone first). Sending `lines` replaces every line; " +
          "sending `lines`, `fee` or `addVat` prices the fee again with the current VAT rate. Changing the fee or its VAT needs " +
          "`WARRANTY_QUOTATIONS.CHANGE_FEE` (403); sending the ones it has isn't a change.",
      },
      config: { permission: "WARRANTY_QUOTATIONS.EDIT" },
    },
    (req) => updateWarrantyQuotation(req.params.id, req.body, actorOf(req), req.user.permissions),
  )

  app.post(
    "/:id/confirm-payment",
    {
      schema: {
        params: warrantyQuotationIdParams,
        response: { 200: warrantyQuotation },
        description:
          "Active or expired with a fee becomes paymentConfirmed (409 `QUOTATION_STATUS`; 409 `CONFIRMATION_MISMATCH` when it is " +
          "0.00: its invoice is made without confirming). Its invoice then starts payment confirmed. Written to the claim's history.",
      },
      config: { permission: "WARRANTY_QUOTATIONS.CONFIRM_PAYMENT" },
    },
    (req) => confirmWarrantyQuotation(req.params.id, "payment", actorOf(req)),
  )

  app.post(
    "/:id/confirm-credit",
    {
      schema: {
        params: warrantyQuotationIdParams,
        response: { 200: warrantyQuotation },
        description: "As confirm-payment, for a customer given credit: it becomes creditConfirmed.",
      },
      config: { permission: "WARRANTY_QUOTATIONS.CONFIRM_CREDIT" },
    },
    (req) => confirmWarrantyQuotation(req.params.id, "credit", actorOf(req)),
  )

  app.post(
    "/:id/undo-confirmation",
    {
      schema: {
        params: warrantyQuotationIdParams,
        response: { 200: warrantyQuotation },
        description: "A payment or credit confirmed quotation back to active (409 `QUOTATION_STATUS`). Written to the claim's history.",
      },
      config: { permission: "WARRANTY_QUOTATIONS.UNDO_CONFIRMATION" },
    },
    (req) => undoWarrantyQuotationConfirmation(req.params.id, actorOf(req)),
  )

  app.post(
    "/:id/cancel",
    {
      schema: {
        params: warrantyQuotationIdParams,
        body: cancelWarrantyQuotationBody,
        response: { 200: warrantyQuotation },
        description:
          "With a reason, kept in the claim's history too (409 `QUOTATION_STATUS` when already cancelled; 409 " +
          "`INVOICE_NOT_CANCELLED` until the invoice made from it is cancelled). It isn't reopened: a new one is made instead.",
      },
      config: { permission: "WARRANTY_QUOTATIONS.CANCEL" },
    },
    (req) => cancelWarrantyQuotation(req.params.id, req.body.reason, actorOf(req)),
  )
}

export default routes
