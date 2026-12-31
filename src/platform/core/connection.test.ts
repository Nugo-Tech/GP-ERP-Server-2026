import pg from "pg"
import { describe, expect, it } from "vitest"
import { connectionConfig } from "./connection.js"

const url = "postgresql://user:p%40ss@db.example.com:25060/erp?sslmode=require"

describe("connectionConfig", () => {
  it("leaves the URL as it is without a certificate", () => {
    expect(connectionConfig(url)).toMatchObject({ connectionString: url })
    expect(connectionConfig(url)).not.toHaveProperty("ssl")
  })

  it("gives pg the certificate, also when the URL has an sslmode", () => {
    const client = new pg.Client(connectionConfig(url, "the certificate"))
    expect(client).toMatchObject({ host: "db.example.com", port: 25060, database: "erp", user: "user", password: "p@ss" })
    expect(client).toHaveProperty("connectionParameters.ssl.ca", "the certificate")
    expect(client).not.toHaveProperty("connectionParameters.ssl.rejectUnauthorized")
  })

  it.each(["ssl=true", "ssl=no-verify", "ssl=0", "sslmode=no-verify", "sslmode=disable", "sslnegotiation=direct", "sslrootcert=other.crt"])(
    "keeps the certificate, and checks it, when the URL has %s",
    (setting) => {
      const client = new pg.Client(connectionConfig(`postgresql://user@db.example.com/erp?${setting}&application_name=erp`, "the certificate"))
      expect(client).toHaveProperty("connectionParameters.ssl", { ca: "the certificate" })
      expect(client).toHaveProperty("connectionParameters.application_name", "erp")
    },
  )
})
