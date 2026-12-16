/**
 * Magpie 里的**唯一**供应商 `opencode2api`，可登记多个账号（每个账号对应一个实例）：
 * - config 只注册一个 provider；16 个实例的 endpoint/key 不进这里；
 * - 账号 key 格式为 `<实例ID>` 或 `<实例ID>:<本地标识>`，只用于选实例，不代表上游 key；
 * - 已识别的账号只发现并请求自己的实例；旧占位 key 保留聚合兼容路径。
 */
import {
  PLACEHOLDER_BASE_URL,
  PROVIDER_ID,
  PROVIDER_NAME,
  PROVIDER_NPM,
  createAggregateProvider,
  signedIn,
  type AggregateProvider,
  type AggregateProviderContext,
} from "./aggregate-provider"
import { createAccountProvider } from "./account-provider"
import { sharedProviderConfigStore } from "./provider-config"
import { REGISTRY_BY_ID } from "./registry"
import type { ProviderAuth, ProviderModel } from "./upstream"

export const LOCAL_LOGIN_KEY_LABEL = "账号 key（实例ID:本地标识）"
export const LOCAL_LOGIN_KEY_PLACEHOLDER = "实例ID:本地标识，如 my-1:local；真实 API key 在插件页配置"
export const MAX_ACCOUNT_IDS = 16

export interface ProviderHooks {
  config: (cfg: Record<string, unknown>) => Promise<void>
  auth: {
    provider: string
    single: boolean
    maxAccounts: number
    methods: Array<{ type: string; label: string; placeholder: string }>
    loader: (getAuth: () => Promise<ProviderAuth | undefined>) => Promise<Record<string, unknown>>
  }
  provider: {
    id: string
    models: (
      provider: { models?: Record<string, Record<string, unknown>> } | undefined,
      ctx?: { auth?: ProviderAuth; signal?: AbortSignal; refresh?: boolean },
    ) => Promise<Record<string, ProviderModel> | undefined>
  }
}

/** 解析 Magpie 本地账号 key；只接受 registry 实例 ID，标签不用于鉴权。 */
export function parseAccountKey(key: unknown): string | undefined {
  if (typeof key !== "string") return undefined
  const separator = key.indexOf(":")
  const instanceId = separator < 0 ? key : key.slice(0, separator)
  if (!REGISTRY_BY_ID.has(instanceId)) return undefined
  if (separator >= 0 && key.slice(separator + 1).trim() === "") return undefined
  return instanceId
}

let sharedAggregate: AggregateProvider | null = null

/** 页面服务与供应商 hooks 共享的聚合器（同一个 Magpie 宿主进程）。 */
export function sharedAggregateProvider(): AggregateProvider {
  if (!sharedAggregate) {
    sharedAggregate = createAggregateProvider({ configs: () => sharedProviderConfigStore().entries() })
  }
  return sharedAggregate
}

export function setSharedAggregateProvider(aggregate: AggregateProvider | null): void {
  sharedAggregate = aggregate
}

export function singleProviderHooks(
  aggregate: AggregateProvider = sharedAggregateProvider(),
  accountContext: AggregateProviderContext = { configs: () => sharedProviderConfigStore().entries() },
): ProviderHooks {
  const accounts = createAccountProvider(accountContext)
  return {
    async config(cfg) {
      const provider = (cfg.provider ??= {}) as Record<string, unknown>
      provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: PROVIDER_NPM,
        api: PLACEHOLDER_BASE_URL,
        models: {},
      }
    },
    auth: {
      provider: PROVIDER_ID,
      single: false,
      maxAccounts: MAX_ACCOUNT_IDS,
      methods: [{ type: "api", label: LOCAL_LOGIN_KEY_LABEL, placeholder: LOCAL_LOGIN_KEY_PLACEHOLDER }],
      async loader(getAuth) {
        const auth = await getAuth()
        if (!signedIn(auth)) return {}
        const instanceId = parseAccountKey(auth?.key)
        if (instanceId) {
          const baseURL = accounts.baseURL(instanceId)
          if (!baseURL) throw new Error("opencode2api account endpoint unavailable")
          return { baseURL, fetch: accounts.fetch(instanceId) }
        }
        // 无法识别的旧占位 key 仍走聚合入口，不建议用于新账号。
        return { baseURL: PLACEHOLDER_BASE_URL, fetch: aggregate.fetch }
      },
    },
    provider: {
      id: PROVIDER_ID,
      async models(provider, ctx = {}) {
        if (!signedIn(ctx.auth)) return undefined
        const instanceId = parseAccountKey(ctx.auth?.key)
        if (instanceId) return accounts.models(instanceId, ctx)
        return aggregate.models(provider, ctx)
      },
    },
  }
}
