/**
 * Magpie 里的**唯一**供应商 `opencode2api`，可登记多个账号（每个账号对应一个实例）：
 * - config 只注册一个 provider；16 个实例的 endpoint/key 不进这里；
 * - 账号身份用 Magpie 原生账号元数据：登录 prompt 把实例 ID 存进 `auth.metadata.email`，
 *   账号显示名就是实例 ID。兼容旧的 `<实例ID>` / `<实例ID>:<本地标识>` key 前缀；
 * - 只有本地占位 key 精确等于 `local`（且无有效 metadata）才回退旧聚合路径；
 *   其余无法识别的账号一律拒绝，绝不访问全部 16 个实例；
 * - 真实 API key 只从插件页的集中配置读取，`auth.key` 从不作为上游凭据。
 */
import {
  PLACEHOLDER_BASE_URL,
  PROVIDER_ID,
  PROVIDER_NAME,
  PROVIDER_NPM,
  createAggregateProvider,
  type AggregateProvider,
  type AggregateProviderContext,
} from "./aggregate-provider"
import { createAccountProvider } from "./account-provider"
import { sharedProviderConfigStore } from "./provider-config"
import { REGISTRY_BY_ID } from "./registry"
import type { ProviderAuth, ProviderModel } from "./upstream"

export const LOCAL_LOGIN_KEY_LABEL = "本地占位 key（不要填真实 API key）"
export const LOCAL_LOGIN_KEY_PLACEHOLDER = "固定填 local；真实 API key 只在插件页配置"
/** 旧 v0.5.x 聚合登录使用的本地占位 key；只有它仍回退旧聚合路径。 */
export const AGGREGATE_PLACEHOLDER_KEY = "local"

/** 实例 ID 登录 prompt：Magpie 把输入存进 `auth.metadata.email`，并作为账号显示名。 */
export const ACCOUNT_PROMPT_KEY = "email"
export const ACCOUNT_PROMPT_MESSAGE = "实例 ID（如 my-1）"
export const ACCOUNT_PROMPT_PLACEHOLDER = "my-1"
export const ACCOUNT_PROMPT_INVALID = "请填 registry 里的 16 个实例 ID 之一（如 my-1、mir-1）"
export const ACCOUNT_UNRECOGNIZED_ERROR =
  "opencode2api account is not recognized; use a registry instance ID such as my-1"

export interface AccountPrompt {
  type: "text"
  key: string
  message: string
  placeholder: string
  validate: (value: string) => string | undefined
}

export interface ProviderHooks {
  config: (cfg: Record<string, unknown>) => Promise<void>
  auth: {
    provider: string
    single: boolean
    methods: Array<{ type: string; label: string; placeholder: string; prompts: AccountPrompt[] }>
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

/** 解析旧格式本地账号 key；只接受 registry 实例 ID，标签不用于鉴权。 */
export function parseAccountKey(key: unknown): string | undefined {
  if (typeof key !== "string") return undefined
  const separator = key.indexOf(":")
  const instanceId = separator < 0 ? key : key.slice(0, separator)
  if (!REGISTRY_BY_ID.has(instanceId)) return undefined
  if (separator >= 0 && key.slice(separator + 1).trim() === "") return undefined
  return instanceId
}

/** 登录 prompt 的校验：只接受 registry 里的 16 个实例 ID（大小写、拼写精确）。 */
export function validateInstancePrompt(value: unknown): string | undefined {
  return typeof value === "string" && REGISTRY_BY_ID.has(value.trim()) ? undefined : ACCOUNT_PROMPT_INVALID
}

export type AccountIdentity =
  | { mode: "instance"; instanceId: string }
  | { mode: "aggregate" }
  | { mode: "unrecognized" }

/** Magpie/OpenCode 把登录 prompt 的输入存进 `auth.metadata.email`（或直接摊平到 auth.email）。 */
export function accountMetadataEmail(auth: ProviderAuth | null | undefined): string {
  const raw = auth?.metadata?.[ACCOUNT_PROMPT_KEY] ?? auth?.email
  return typeof raw === "string" ? raw.trim() : ""
}

/**
 * 账号身份识别的**唯一**入口，loader 与 models 都用它：
 * - 有 metadata.email：只接受 registry 实例 ID，无效值一律不识别（不回退聚合）；
 * - 没有 metadata.email：`local` 回退旧聚合；`<实例ID>` / `<实例ID>:<本地标识>` 仍识别；
 * - 其余（`my-1:`、拼错实例、空 key 等）不识别；未登录返回 null。
 */
export function parseAccount(auth: ProviderAuth | null | undefined): AccountIdentity | null {
  if (!auth || auth.type !== "api") return null
  const email = accountMetadataEmail(auth)
  if (email) {
    return REGISTRY_BY_ID.has(email) ? { mode: "instance", instanceId: email } : { mode: "unrecognized" }
  }
  const key = typeof auth.key === "string" ? auth.key : ""
  if (!key.trim()) return null
  // 只有精确等于 `local` 的本地占位 key 才回退旧聚合；不做 trim 放宽。
  if (key === AGGREGATE_PLACEHOLDER_KEY) return { mode: "aggregate" }
  const instanceId = parseAccountKey(key)
  return instanceId ? { mode: "instance", instanceId } : { mode: "unrecognized" }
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
      // 多账号只靠 single: false + 多次登录；这里没有账号数量上限语义。
      single: false,
      methods: [{
        type: "api",
        label: LOCAL_LOGIN_KEY_LABEL,
        placeholder: LOCAL_LOGIN_KEY_PLACEHOLDER,
        prompts: [{
          type: "text",
          key: ACCOUNT_PROMPT_KEY,
          message: ACCOUNT_PROMPT_MESSAGE,
          placeholder: ACCOUNT_PROMPT_PLACEHOLDER,
          validate: validateInstancePrompt,
        }],
      }],
      async loader(getAuth) {
        const auth = await getAuth()
        const identity = parseAccount(auth)
        if (!identity) return {}
        if (identity.mode === "unrecognized") throw new Error(ACCOUNT_UNRECOGNIZED_ERROR)
        if (identity.mode === "aggregate") {
          // 仅旧的 `local` 占位账号保留聚合兼容路径，不建议用于新账号。
          return { baseURL: PLACEHOLDER_BASE_URL, fetch: aggregate.fetch }
        }
        const baseURL = accounts.baseURL(identity.instanceId)
        if (!baseURL) throw new Error("opencode2api account endpoint unavailable")
        return { baseURL, fetch: accounts.fetch(identity.instanceId) }
      },
    },
    provider: {
      id: PROVIDER_ID,
      async models(provider, ctx = {}) {
        const identity = parseAccount(ctx.auth)
        if (!identity) return undefined
        if (identity.mode === "unrecognized") throw new Error(ACCOUNT_UNRECOGNIZED_ERROR)
        if (identity.mode === "aggregate") return aggregate.models(provider, ctx)
        return accounts.models(identity.instanceId, ctx)
      },
    },
  }
}
