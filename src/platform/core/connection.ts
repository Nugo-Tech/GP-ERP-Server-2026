import type { ClientConfig } from "pg"

/** How long a query waits for a connection before it fails, instead of hanging while the database is full or unreachable. */
const CONNECTION_TIMEOUT_MS = 30_000

/**
 * The pg settings every connection of ours starts from. With `caCert` the server's certificate is checked against it: a
 * managed database signs its own, which Node doesn't trust.
 */
export function connectionConfig(databaseUrl: string, caCert?: string) {
  const config = { connectionString: databaseUrl, connectionTimeoutMillis: CONNECTION_TIMEOUT_MS } satisfies ClientConfig
  if (!caCert) return config

  // pg lets the URL's own TLS settings (sslmode, ssl, sslrootcert, …) replace the `ssl` option, which would drop the
  // certificate or stop checking it.
  const url = new URL(databaseUrl)
  for (const name of [...url.searchParams.keys()]) {
    if (name.startsWith("ssl")) url.searchParams.delete(name)
  }
  return { ...config, connectionString: url.href, ssl: { ca: caCert } } satisfies ClientConfig
}
