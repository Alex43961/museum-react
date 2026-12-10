const reasons: ReadonlyMap<string, string> = new Map([
  ['ECONNREFUSED', 'connection refused (ECONNREFUSED)'],
  ['ECONNRESET', 'connection reset (ECONNRESET)'],
  ['ENOTFOUND', 'database hostname not found (ENOTFOUND)'],
  ['EAI_AGAIN', 'database DNS lookup failed (EAI_AGAIN)'],
  ['ETIMEDOUT', 'connection timed out (ETIMEDOUT)'],
  ['ENETUNREACH', 'database network unreachable (ENETUNREACH)'],
  ['28P01', 'authentication failed (28P01)'],
  ['28000', 'authorization rejected (28000)'],
  ['3D000', 'database does not exist (3D000)'],
  ['23502', 'not-null constraint violated (23502)'],
  ['23503', 'foreign-key constraint violated (23503)'],
  ['23505', 'unique constraint violated (23505)'],
  ['42501', 'insufficient privileges (42501)'],
  ['42601', 'SQL syntax error (42601)'],
  ['42703', 'column does not exist (42703)'],
  ['42P01', 'relation does not exist (42P01)'],
  ['42P06', 'schema already exists (42P06)'],
  ['42P07', 'relation already exists (42P07)'],
  ['55P03', 'lock unavailable or lock wait timed out (55P03)'],
  ['57014', 'query canceled or statement timed out (57014)'],
  ['57P01', 'database server shut down (57P01)'],
  ['ENOENT', 'required file not found (ENOENT)'],
  ['EACCES', 'access denied (EACCES)'],
])

export function describeDatabaseError(error: unknown): string {
  // Driver and ORM messages can include credentials, SQL and parameters.
  for (let depth = 0; depth < 5 && error instanceof Error; depth += 1) {
    const code = 'code' in error ? error.code : undefined
    const reason = typeof code === 'string' ? reasons.get(code) : undefined
    if (reason) return reason

    switch (error.message) {
      case 'timeout expired':
      case 'timeout exceeded when trying to connect':
      case 'Connection terminated due to connection timeout':
        return 'database connection timed out'
      case 'Query read timeout':
        return 'database query timed out'
      case 'Connection terminated unexpectedly':
        return 'database connection closed unexpectedly'
    }
    error = error.cause
  }
  return 'unclassified error'
}
