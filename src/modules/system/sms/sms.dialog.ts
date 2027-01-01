import { z } from "zod"
import { env } from "#config/env.js"
import { SmsLoginError, SmsNotSetUpError } from "./sms.errors.js"
import type { SmsAccount } from "./sms.schema.js"

// Talks to Dialog eSMS (E-SMS API Document v3.2). Every call is made once: nothing here retries.

// The login host has no hyphen, the SMS host has one.
const LOGIN_URL = "https://esms.dialog.lk/api/v2/user/login"
const SMS_URL = "https://e-sms.dialog.lk/api/v2/sms"
const TIMEOUT_MS = 30_000
const RENEW_EARLY_MS = 5 * 60_000
const INVALID_TOKEN_CODES = ["100", "105", "106"]
const REFUSED_LOGIN_CODES = ["115", "116"]

const credentials = {
  transactional: {
    usernameKey: "ESMS_TRANSACTIONAL_USERNAME",
    passwordKey: "ESMS_TRANSACTIONAL_PASSWORD",
  },
  promotional: {
    usernameKey: "ESMS_PROMOTIONAL_USERNAME",
    passwordKey: "ESMS_PROMOTIONAL_PASSWORD",
  },
} as const satisfies Record<SmsAccount, object>

const text = z.union([z.string(), z.number()]).transform(String).nullable().catch(null)

const loginAnswer = z.object({
  status: z.string(),
  comment: text,
  errCode: text,
  token: z.string().nullable().catch(null),
  expiration: z.coerce.number().catch(0),
})

const smsAnswer = z.object({
  status: z.string(),
  comment: text,
  errCode: text,
  // An empty string when Dialog refuses.
  data: z.record(z.string(), z.unknown()).catch({}),
})

export type SmsAnswer = z.infer<typeof smsAnswer>

const tokens = new Map<SmsAccount, { token: string; renewAt: number }>()
// Dialog locks an account after 5 wrong passwords, so a refused login isn't tried again until the server restarts.
const refusedLogins = new Map<SmsAccount, string>()

/** A figure in Dialog's answer as text: it sends some as numbers and some as strings. */
export const toText = (value: unknown) => text.parse(value)

/** The account's token, signing in only when there is none or it is about to expire. */
export async function getToken(account: SmsAccount): Promise<string> {
  const saved = tokens.get(account)
  if (saved && Date.now() < saved.renewAt) return saved.token

  const { usernameKey, passwordKey } = credentials[account]
  const username = env[usernameKey]
  const password = env[passwordKey]
  if (!username || !password) throw new SmsNotSetUpError(usernameKey, passwordKey)

  const refusal = refusedLogins.get(account)
  if (refusal) throw new SmsLoginError(refusal)

  const answer = await post(LOGIN_URL, { username, password })
    .then((body) => loginAnswer.parse(body))
    .catch(() => {
      throw new SmsLoginError("no usable answer. Try again later.")
    })
  if (answer.status === "success" && answer.token) {
    tokens.set(account, { token: answer.token, renewAt: Date.now() + answer.expiration * 1000 - RENEW_EARLY_MS })
    return answer.token
  }

  const reason = answer.comment ?? `error ${answer.errCode}`
  if (answer.errCode && REFUSED_LOGIN_CODES.includes(answer.errCode)) {
    const lasting = `${reason}. Correct ${usernameKey} and ${passwordKey} in the server's .env and restart it; until then it won't try again, so the account isn't locked.`
    refusedLogins.set(account, lasting)
    throw new SmsLoginError(lasting)
  }
  throw new SmsLoginError(reason)
}

/** Dialog's answer to a new message. Throws when there is no readable answer: the message may still have been taken. */
export const postMessage = (account: SmsAccount, token: string, message: object) => postSms(SMS_URL, account, token, message)

/** Dialog's answer about the campaign made with this transaction id. */
export const postCheck = (account: SmsAccount, token: string, transactionId: number) =>
  postSms(`${SMS_URL}/check-transaction`, account, token, { transaction_id: transactionId })

async function postSms(url: string, account: SmsAccount, token: string, body: object): Promise<SmsAnswer> {
  const answer = smsAnswer.parse(await post(url, body, token))
  // The next request, made by a person, signs in again.
  if (answer.errCode && INVALID_TOKEN_CODES.includes(answer.errCode)) tokens.delete(account)
  return answer
}

async function post(url: string, body: object, token?: string): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    // Following a redirect could post the message a second time.
    redirect: "error",
  })
  // Dialog explains a refusal in the body, whatever the HTTP status.
  return res.json()
}
