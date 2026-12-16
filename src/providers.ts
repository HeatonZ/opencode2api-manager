import { REGISTRY } from "./registry"

const CHAT = "@ai-sdk/openai-compatible"
const NUMBER = /^\d+(?:\.\d+)?$/
const HTTP_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/
const OBS_DATE = /^(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/
const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 }
const REGISTERED_IDS = new Set(REGISTRY.map((r) => r.providerId))

export interface Site {
  id: string
  name: string
  endpoint: string
}

export interface ProviderAuth {
  type?: string
  key?: string
}

export interface ProviderModel {
  id: string
  name: string
  api: { id: string; url: string; npm: string }
  [key: string]: unknown
}

export interface SiteHooks {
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

function validObsoleteDate(value: string, timestamp: number): boolean {
  if (!Number.isFinite(timestamp)) return false
  const date = new Date(timestamp)
  const rfc850 = /^\w+, (\d{2})-([A-Za-z]{3})-(\d{2}) \d{2}:\d{2}:\d{2} GMT$/.exec(value)
  const asctime = rfc850 ? null : /^\w{3} ([A-Za-z]{3}) ([ \d]\d) \d{2}:\d{2}:\d{2} (\d{4})$/.exec(value)
  const month = MONTHS[(rfc850 ?? asctime)?.[rfc850 ? 2 : 1] ?? ""]
  if (month === undefined) return false
  const day = Number(rfc850 ? rfc850[1] : asctime![2].trim())
  const year = rfc850 ? 2000 + Number(rfc850[3]) : Number(asctime![3])
  return date.getUTCDate() === day && date.getUTCMonth() === month && date.getUTCFullYear() === year
}

export function validateSites(sites: unknown): Site[] {
  if (!Array.isArray(sites) || sites.length > 16) throw new Error("sites must be an array of at most 16 entries")
  const ids = new Set<string>()
  return sites.map((raw, i) => {
    const fail = (message: string): never => {
      throw new Error(`sites[${i}]: ${message}`)
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("expected an object")
    const site = raw as Record<string, unknown>
    if (Object.keys(site).some((key) => !["id", "endpoint", "name"].includes(key))) {
      fail("unsupported field; do not store auth here")
    }
    if (typeof site.id !== "string" || !REGISTERED_IDS.has(site.id)) fail("unknown provider ID")
    const id = site.id as string
    if (ids.has(id)) fail("duplicate provider ID")
    ids.add(id)
    if (typeof site.endpoint !== "string") fail("invalid endpoint URL")
    let endpoint: URL
    try {
      endpoint = new URL(site.endpoint as string)
    } catch {
      return fail("invalid endpoint URL")
    }
    if (!["https:", "http:"].includes(endpoint.protocol)) fail("endpoint must be HTTP(S)")
    if (endpoint.username || endpoint.password) fail("URL credentials are forbidden")
    if (endpoint.search || endpoint.hash) fail("URL query and fragment are forbidden")
    if (site.name !== undefined && (typeof site.name !== "string" || !site.name.trim())) fail("invalid name")
    endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") || "/"
    if (endpoint.pathname === "/") endpoint.pathname = "/v1"
    return {
      id,
      name: (site.name as string | undefined) ?? id,
      endpoint: endpoint.href.replace(/\/$/, ""),
    }
  })
}

export function readSites(options?: { sites?: unknown }): Site[] {
  if (options && Object.hasOwn(options, "sites")) return validateSites(options.sites)
  return validateSites(
    REGISTRY.map((r) => ({ id: r.providerId, endpoint: r.endpoint })),
  )
}

function asRateLimit(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set("retry-after", "3600")
  headers.set("retry-after-ms", "3600000")
  return new Response(response.body, { status: 429, statusText: "Too Many Requests", headers })
}

export function isFreeModel(model: { id?: unknown; cost?: unknown } | null | undefined): boolean {
  const id = typeof model?.id === "string" ? model.id.trim() : ""
  if (/(^|[^a-z])big[-\s]?pickle([^a-z]|$)/i.test(id)) return true
  const cost = model?.cost
  if (cost == null) return true
  if (typeof cost !== "object" || Array.isArray(cost)) return false
  return Object.values(cost as Record<string, unknown>).every((price) => {
    if (price === null || price === "") return true
    if (typeof price === "number") return Number.isFinite(price) && price === 0
    if (typeof price === "string") {
      const value = price.trim()
      return value !== "" && NUMBER.test(value) && Number(value) === 0
    }
    return false
  })
}

export function capRetryHeaders(response: Response, now = Date.now()): Response {
  if (response.status === 502 || response.status === 504) return asRateLimit(response)
  if (response.status !== 429) return response
  const headers = new Headers(response.headers)
  let changed = false
  for (const [header, cap] of [["retry-after", 3600], ["retry-after-ms", 3600000]] as const) {
    const raw = headers.get(header)
    if (raw === null) continue
    const value = raw.trim()
    if (NUMBER.test(value)) {
      const n = Number(value)
      if (Number.isFinite(n) && n > cap) {
        headers.set(header, String(cap))
        changed = true
      }
    } else if (header === "retry-after" && (HTTP_DATE.test(value) || OBS_DATE.test(value))) {
      const timestamp = Date.parse(value.endsWith("GMT") ? value : `${value} GMT`)
      const calendarValid = HTTP_DATE.test(value)
        ? new Date(timestamp).toUTCString() === value
        : OBS_DATE.test(value) && validObsoleteDate(value, timestamp)
      if (Number.isFinite(timestamp) && calendarValid && timestamp - now > cap * 1000) {
        headers.set(header, new Date(now + cap * 1000).toUTCString())
        changed = true
      }
    }
  }
  return changed
    ? new Response(response.body, { status: response.status, statusText: response.statusText, headers })
    : response
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export function makeFetch(
  site: Site,
  getAuth: () => Promise<ProviderAuth | undefined>,
  upstream: FetchLike = (input, init) => globalThis.fetch(input, init),
): FetchLike {
  const origin = new URL(site.endpoint).origin
  return async (input, init = {}) => {
    const source = input instanceof Request ? input : undefined
    const url = new URL(source ? source.url : String(input))
    if (url.username || url.password) throw new Error("Request URL credentials are forbidden")
    if (url.origin !== origin) throw new Error("Request origin must match the configured site")
    const auth = await getAuth()
    if (auth?.type !== "api" || typeof auth.key !== "string" || !auth.key) {
      throw new Error("Sign in with an API key first")
    }
    const headers = new Headers(source?.headers)
    for (const [key, value] of new Headers(init.headers)) headers.set(key, value)
    const connection = headers.get("connection")?.split(",").map((v) => v.trim()) ?? []
    for (const key of [
      ...connection,
      "authorization",
      "proxy-authorization",
      "cookie",
      "cookie2",
      "x-api-key",
      "api-key",
      "x-goog-api-key",
      "host",
      "connection",
      "keep-alive",
      "transfer-encoding",
      "te",
      "trailer",
      "upgrade",
      "content-length",
    ]) {
      if (key) headers.delete(key)
    }
    headers.set("authorization", `Bearer ${auth.key}`)
    const request = new Request(source ?? url, {
      ...init,
      headers,
      redirect: "error",
      credentials: "omit",
      duplex: "half",
    } as RequestInit)
    return capRetryHeaders(await upstream(request))
  }
}

export function siteHooks(site: Site): SiteHooks {
  return {
    async config(cfg) {
      const provider = (cfg.provider ??= {}) as Record<string, unknown>
      provider[site.id] = { name: site.name, npm: CHAT, api: site.endpoint, models: {} }
    },
    auth: {
      provider: site.id,
      methods: [{ type: "api", label: "API key" }],
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        return { baseURL: site.endpoint, fetch: makeFetch(site, getAuth) }
      },
    },
    provider: {
      id: site.id,
      async models(provider, { auth, signal } = {}) {
        if (auth?.type !== "api" || !auth.key) return undefined
        const deadline = AbortSignal.timeout(10000)
        const res = await makeFetch(site, async () => auth)(`${site.endpoint}/models`, {
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          headers: { accept: "application/json" },
        })
        if (!res.ok) {
          await res.body?.cancel()
          throw new Error(`Model discovery failed: HTTP ${res.status}`)
        }
        const catalog = (await res.json()) as { data?: unknown }
        if (!Array.isArray(catalog?.data)) throw new Error("Model discovery returned no data array")
        const models: Record<string, ProviderModel> = Object.create(null)
        for (const rawModel of catalog.data) {
          const model = rawModel as { id?: unknown; name?: unknown; cost?: unknown } & Record<string, unknown>
          if (!model || typeof model.id !== "string" || !model.id.trim()) {
            throw new Error("Model discovery returned an invalid model ID")
          }
          if (!isFreeModel(model)) continue
          const existing = provider?.models
          const known = existing && Object.hasOwn(existing, model.id) ? existing[model.id] ?? {} : {}
          const metadata: Record<string, unknown> = {}
          for (const field of ["reasoning", "limit", "capabilities"]) {
            if (field === "reasoning") {
              if (Object.hasOwn(model, field)) metadata[field] = model[field]
              else if (Object.hasOwn(known, field)) metadata[field] = known[field]
            } else if (known[field] || model[field]) {
              metadata[field] = {
                ...(known[field] as Record<string, unknown> | undefined),
                ...(model[field] as Record<string, unknown> | undefined),
              }
            }
          }
          models[model.id] = {
            ...metadata,
            id: model.id,
            name: typeof model.name === "string" && model.name ? model.name : model.id,
            api: { id: model.id, url: site.endpoint, npm: CHAT },
          }
        }
        return models
      },
    },
  }
}

export function createSiteFactory(index: number) {
  return async function sitePlugin(_input: unknown = {}, options: { sites?: unknown } = {}): Promise<Partial<SiteHooks>> {
    const site = readSites(options)[index]
    return site ? siteHooks(site) : {}
  }
}

export const SITE_COUNT = REGISTRY.length
