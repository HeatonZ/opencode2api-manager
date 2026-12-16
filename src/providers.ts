/**
 * Magpie 里的**唯一**供应商 `opencode2api`：
 * - config 在 cfg.provider 里注册 1 个 provider（16 个实例的 endpoint/key 不在这里）；
 * - auth 用 api method，登录 key 只是本地占位，不会被发往任何上游；
 * - provider.models 委托给聚合器，按 16 个实例各自的 key 并发发现并合并模型。
 */
import {
  PLACEHOLDER_BASE_URL,
  PROVIDER_ID,
  PROVIDER_NAME,
  PROVIDER_NPM,
  createAggregateProvider,
  signedIn,
  type AggregateProvider,
} from "./aggregate-provider"
import { sharedProviderConfigStore } from "./provider-config"
import type { ProviderAuth, ProviderModel } from "./upstream"

export const LOCAL_LOGIN_KEY_LABEL = "本地访问 key"

export interface ProviderHooks {
  config: (cfg: Record<string, unknown>) => Promise<void>
  auth: {
    provider: string
    methods: Array<{ type: string; label: string }>
    loader: (getAuth: () => Promise<ProviderAuth | undefined>) => Promise<Record<string, unknown>>
  }
  provider: {
    id: string
    models: (
      provider: { models?: Record<string, Record<string, unknown>> } | undefined,
      ctx?: { auth?: ProviderAuth; signal?: AbortSignal },
    ) => Promise<Record<string, ProviderModel> | undefined>
  }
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

export function singleProviderHooks(aggregate: AggregateProvider = sharedAggregateProvider()): ProviderHooks {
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
      methods: [{ type: "api", label: LOCAL_LOGIN_KEY_LABEL }],
      async loader(getAuth) {
        const auth = await getAuth()
        if (!signedIn(auth)) return {}
        // 登录 key 只用于让 Magpie 认为已登录；fetch 只用 provider-config 里的实例 key。
        return { baseURL: PLACEHOLDER_BASE_URL, fetch: aggregate.fetch }
      },
    },
    provider: {
      id: PROVIDER_ID,
      async models(provider, ctx = {}) {
        if (!signedIn(ctx.auth)) return undefined
        return aggregate.models(provider, ctx)
      },
    },
  }
}
