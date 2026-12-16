import { startServer, type RunningServer } from "./src/server"
import { createPageServiceStarter } from "./src/page-service"
import { singleProviderHooks } from "./src/providers"

// Magpie loads the page factory only once. A transient EADDRINUSE during plugin
// updates must not fail plugin load: keep retrying in the background (up to
// about five minutes) instead of blocking the host with a long initial wait.
const startSharedServer = createPageServiceStarter<RunningServer>()

// Local page service: same factory signature as the local Magpie
// page.service example. It starts the local manager page server, which also
// serves the aggregated provider configuration API (GET/POST
// /api/provider-config).
export async function Opencode2apiManagerPage(
  _input: unknown = {},
  options: { port?: number; demo?: boolean } = {},
) {
  const port = options.port ?? 14327
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid_manager_port")
  await startSharedServer.start(() => startServer({ port, demo: options.demo === true }))
  return {}
}

// Magpie sees exactly one provider from this plugin: `opencode2api`.
// The 16 instance endpoints and their independent API keys are configured in
// the plugin page (provider-config), not as 16 Magpie provider IDs.
export async function Opencode2apiProvider(_input: unknown = {}) {
  return singleProviderHooks()
}
