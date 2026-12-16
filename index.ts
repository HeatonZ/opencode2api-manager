import { startServer, type RunningServer } from "./src/server"
import { startSharedService } from "./src/port-retry"
import { createSiteFactory } from "./src/providers"

const startSharedServer = startSharedService<RunningServer>()

// Local page service: same factory signature as the local Magpie
// page.service example. It starts the read-only manager page server.
export async function Opencode2apiManagerPage(
  _input: unknown = {},
  options: { port?: number; demo?: boolean } = {},
) {
  const port = options.port ?? 14327
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid_manager_port")
  await startSharedServer(() => startServer({ port, demo: options.demo === true }))
  return {}
}

// Magpie treats every exported function as a separate plugin. These 16
// factories provide the 16 opencode2api provider connections (same provider
// IDs and endpoints as src/registry.ts) so they can be configured and signed
// in from Magpie's provider settings.
export const Site01 = createSiteFactory(0)
export const Site02 = createSiteFactory(1)
export const Site03 = createSiteFactory(2)
export const Site04 = createSiteFactory(3)
export const Site05 = createSiteFactory(4)
export const Site06 = createSiteFactory(5)
export const Site07 = createSiteFactory(6)
export const Site08 = createSiteFactory(7)
export const Site09 = createSiteFactory(8)
export const Site10 = createSiteFactory(9)
export const Site11 = createSiteFactory(10)
export const Site12 = createSiteFactory(11)
export const Site13 = createSiteFactory(12)
export const Site14 = createSiteFactory(13)
export const Site15 = createSiteFactory(14)
export const Site16 = createSiteFactory(15)
