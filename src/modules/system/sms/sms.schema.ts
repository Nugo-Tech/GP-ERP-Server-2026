import { z } from "zod"

export const smsAccount = z.enum(["transactional", "promotional"])

// Chosen by the client, once per message. Dialog refuses one it has seen, so a repeated request can't send twice.
const transactionId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

export const sendSmsBody = z.object({
  account: smsAccount,
  transactionId,
  recipients: z
    .array(z.string().regex(/^7\d{8}$/, "Use 9 digits starting with 7, e.g. 771234567"))
    .min(1)
    .max(1000)
    .transform((numbers) => [...new Set(numbers)]),
  message: z.string().trim().min(1).max(1600),
  sourceAddress: z.string().trim().min(1).max(11).optional().describe("The mask shown as the sender. Left out: the account's default mask"),
  paymentMethod: z.union([z.literal(0), z.literal(4)]).optional().describe("0 = wallet (Dialog's default), 4 = package"),
  pushNotificationUrl: z
    .url({ protocol: /^https?$/ })
    .regex(/[?&]$/, "Must end with ? or &")
    .optional()
    .describe("Dialog calls it with each delivery report, adding campaignId=…&msisdn=…&status=…"),
})

export const checkSmsBody = z.object({ account: smsAccount, transactionId })

export const sentSms = z.object({
  transactionId: z.number(),
  comment: z.string().nullable(),
  // Dialog's own figures, sent on as text exactly as received.
  campaignId: z.string().nullable(),
  campaignCost: z.string().nullable(),
  walletBalance: z.string().nullable(),
  duplicatesRemoved: z.string().nullable(),
  invalidNumbers: z.string().nullable(),
  maskBlockedNumbers: z.string().nullable(),
})

export const checkedSms = z.object({
  campaignStatus: z.string().nullable().describe("pending, running or completed; null when Dialog has no campaign for this transaction id"),
})

export type SmsAccount = z.infer<typeof smsAccount>
export type SendSmsBody = z.infer<typeof sendSmsBody>
export type SentSms = z.infer<typeof sentSms>
