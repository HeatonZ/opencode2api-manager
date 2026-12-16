export type HostGroup = "my" | "oracle" | "nas" | "mir"

export interface HistoricalInstance {
  id: string
  providerId: string
  label: string
  hostGroup: HostGroup
  hostLabel: string
  endpoint: string
  probeUrl: string
  healthUrl: string
  historical: true
  controlRegistered: false
  platform: "unknown" | "windows"
  ownershipVerified: boolean
}

const HOST_LABELS: Record<HostGroup, string> = {
  my: "我的主机 · 175.178.171.111",
  oracle: "Oracle · IPv6",
  nas: "NAS 内网",
  mir: "Mir · 106.52.91.165",
}

function endpointOf(id: string): { providerId: string; endpoint: string; hostGroup: HostGroup } {
  const table: Record<string, { providerId: string; endpoint: string; hostGroup: HostGroup }> = {
    "my-1": { providerId: "opencode2api-my", endpoint: "http://175.178.171.111:8080/v1", hostGroup: "my" },
    "my-2": { providerId: "opencode2api-my-2", endpoint: "http://175.178.171.111:3003/v1", hostGroup: "my" },
    "my-3": { providerId: "opencode2api-my-3", endpoint: "http://175.178.171.111:3004/v1", hostGroup: "my" },
    "my-4": { providerId: "opencode2api-my-4", endpoint: "http://175.178.171.111:3005/v1", hostGroup: "my" },
    "oracle-1": { providerId: "opencode2api-oracle", endpoint: "http://[2603:c021:8023:aaa:0:aa9d:56c1:1701]:7013/v1", hostGroup: "oracle" },
    "oracle-2": { providerId: "opencode2api-oracle-2", endpoint: "http://[2603:c021:8023:aaa:0:aa9d:56c1:1701]:7014/v1", hostGroup: "oracle" },
    "nas-1": { providerId: "opencode2api-nas", endpoint: "http://opencode2api:8080/v1", hostGroup: "nas" },
    "nas-2": { providerId: "opencode2api-nas-2", endpoint: "http://opencode2api-2:8080/v1", hostGroup: "nas" },
    "mir-1": { providerId: "opencode2api-mir", endpoint: "http://106.52.91.165:9001/v1", hostGroup: "mir" },
    "mir-2": { providerId: "opencode2api-mir-2", endpoint: "http://106.52.91.165:9002/v1", hostGroup: "mir" },
    "mir-3": { providerId: "opencode2api-mir-3", endpoint: "http://106.52.91.165:9003/v1", hostGroup: "mir" },
    "mir-4": { providerId: "opencode2api-mir-4", endpoint: "http://106.52.91.165:9004/v1", hostGroup: "mir" },
    "mir-5": { providerId: "opencode2api-mir-5", endpoint: "http://106.52.91.165:9005/v1", hostGroup: "mir" },
    "mir-6": { providerId: "opencode2api-mir-6", endpoint: "http://106.52.91.165:9006/v1", hostGroup: "mir" },
    "mir-7": { providerId: "opencode2api-mir-7", endpoint: "http://106.52.91.165:9007/v1", hostGroup: "mir" },
    "mir-8": { providerId: "opencode2api-mir-8", endpoint: "http://106.52.91.165:9008/v1", hostGroup: "mir" },
  }
  const row = table[id]
  if (!row) throw new Error(`unknown historical instance: ${id}`)
  return row
}

const ORDER: Array<{ id: string; label: string }> = [
  { id: "my-1", label: "my-1" },
  { id: "my-2", label: "my-2" },
  { id: "my-3", label: "my-3" },
  { id: "my-4", label: "my-4" },
  { id: "oracle-1", label: "oracle-1" },
  { id: "oracle-2", label: "oracle-2" },
  { id: "nas-1", label: "nas-1" },
  { id: "nas-2", label: "nas-2" },
  ...Array.from({ length: 8 }, (_, i) => ({ id: `mir-${i + 1}`, label: `mir-${i + 1}` })),
]

export const REGISTRY: HistoricalInstance[] = ORDER.map(({ id, label }) => {
  const { providerId, endpoint, hostGroup } = endpointOf(id)
  const isMir = hostGroup === "mir"
  return {
    id,
    providerId,
    label,
    hostGroup,
    hostLabel: HOST_LABELS[hostGroup],
    endpoint,
    probeUrl: `${endpoint.replace(/\/+$/, "")}/models`,
    healthUrl: `${endpoint.slice(0, -3)}/healthz`,
    historical: true,
    controlRegistered: false,
    platform: isMir ? "windows" : "unknown",
    ownershipVerified: false,
  }
})

export const INSTANCE_IDS = REGISTRY.map((r) => r.id)
export const REGISTRY_BY_ID = new Map(REGISTRY.map((r) => [r.id, r]))

export function getInstance(id: string): HistoricalInstance | undefined {
  return REGISTRY_BY_ID.get(id)
}

export function providerInfo() {
  return {
    managed: true,
    independent: false,
    count: 1,
    providerId: "opencode2api",
    note: "本插件在 Magpie 中只注册 1 个供应商 opencode2api；16 个实例的 endpoint 与各自 API key 在插件页面的「聚合供应商配置」里集中管理，推荐添加 16 个实例账号并分别登录/停用，账号只连接自己的实例，不跨实例共享 key。",
    providerIds: ["opencode2api"],
  }
}
