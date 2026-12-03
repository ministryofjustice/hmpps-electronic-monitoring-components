import config from '../../scripts/core/config'
import type { CachedToken, OrdnanceSurveyAuthOptions } from './index'
import { DEFAULT_TIMEOUT_MS } from './errors'

let cachedToken: CachedToken | null = null

// Check if the token is expired or about to expire (within 60 seconds)
export function isTokenExpired(token: { issued_at: number; expires_in: number }): boolean {
  const expiryTime = token.issued_at + token.expires_in * 1000
  return Date.now() >= expiryTime - 60_000
}

// Fetch a new OAuth2 access token from Ordnance Survey
async function fetchNewToken(apiKey: string, apiSecret: string, timeoutMs: number): Promise<CachedToken> {
  const authHeader = `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString('base64')}`

  const res = await fetch(config.tiles.urls.authUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: authHeader,
    },
    body: new URLSearchParams({ grant_type: 'client_credentials' }),
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!res.ok) {
    throw new Error(`Token request failed (${res.status})`)
  }

  const token = await res.json()
  if (typeof token?.access_token !== 'string') {
    throw new Error('Token response did not contain an access token')
  }
  token.issued_at = Date.now()
  return token
}

// Get a valid OS access token, refreshing if expired
export async function getAccessToken(options: OrdnanceSurveyAuthOptions): Promise<string> {
  const { apiKey, apiSecret, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  if (!cachedToken || isTokenExpired(cachedToken)) {
    cachedToken = await fetchNewToken(apiKey, apiSecret, timeoutMs)
  }
  return cachedToken!.access_token
}
