import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod"
import { actorOf } from "#security/auth.plugin.js"
import { checkedSms, checkSmsBody, sendSmsBody, sentSms } from "./sms.schema.js"
import { checkSms, sendSms } from "./sms.service.js"

const routes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "/send",
    {
      schema: {
        description:
          "Sends one SMS to up to 1000 numbers through Dialog eSMS, once. 503 SMS_NOT_SET_UP, 502 SMS_LOGIN_FAILED and 502 SMS_NOT_SENT: " +
          "nothing was sent; send again with a new transactionId. 504 SMS_RESULT_UNKNOWN: it may have been sent; check it first.",
        body: sendSmsBody,
        response: { 200: sentSms },
      },
      config: { permission: "SMS.VIEW" },
    },
    (req) => sendSms(req.body, actorOf(req)),
  )

  app.post(
    "/check",
    {
      schema: { description: "How far Dialog is with a message. Sends nothing.", body: checkSmsBody, response: { 200: checkedSms } },
      config: { permission: "SMS.VIEW" },
    },
    (req) => checkSms(req.body.account, req.body.transactionId),
  )
}

export default routes
