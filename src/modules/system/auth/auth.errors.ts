import { AppError } from "#http/errors.js"

export class TooManyLoginAttemptsError extends AppError {
  constructor(secondsToWait: number) {
    const minutes = Math.ceil(secondsToWait / 60)
    super(429, "TOO_MANY_LOGIN_ATTEMPTS", `Too many failed sign-in attempts. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`)
  }
}
