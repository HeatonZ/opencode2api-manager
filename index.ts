import { startSharedService } from "./src/port-retry"
import { startServer, type RunningServer } from "./src/server"

const startSharedServer = startSharedService<RunningServer>()

// Same factory signature as the local Magpie page.service example:
// factory(input, pluginOptions). No provider/auth/config hooks are declared.
export async function Opencode2apiManagerPlugin(_input: unknown = {}, options: { port?: number; demo?: boolean } = {}) {
  const port = options.port ?? 14327
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid_manager_port")
  // A plugin update can call us before the old instance releases its port.
  // Retry binding our own server; never silently reuse an unknown listener.
  // Concurrent calls share one start attempt, and a failure clears it for the next call.
  await startSharedServer(() => startServer({ port, demo: options.demo === true }))
  return {}
}

export default {
  id: "opencode2api-manager",
  server: Opencode2apiManagerPlugin,
}
