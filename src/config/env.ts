import "dotenv/config"
import { z } from "zod"
import { unsafeSettings } from "./production.js"

// Infrastructure config, read once at boot. Business settings (currency, country, timezone) live in the DB — see modules/admin/settings.
const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // Where this server is deployed. Separate from NODE_ENV, which libraries read and which should be "production" on staging too.
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  // The reverse proxies in front of the server, comma-separated ("loopback", an IP or a CIDR range). Only their
  // X-Forwarded-For is believed, for the client's IP that logs and the login limit use. Empty: no proxy.
  TRUST_PROXY: z.string().optional(),
  // A header the host sets to the client's IP, for the login limit, where TRUST_PROXY can't be used: do-connecting-ip on
  // DigitalOcean App Platform. Set it only when the host overwrites what a client sends in it.
  CLIENT_IP_HEADER: z.string().toLowerCase().optional(),
  DATABASE_URL: z.url(),
  // The database's CA certificate (PEM), for a managed database that signs its own. Empty: DATABASE_URL alone decides.
  DATABASE_CA_CERT: z.string().optional(),
  // The most connections this server opens: these two and one for live updates. During a deploy the old and the new
  // server both run, so twice the sum must fit in what the database allows.
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  CACHE_POOL_MAX: z.coerce.number().int().positive().default(5),
  // Comma-separated origins allowed to call the API with the session cookie
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  PRISMA_LOG_QUERIES: z.stringbool().default(false),
  CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(3600),

  // Sessions: a random id in an httpOnly cookie, session data in the Session table. Expiry slides with every request.
  SESSION_COOKIE_NAME: z.string().default("sid"),
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(8 * 60 * 60),
  // "lax" works when frontend and API share a site (e.g. app.example.com + api.example.com, or localhost:5173 + localhost:3000).
  // Use "none" (requires COOKIE_SECURE=true) only if they are on different sites.
  COOKIE_SAMESITE: z.enum(["lax", "strict", "none"]).default("lax"),
  COOKIE_SECURE: z.stringbool().default(false),

  // Cloudflare R2 (S3-compatible) for product images. Keys: R2 → Manage R2 API Tokens.
  R2_ACCOUNT_ID: z.string().min(1),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  R2_BUCKET: z.string().min(1),
  // Public base URL of the bucket (r2.dev or custom domain)
  R2_PUBLIC_URL: z.url().transform((url) => url.replace(/\/$/, "")),

  // Contentful, the CMS that owns product content (docs/plans/contentful-products.md). Leave the space id empty and
  // the product sync is off. The access token is the read-only Delivery API key. The sync is one way, so the server
  // never uses the management token: it is kept for future use.
  CONTENTFUL_PRODUCTS_SPACE_ID: z.string().optional(),
  CONTENTFUL_PRODUCTS_ACCESS_TOKEN: z.string().optional(),
  CONTENTFUL_MANAGEMENT_TOKEN: z.string().optional(),
  CONTENTFUL_ENVIRONMENT: z.string().min(1).default("master"),
  // The content types the products are read from; a test space holds copies under other names (testProducts, …).
  CONTENTFUL_PRODUCT_TYPE: z.string().min(1).default("product"),
  CONTENTFUL_REPLACEMENT_PRODUCT_TYPE: z.string().min(1).default("replacementProduct"),
  // Sent by the Contentful webhook in the X-Webhook-Secret header (set it there as a custom header). Empty: the
  // webhook answers 503, so nobody can start a sync without it.
  CONTENTFUL_WEBHOOK_SECRET: z.string().min(16).optional(),

  DEFAULT_CURRENCY: z.string().length(3).toUpperCase().default("LKR"),
  DEFAULT_COUNTRY: z.string().length(3).toUpperCase().default("LKA"), // ISO 3166-1 alpha-3; the first settings row only
  DEFAULT_TIMEZONE: z.string().default("Asia/Colombo"),
  DEFAULT_VAT_RATE: z.coerce.number().min(0).max(100).default(18),

  // Outgoing email (the warranty replacement email). Leave SMTP_HOST empty and the server sends none: Send Email
  // answers 503. SMTP_SECURE=true for port 465 (TLS from the start); false upgrades with STARTTLS (587).
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z.stringbool().default(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  // The After Sales address the replacement email comes from
  AFTER_SALES_EMAIL_FROM: z.email().default("aftersales@gundapower.com"),

  // Dialog eSMS (modules/system/sms): one account for transactional messages, one for promotional. Leave an account
  // empty and sending from it answers 503.
  ESMS_TRANSACTIONAL_USERNAME: z.string().optional(),
  ESMS_TRANSACTIONAL_PASSWORD: z.string().optional(),
  ESMS_PROMOTIONAL_USERNAME: z.string().optional(),
  ESMS_PROMOTIONAL_PASSWORD: z.string().optional(),
})

const parsed = schema.safeParse(process.env)
if (!parsed.success) {
  console.error("Invalid environment configuration:\n" + z.prettifyError(parsed.error))
  process.exit(1)
}

const problems = unsafeSettings(parsed.data)
if (problems.length > 0) {
  console.error("Unsafe environment configuration:\n" + problems.map((problem) => `✖ ${problem}`).join("\n"))
  process.exit(1)
}

export const env = parsed.data
export type Env = typeof env
