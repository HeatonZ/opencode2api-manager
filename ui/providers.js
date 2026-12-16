/*
 * Tolerant reader for Magpie's `providers:list` bridge payload.
 *
 * Magpie has returned this list as an array, as `{ providers: [...] }`, and as
 * an id-keyed map across versions. This module only normalises those shapes; it
 * never guesses a missing field. Anything unknown stays `null` so the UI can
 * say "状态未知" instead of inventing a connection state.
 */
(() => {
  const CONTAINER_KEYS = ["providers", "items", "data", "result"]

  const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)

  const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null)

  const bool = (value) => (typeof value === "boolean" ? value : null)

  function sanitizeText(value) {
    if (typeof value !== "string") return null
    return value
      .replace(/[\r\n\t]+/g, " ")
      .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
      .replace(/\bsk-[A-Za-z0-9_-]+/gi, "[REDACTED]")
      .replace(/((?:api[_-]?key|access[_-]?key|token|secret|password|authorization|key)\s*[:=]\s*)[^&\s,;}"']+/gi, "$1[REDACTED]")
      .trim().slice(0, 160) || null
  }

  function countModels(provider) {
    for (const key of ["models", "modelList", "model_list"]) {
      const value = provider[key]
      if (Array.isArray(value)) return value.length
      if (isObject(value) && !Object.hasOwn(value, "error") && Object.values(value).every(isObject)) return Object.keys(value).length
    }
    return null
  }

  function toProvider(key, value) {
    if (!isObject(value)) return null
    const id = text(value.id) || text(value.providerId) || text(key)
    if (!id) return null
    return {
      id,
      name: sanitizeText(value.name) || sanitizeText(value.label),
      // Only inline images survive: the page CSP allows img-src 'self' data:,
      // so a remote logo URL would silently fail. Keep the monogram instead.
      logo: typeof value.logo === "string" && /^data:image\//i.test(value.logo) ? value.logo : null,
      signedIn: bool(value.signedIn) ?? bool(value.signed_in),
      on: bool(value.on) ?? bool(value.enabled),
      modelCount: countModels(value),
    }
  }

  function pushUnique(rows, provider) {
    const existing = rows.find((row) => row.id === provider.id)
    if (!existing) {
      rows.push(provider)
      return
    }
    for (const key of ["name", "logo", "signedIn", "on", "modelCount"]) {
      if (existing[key] === null && provider[key] !== null) existing[key] = provider[key]
    }
  }

  function collect(raw, rows) {
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const provider = toProvider(null, item)
        if (provider) pushUnique(rows, provider)
      }
      return
    }
    if (!isObject(raw)) return

    // A provider object identifies itself; a wrapper object does not.
    if (text(raw.id) || text(raw.providerId)) {
      const provider = toProvider(null, raw)
      if (provider) pushUnique(rows, provider)
      return
    }

    let foundContainer = false
    for (const key of CONTAINER_KEYS) {
      const value = raw[key]
      if (Array.isArray(value) || isObject(value)) {
        foundContainer = true
        collect(value, rows)
      }
    }
    if (foundContainer) return

    // Id-keyed maps must contain provider fields, not wrapper/error metadata.
    const fields = ["id", "providerId", "name", "label", "logo", "signedIn", "signed_in", "on", "enabled", "models", "modelList", "model_list", "modelCount", "modelsCount", "model_count", "models_count"]
    for (const [key, value] of Object.entries(raw)) {
      if (!isObject(value) || !fields.some((field) => Object.hasOwn(value, field))) continue
      const provider = toProvider(key, value)
      if (provider) pushUnique(rows, provider)
    }
  }

  function normalizeProviderList(raw) {
    const rows = []
    collect(raw, rows)
    return rows
  }

  window.magpieProviderList = { normalizeProviderList, sanitizeText }
})()