import { withPortRetry } from "./src/port-retry"
import { startServer, type RunningServer } from "./src/server"

let service: Promise<RunningServer> | null = null

// Same factory signature as the local Magpie page.service example:
// factory(input, pluginOptions). No provider/auth/config hooks are declared.
export async function Opencode2apiManagerPlugin(_input: unknown = {}, options: { port?: number; demo?: boolean } = {}) {
  const port = options.port ?? 14327
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid_manager_port")
  if (!service) {
    // A plugin update can call us before the old instance releases its port.
    // Retry binding our own server; never silently reuse an unknown listener.
    service = withPortRetry(() => startServer({ port, demo: options.demo === true })).catch((err) => {
      service = null
      throw err
    })
  }
  await service
  return {}
}

export default {
  id: "opencode2api-manager",
  server: Opencode2apiManagerPlugin,
}
