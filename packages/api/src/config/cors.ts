import type { CorsOptions } from 'cors'

/**
 * Parse CORS_ORIGIN env var into an allowlist array.
 * Logs a warning and returns an empty array (deny-all) when the variable is absent.
 */
function parseCorsOrigins(): string[] {
  const raw = process.env['CORS_ORIGIN']
  if (!raw) {
    // Use process.stderr so the warning appears even before the logger is initialised
    process.stderr.write(
      '[warn] CORS_ORIGIN is not set — all cross-origin requests will be rejected\n',
    )
    return []
  }
  return raw.split(',').map((o) => o.trim()).filter(Boolean)
}

const corsOrigins = parseCorsOrigins()

export const corsConfig: CorsOptions = {
  origin(origin, callback) {
    // Allow requests with no origin (mobile apps, curl, server-to-server)
    if (!origin) return callback(null, true)

    // In development with no allowlist configured, allow all origins
    if (process.env['NODE_ENV'] !== 'production' && corsOrigins.length === 0) {
      return callback(null, true)
    }

    if (corsOrigins.includes(origin)) {
      return callback(null, true)
    }

    // Return 403 for unlisted origins
    const err = Object.assign(new Error('CORS: origin not allowed'), { status: 403 })
    callback(err)
  },
  credentials: true,
}
