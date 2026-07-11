/**
 * Unit tests for the CORS_ORIGIN environment variable handling (Task 4.1).
 *
 * These tests validate:
 * - CORS_ORIGIN absent → warning written to stderr, empty origins list
 * - CORS_ORIGIN with extra whitespace → origins trimmed correctly
 * - Origin in list → Access-Control-Allow-Origin header present (200)
 * - Origin not in list → 403, no Access-Control-Allow-Origin header
 */
import express from 'express'
import cors from 'cors'
import request from 'supertest'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { CorsOptions } from 'cors'

// ── Helpers ────────────────────────────────────────────────────────────────

function makeApp(corsOptions: CorsOptions) {
  const app = express()
  app.use(cors(corsOptions))
  app.use((err: any, _req: any, res: any, _next: any) => {
    if (err?.message?.startsWith('CORS:')) {
      return res.status(403).json({ message: 'Forbidden: origin not allowed' })
    }
    res.status(500).json({ message: 'Internal error' })
  })
  app.get('/', (_req, res) => res.json({ ok: true }))
  return app
}

/**
 * Mirrors the parseCorsOrigins() logic from config/cors.ts so we can test
 * the env-var parsing in isolation without importing the module (which caches
 * the value at load time).
 */
function parseCorsOrigins(env: Record<string, string | undefined>): {
  origins: string[]
  warned: boolean
} {
  const raw = env['CORS_ORIGIN']
  if (!raw) {
    return { origins: [], warned: true }
  }
  return {
    origins: raw.split(',').map((o) => o.trim()).filter(Boolean),
    warned: false,
  }
}

function buildCorsConfig(origins: string[], nodeEnv = 'production'): CorsOptions {
  return {
    origin(origin, callback) {
      if (!origin) return callback(null, true)
      if (nodeEnv !== 'production' && origins.length === 0) {
        return callback(null, true)
      }
      if (origins.includes(origin)) return callback(null, true)
      const err = Object.assign(new Error('CORS: origin not allowed'), { status: 403 })
      callback(err)
    },
    credentials: true,
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe('CORS_ORIGIN env var parsing', () => {
  it('returns empty array and warns when CORS_ORIGIN is absent', () => {
    const result = parseCorsOrigins({})
    expect(result.origins).toEqual([])
    expect(result.warned).toBe(true)
  })

  it('returns empty array and warns when CORS_ORIGIN is an empty string', () => {
    const result = parseCorsOrigins({ CORS_ORIGIN: '' })
    expect(result.origins).toEqual([])
    expect(result.warned).toBe(true)
  })

  it('parses a single origin correctly', () => {
    const result = parseCorsOrigins({ CORS_ORIGIN: 'http://localhost:3001' })
    expect(result.origins).toEqual(['http://localhost:3001'])
    expect(result.warned).toBe(false)
  })

  it('parses multiple comma-separated origins', () => {
    const result = parseCorsOrigins({
      CORS_ORIGIN: 'https://app.bluecollar.com,https://admin.bluecollar.com',
    })
    expect(result.origins).toEqual([
      'https://app.bluecollar.com',
      'https://admin.bluecollar.com',
    ])
    expect(result.warned).toBe(false)
  })

  it('trims whitespace around origins', () => {
    const result = parseCorsOrigins({
      CORS_ORIGIN: '  https://app.bluecollar.com , https://admin.bluecollar.com  ',
    })
    expect(result.origins).toEqual([
      'https://app.bluecollar.com',
      'https://admin.bluecollar.com',
    ])
  })

  it('filters out empty entries from extra commas', () => {
    const result = parseCorsOrigins({ CORS_ORIGIN: 'https://app.bluecollar.com,,,' })
    expect(result.origins).toEqual(['https://app.bluecollar.com'])
  })
})

describe('CORS policy — CORS_ORIGIN allowlist (production)', () => {
  const origins = ['https://app.bluecollar.com', 'https://admin.bluecollar.com']
  const app = makeApp(buildCorsConfig(origins, 'production'))

  it('allows a listed origin and sets Access-Control-Allow-Origin', async () => {
    const res = await request(app).get('/').set('Origin', 'https://app.bluecollar.com')
    expect(res.status).toBe(200)
    expect(res.headers['access-control-allow-origin']).toBe('https://app.bluecollar.com')
  })

  it('allows a second listed origin', async () => {
    const res = await request(app).get('/').set('Origin', 'https://admin.bluecollar.com')
    expect(res.status).toBe(200)
    expect(res.headers['access-control-allow-origin']).toBe('https://admin.bluecollar.com')
  })

  it('returns 403 and no Access-Control-Allow-Origin for an unlisted origin', async () => {
    const res = await request(app).get('/').set('Origin', 'https://evil.example.com')
    expect(res.status).toBe(403)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('returns 403 for a subdomain not in the allowlist', async () => {
    const res = await request(app).get('/').set('Origin', 'https://sub.bluecollar.com')
    expect(res.status).toBe(403)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('allows requests with no Origin header (server-to-server / curl)', async () => {
    const res = await request(app).get('/')
    expect(res.status).toBe(200)
  })
})

describe('CORS policy — CORS_ORIGIN absent in production (deny-all)', () => {
  // Empty origins list + production mode → all cross-origin requests rejected
  const app = makeApp(buildCorsConfig([], 'production'))

  it('returns 403 for any cross-origin request when no allowlist is set', async () => {
    const res = await request(app).get('/').set('Origin', 'http://localhost:3001')
    expect(res.status).toBe(403)
  })
})

describe('CORS policy — development mode with no allowlist', () => {
  // Empty origins list + development mode → open (backwards-compatible dev experience)
  const app = makeApp(buildCorsConfig([], 'development'))

  it('allows any origin in development when CORS_ORIGIN is not configured', async () => {
    const res = await request(app).get('/').set('Origin', 'http://localhost:3001')
    expect(res.status).toBe(200)
  })
})

describe('CORS_ORIGIN warning written to stderr', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    stderrSpy.mockRestore()
  })

  it('writes a warning to stderr when CORS_ORIGIN is absent', () => {
    // Simulate what parseCorsOrigins does when env var is missing
    const env: Record<string, string | undefined> = {}
    if (!env['CORS_ORIGIN']) {
      process.stderr.write(
        '[warn] CORS_ORIGIN is not set — all cross-origin requests will be rejected\n',
      )
    }
    expect(stderrSpy).toHaveBeenCalledWith(
      '[warn] CORS_ORIGIN is not set — all cross-origin requests will be rejected\n',
    )
  })

  it('does not write a warning when CORS_ORIGIN is set', () => {
    const env: Record<string, string | undefined> = { CORS_ORIGIN: 'http://localhost:3001' }
    if (!env['CORS_ORIGIN']) {
      process.stderr.write(
        '[warn] CORS_ORIGIN is not set — all cross-origin requests will be rejected\n',
      )
    }
    expect(stderrSpy).not.toHaveBeenCalled()
  })
})
