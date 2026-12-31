import type { Env } from "./env.js"

type DeploymentSettings = Pick<Env, "NODE_ENV" | "APP_ENV" | "COOKIE_SECURE" | "CORS_ORIGIN">

/** The settings that would make a deployed server unsafe: their defaults are for development. Empty when there are none. */
export function unsafeSettings({ NODE_ENV, APP_ENV, COOKIE_SECURE, CORS_ORIGIN }: DeploymentSettings): string[] {
  if (APP_ENV === "development") {
    return NODE_ENV === "production" ? ["APP_ENV must be staging or production when NODE_ENV is production"] : []
  }

  const problems: string[] = []
  if (NODE_ENV !== "production") problems.push(`NODE_ENV must be production when APP_ENV is ${APP_ENV}`)
  if (!COOKIE_SECURE) problems.push(`COOKIE_SECURE must be true when APP_ENV is ${APP_ENV}`)
  if (!CORS_ORIGIN.split(",").every((origin) => isHttpsOrigin(origin.trim()))) {
    problems.push(`CORS_ORIGIN must list only addresses like https://erp.example.com, without a path or a / at the end, when APP_ENV is ${APP_ENV}`)
  }
  return problems
}

/** Written exactly as a browser sends it in the Origin header: anything else would never match a request. */
function isHttpsOrigin(address: string): boolean {
  return address.startsWith("https://") && URL.parse(address)?.origin === address
}
