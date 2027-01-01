import { AppError } from "#http/errors.js"

export class SmsNotSetUpError extends AppError {
  constructor(usernameKey: string, passwordKey: string) {
    super(503, "SMS_NOT_SET_UP", `This SMS account isn't set up on the server (${usernameKey} and ${passwordKey}). Nothing was sent.`)
  }
}

export class SmsLoginError extends AppError {
  constructor(reason: string) {
    super(502, "SMS_LOGIN_FAILED", `Could not sign in to Dialog eSMS: ${reason}`)
  }
}

/** Dialog answered that it did not take the message, so it may be sent again. */
export class SmsNotSentError extends AppError {
  constructor(reason: string) {
    super(502, "SMS_NOT_SENT", `Not sent. ${reason}`)
  }
}

/** Dialog may or may not have taken the message: it must not be sent again before its status is checked. */
export class SmsResultUnknownError extends AppError {
  constructor(transactionId: number) {
    super(504, "SMS_RESULT_UNKNOWN", `Dialog did not confirm message ${transactionId}. It may have been sent.`)
  }
}

export class SmsCheckError extends AppError {
  constructor(reason: string) {
    super(502, "SMS_CHECK_FAILED", `Could not check the message. ${reason}`)
  }
}
