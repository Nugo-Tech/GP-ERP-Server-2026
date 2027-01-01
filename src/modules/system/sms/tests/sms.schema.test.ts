import { describe, expect, it } from "vitest"
import { sendSmsBody } from "../sms.schema.js"

const body = { account: "promotional", transactionId: 1, recipients: ["771234567"], message: "Hi" }
const accepts = (change: object) => sendSmsBody.safeParse({ ...body, ...change }).success

describe("sendSmsBody", () => {
  it("takes the required fields alone, and drops repeated numbers", () => {
    expect(sendSmsBody.parse({ ...body, recipients: ["771234567", "771234567"] })).toEqual(body)
  })

  it.each([
    { recipients: [] },
    { recipients: ["0771234567"] },
    { recipients: ["94771234567"] },
    { recipients: Array.from({ length: 1001 }, (_, i) => String(770000000 + i)) },
    { message: "  " },
    { transactionId: 0 },
    { sourceAddress: "TWELVE CHARS" },
    { paymentMethod: 1 },
    { pushNotificationUrl: "https://x.lk/report" },
    { account: "other" },
  ])("refuses %j", (change) => expect(accepts(change)).toBe(false))
})
