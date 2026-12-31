import { describe, expect, it } from "vitest"
import { unsafeSettings } from "./production.js"

const production = { NODE_ENV: "production", APP_ENV: "production", COOKIE_SECURE: true, CORS_ORIGIN: "https://erp.example.com" } as const
const development = { NODE_ENV: "development", APP_ENV: "development", COOKIE_SECURE: false, CORS_ORIGIN: "http://localhost:5173" } as const

describe("unsafeSettings", () => {
  it("accepts safe production and staging settings, and development's defaults", () => {
    expect(unsafeSettings(production)).toEqual([])
    expect(unsafeSettings({ ...production, APP_ENV: "staging" })).toEqual([])
    expect(unsafeSettings({ ...production, CORS_ORIGIN: "https://erp.example.com, https://erp.example.com:8443" })).toEqual([])
    expect(unsafeSettings(development)).toEqual([])
  })

  it.each([
    ["NODE_ENV", { NODE_ENV: "development" }],
    ["APP_ENV", { APP_ENV: "development" }],
    ["COOKIE_SECURE", { COOKIE_SECURE: false }],
    ["CORS_ORIGIN", { CORS_ORIGIN: "https://erp.example.com, http://localhost:5173" }],
  ] as const)("refuses an unsafe %s in production", (name, change) => {
    const problems = unsafeSettings({ ...production, ...change })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(new RegExp(`^${name} `))
  })

  it("refuses the same on staging", () => {
    const problems = unsafeSettings({ NODE_ENV: "development", APP_ENV: "staging", COOKIE_SECURE: false, CORS_ORIGIN: "http://localhost:5173" })
    expect(problems).toHaveLength(3)
  })

  it.each(["https://", "https://erp.example.com/", "https://erp.example.com/app", "erp.example.com", ""])(
    "refuses the CORS_ORIGIN %j, which no browser sends",
    (CORS_ORIGIN) => {
      expect(unsafeSettings({ ...production, CORS_ORIGIN })).toHaveLength(1)
    },
  )
})
