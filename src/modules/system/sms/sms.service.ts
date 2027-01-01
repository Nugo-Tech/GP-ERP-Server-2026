import { logger } from "#core/logger.js"
import type { Actor } from "#security/auth.plugin.js"
import { getToken, postCheck, postMessage, toText } from "./sms.dialog.js"
import { SmsCheckError, SmsNotSentError, SmsResultUnknownError } from "./sms.errors.js"
import type { SendSmsBody, SentSms, SmsAccount } from "./sms.schema.js"

const NO_CAMPAIGN_CODE = "103"

// The answers that mean Dialog did not take the message. Any other failure, 104 (transaction id already used) and 999
// (server error) included, may be a message it did take.
const notSentReasons: Record<string, string> = {
  "100": "Dialog ended the sign-in. Press Send again to sign in anew.",
  "101": "Dialog found a wrong value in the message.",
  "102": "Dialog doesn't know this account.",
  "105": "Dialog ended the sign-in. Press Send again to sign in anew.",
  "106": "Dialog ended the sign-in. Press Send again to sign in anew.",
  "107": "Dialog found a missing or wrong value in the message.",
  "108": "This account may not send with that mask.",
  "109": "None of the numbers can receive this message.",
  "110": "This account can't pay with a package. Choose the wallet.",
  "111": "The package only pays for messages of this month.",
  "112": "The package has too few messages left.",
  "113": "Dialog's packages are under maintenance.",
  "114": "The wallet balance is too low.",
  "115": "Dialog refused the username or password.",
  "116": "The Dialog account is locked.",
  "117": "Too many requests. Wait a minute and try again.",
  "118": "Dialog doesn't send at this time (generally 8:00 PM to 8:00 AM).",
  "119": "The account's wallet limit has been reached.",
}

/** Sends one message, once. Only SMS_RESULT_UNKNOWN leaves open whether it was sent. */
export async function sendSms(body: SendSmsBody, actor: Actor): Promise<SentSms> {
  const { account, transactionId } = body
  const token = await getToken(account)
  const log = logger.child({ sms: { account, transactionId, recipients: body.recipients.length, sentBy: actor.id } })

  // Logged before the call too, so a message whose answer never came can still be traced.
  log.info("sending SMS")
  const answer = await postMessage(account, token, toDialogMessage(body)).catch((err: unknown) => {
    log.error({ err }, "SMS result unknown")
    throw new SmsResultUnknownError(transactionId)
  })

  if (answer.status !== "success") {
    log.warn({ errCode: answer.errCode, comment: answer.comment }, "SMS not confirmed")
    const reason = notSentReasons[answer.errCode ?? ""]
    if (!reason) throw new SmsResultUnknownError(transactionId)
    throw new SmsNotSentError(`${reason} (Dialog error ${answer.errCode}${answer.comment ? `: ${answer.comment}` : ""})`)
  }

  const campaignId = toText(answer.data.campaignId)
  log.info({ campaignId }, "SMS accepted by Dialog")
  return {
    transactionId,
    comment: answer.comment,
    campaignId,
    campaignCost: toText(answer.data.campaignCost),
    walletBalance: toText(answer.data.walletBalance),
    duplicatesRemoved: toText(answer.data.duplicatesRemoved),
    invalidNumbers: toText(answer.data.invalidNumbers),
    maskBlockedNumbers: toText(answer.data.mask_blocked_numbers),
  }
}

/** Asks Dialog whether it has a campaign for this transaction id, and how far it is. Sends nothing. */
export async function checkSms(account: SmsAccount, transactionId: number) {
  const token = await getToken(account)
  const answer = await postCheck(account, token, transactionId).catch(() => {
    throw new SmsCheckError("Dialog did not answer. Try again later.")
  })
  if (answer.status === "success") return { campaignStatus: toText(answer.data["campaign status"]) ?? "accepted" }
  if (answer.errCode === NO_CAMPAIGN_CODE) return { campaignStatus: null }
  throw new SmsCheckError(`Dialog error ${answer.errCode}: ${answer.comment}. Try again.`)
}

/** Optional fields left undefined are left out of the JSON, so Dialog uses its defaults. */
function toDialogMessage(body: SendSmsBody) {
  return {
    msisdn: body.recipients.map((mobile) => ({ mobile })),
    message: body.message,
    transaction_id: body.transactionId,
    sourceAddress: body.sourceAddress,
    payment_method: body.paymentMethod,
    push_notification_url: body.pushNotificationUrl,
  }
}
