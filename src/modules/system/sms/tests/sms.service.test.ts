import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SendSmsBody } from "../sms.schema.js"

// Dialog is never called: fetch is replaced in every test.
vi.mock("#config/env.js", async (importOriginal) => {
  const { env } = await importOriginal<typeof import("#config/env.js")>()
  return {
    env: {
      ...env,
      ESMS_TRANSACTIONAL_USERNAME: "t-user",
      ESMS_TRANSACTIONAL_PASSWORD: "t-pass",
      ESMS_PROMOTIONAL_USERNAME: "p-user",
      ESMS_PROMOTIONAL_PASSWORD: "",
    },
  }
})

const actor = { id: "USER00001", sessionId: "s", branchId: 1 }
const body: SendSmsBody = { account: "transactional", transactionId: 1001, recipients: ["771234567", "712345678"], message: "Line one\n\nLine two" }
const loggedIn = { status: "success", token: "TOKEN", expiration: 43200, errCode: "" }
const accepted = { status: "success", comment: "Campaign Created", data: { campaignId: 123, campaignCost: 0.676, walletBalance: "997.96" }, errCode: "" }
const refused = (errCode: string | number) => ({ status: "failed", comment: "reason", data: "", errCode })

const fetchMock = vi.fn<typeof fetch>()
let sms: typeof import("../sms.service.js")

const answerWith = (...answers: unknown[]) => {
  for (const answer of answers) {
    if (answer instanceof Error) fetchMock.mockRejectedValueOnce(answer)
    else fetchMock.mockResolvedValueOnce(Response.json(answer))
  }
}
const calledUrls = () => fetchMock.mock.calls.map(([url]) => url)
const sentJson = (call: number) => JSON.parse(String(fetchMock.mock.calls[call]?.[1]?.body)) as unknown

beforeEach(async () => {
  // A fresh module has no saved token or refused login.
  vi.resetModules()
  fetchMock.mockReset()
  vi.stubGlobal("fetch", fetchMock)
  sms = await import("../sms.service.js")
})

describe("sendSms", () => {
  it("signs in, then sends exactly the fields given", async () => {
    answerWith(loggedIn, accepted)
    expect(await sms.sendSms(body, actor)).toMatchObject({ campaignId: "123", campaignCost: "0.676", walletBalance: "997.96", invalidNumbers: null })
    expect(calledUrls()).toEqual(["https://esms.dialog.lk/api/v2/user/login", "https://e-sms.dialog.lk/api/v2/sms"])
    expect(sentJson(0)).toEqual({ username: "t-user", password: "t-pass" })
    expect(sentJson(1)).toEqual({ msisdn: [{ mobile: "771234567" }, { mobile: "712345678" }], message: "Line one\n\nLine two", transaction_id: 1001 })
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: "Bearer TOKEN" })
  })

  it("sends the optional fields when given, and keeps the token for the next message", async () => {
    answerWith(loggedIn, accepted, accepted)
    await sms.sendSms(body, actor)
    await sms.sendSms({ ...body, transactionId: 1002, sourceAddress: "GUNDA", paymentMethod: 0, pushNotificationUrl: "https://x.lk/r?" }, actor)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(sentJson(2)).toMatchObject({ transaction_id: 1002, sourceAddress: "GUNDA", payment_method: 0, push_notification_url: "https://x.lk/r?" })
  })

  it.each([[new Error("timeout")], [refused(104)], [refused("999")], [refused("")], ["not an answer"]])("never resends when the result is unknown: %j", async (answer) => {
    answerWith(loggedIn, answer)
    await expect(sms.sendSms(body, actor)).rejects.toMatchObject({ code: "SMS_RESULT_UNKNOWN" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("says it wasn't sent when Dialog refuses it, without trying again", async () => {
    answerWith(loggedIn, refused("118"))
    await expect(sms.sendSms(body, actor)).rejects.toMatchObject({ code: "SMS_NOT_SENT" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("signs in anew for the next message after Dialog ends the sign-in", async () => {
    answerWith(loggedIn, refused(100))
    await expect(sms.sendSms(body, actor)).rejects.toMatchObject({ code: "SMS_NOT_SENT" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    answerWith(loggedIn, accepted)
    await sms.sendSms({ ...body, transactionId: 1002 }, actor)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it.each(["115", 116])("tries a refused login (%s) only once", async (errCode) => {
    answerWith(refused(errCode))
    await expect(sms.sendSms(body, actor)).rejects.toMatchObject({ code: "SMS_LOGIN_FAILED" })
    await expect(sms.sendSms(body, actor)).rejects.toMatchObject({ code: "SMS_LOGIN_FAILED" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("calls nothing for an account that isn't set up", async () => {
    await expect(sms.sendSms({ ...body, account: "promotional" }, actor)).rejects.toMatchObject({ code: "SMS_NOT_SET_UP" })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe("checkSms", () => {
  it("gives the campaign's status, or null when Dialog has none", async () => {
    answerWith(loggedIn, { status: "success", data: { "campaign status": "running" }, errCode: "" }, refused("103"), refused("999"))
    expect(await sms.checkSms("transactional", 1001)).toEqual({ campaignStatus: "running" })
    expect(await sms.checkSms("transactional", 1001)).toEqual({ campaignStatus: null })
    await expect(sms.checkSms("transactional", 1001)).rejects.toMatchObject({ code: "SMS_CHECK_FAILED" })
    expect(sentJson(1)).toEqual({ transaction_id: 1001 })
  })
})
