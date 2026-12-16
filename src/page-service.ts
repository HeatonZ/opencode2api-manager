/** Plugin page service startup that survives a short-lived port conflict on update. */
import { isAddrInUse, startSharedService, withPortRetry, type PortRetryOptions } from "./port-retry"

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
  const shared = startSharedService<T>({ ...retryOpts, attempts })
  let backgroundActive = false

  return {
    async start(start: () => T | Promise<T>): Promise<T | null> {
      try {
        return await shared(start)
      } catch (err) {
        if (!isAddrInUse(err)) throw err
        if (!backgroundActive) {
          backgroundActive = true
          void withPortRetry(start, { ...retryOpts, attempts: backgroundAttempts })
            .catch((error: unknown) => onBackgroundError?.(error))
            .finally(() => { backgroundActive = false })
        }
        return null
      }
    },
  }
}
