import type { Response } from 'express'

// Minimal logger shape so a consuming app can pass its own logger
export interface OrdnanceSurveyLogger {
  info: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
}

// Applied to every upstream request unless the consumer sets timeoutMs
export const DEFAULT_TIMEOUT_MS = 10_000

// True if the request was cancelled because it took too long.
function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.name === 'TimeoutError'
}

// Log the failure and respond with JSON (504 for timeouts, 502 otherwise).
export function sendOrdnanceSurveyError(
  res: Response,
  logger: OrdnanceSurveyLogger,
  context: string,
  err: unknown,
): void {
  const timedOut = isTimeoutError(err)
  const message = err instanceof Error ? err.message : 'Unknown error'
  logger.error(`[os-auth] ${context}: ${timedOut ? 'request timed out' : message}`)

  if (res.headersSent) {
    res.end()
    return
  }

  if (timedOut) {
    res.status(504).json({ error: 'Map data request timed out' })
  } else {
    res.status(502).json({ error: 'Map data is currently unavailable' })
  }
}
