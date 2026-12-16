/** Bounded retry for the short window where a previous plugin instance still owns the port. */

export type PortRetryOptions = {
  /** Total number of bind attempts, including the first one. */
  attempts?: number
  /** Delay between failed bind attempts, in milliseconds. */
  delayMs?: number
  /** Injectable wait, primarily for tests. */
  sleep?: (ms: number) => void | Promise<void>
}

const DEFAULT_ATTEMPTS = 60
const DEFAULT_DELAY_MS = 250
const ADDR_IN_USE_MESSAGE = /(?:is port\b[^?]*\bin use\?|address already in use|\bEADDRINUSE\b)/i

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : null
}

export function isAddrInUse(err: unknown): boolean {
  const seen = new Set<object>()
  let current: unknown = err
  for (;;) {
    const record = asRecord(current)
    if (!record || seen.has(record)) return false
    seen.add(record)
    if (record.code === "EADDRINUSE") return true
    if (typeof record.message === "string" && ADDR_IN_USE_MESSAGE.test(record.message)) return true
    current = record.cause
  }
}

/**
 * Calls `start` until it binds or the attempt budget is exhausted. Only address-in-use
 * failures are retried; other errors are rethrown unchanged. The final failure is also
 * the original error, so no listener address, token, or other runtime detail is copied
 * into a new message.
 */
export async function withPortRetry<T>(
  start: () => T | Promise<T>,
  opts: PortRetryOptions = {},
): Promise<T> {
  const attempts = opts.attempts ?? DEFAULT_ATTEMPTS
  const delayMs = opts.delayMs ?? DEFAULT_DELAY_MS
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  if (!Number.isInteger(attempts) || attempts < 1) throw new RangeError("invalid_port_retry_attempts")
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new RangeError("invalid_port_retry_delay")

  for (let attempt = 1; ; attempt++) {
    try {
      return await start()
    } catch (err) {
      if (!isAddrInUse(err) || attempt >= attempts) throw err
      await sleep(delayMs)
    }
  }
}

export type SharedServiceStarter<T> = (start: () => T | Promise<T>) => Promise<T>

/**
 * Builds an idempotent starter: concurrent calls share the first in-flight attempt,
 * a resolved service is reused by later calls, and a failed attempt is cleared so
 * the next call can start again with retry.
 */
export function startSharedService<T>(opts: PortRetryOptions = {}): SharedServiceStarter<T> {
  let pending: Promise<T> | null = null

  return (start) => {
    if (pending) return pending
    const attempt = withPortRetry(start, opts).catch((err: unknown) => {
      if (pending === attempt) pending = null
      throw err
    })
    pending = attempt
    return attempt
  }
}
