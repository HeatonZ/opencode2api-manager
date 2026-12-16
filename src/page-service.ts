/** Plugin page service startup that survives a short-lived port conflict on update. */
import { isAddrInUse, withPortRetry, type PortRetryOptions } from "./port-retry"

export type PageServiceOptions = PortRetryOptions & {
  /** Bind attempts after the plugin has already been reported as loaded. */
  backgroundAttempts?: number
  /** Optional reporting hook for a permanently unreachable port (no secrets). */
  onBackgroundError?: (error: unknown) => void
}

/**
 * Magpie treats a thrown page factory as a failed plugin and does not call it
 * again. For a transient EADDRINUSE during plugin updates, report a successful
 * load immediately and keep trying in the background instead. Non-port errors
 * are still thrown so real misconfiguration fails loudly.
 */
export function createPageServiceStarter<T>(opts: PageServiceOptions = {}) {
  const { backgroundAttempts = 1200, onBackgroundError, ...retryOpts } = opts
  const attempts = retryOpts.attempts ?? 2
  let settled: T | null = null
  let initial: Promise<T | null> | null = null
  let background: Promise<T> | null = null

  return {
    start(start: () => T | Promise<T>): Promise<T | null> {
      if (settled !== null) return Promise.resolve(settled)
      if (background) {
        return background.then(
          () => settled,
          (err: unknown) => {
            if (isAddrInUse(err)) return null
            throw err
          },
        )
      }
      if (!initial) {
        initial = (async () => {
          try {
            const result = await withPortRetry(start, { ...retryOpts, attempts })
            settled = result
            return result
          } catch (err) {
            if (!isAddrInUse(err)) throw err
            const attempt = withPortRetry(start, { ...retryOpts, attempts: backgroundAttempts })
              .then((result: T) => {
                settled = result
                background = null
                return result
              })
              .catch((error: unknown) => {
                background = null
                initial = null
                onBackgroundError?.(error)
                throw error
              })
            background = attempt
            // The initial load no longer awaits the background retry; keep its
            // eventual failure handled even if no later caller observes it.
            void attempt.catch(() => {})
            return null
          }
        })().catch((err: unknown) => {
          initial = null
          throw err
        })
      }
      return initial
    },
  }
}
