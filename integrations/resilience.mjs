import { localURL } from './catalog.mjs'

export function settings(primaryKey, token) {
  const {
    GEMINI_WEB_IDLE_TIMEOUT_MS: timeout = '600000',
    GEMINI_WEB_FALLBACK: enabled,
    GEMINI_WEB_FALLBACK_BASE_URL: base,
    GEMINI_WEB_FALLBACK_MODEL: model,
    GEMINI_WEB_FALLBACK_API_KEY: key,
  } = process.env
  if (!/^[1-9]\d*$/.test(timeout) || Number(timeout) > 2147483647) {
    throw new Error('Invalid GEMINI_WEB_IDLE_TIMEOUT_MS')
  }
  const idleTimeout = Number(timeout)
  if (enabled !== '1') return { idleTimeout }
  let url
  try {
    url = new URL(base)
    if (url.username || url.password || url.search || url.hash || /[?#]/.test(base)) throw new Error()
    if (url.protocol !== 'https:' || !key) localURL(base)
  } catch {
    throw new Error('Fallback requires a loopback URL or HTTPS with a dedicated API key, without URL credentials, query or fragment.')
  }
  if (!model || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model) ||
      (key && (key === primaryKey || key === token || !/^[!-~]+$/.test(key)))) {
    throw new Error('Invalid fallback model or non-dedicated API key')
  }
  return { idleTimeout, fallback: { url: url.href.replace(/\/$/, ''), key, model } }
}

export class EndpointError extends Error {
  constructor(reason, status, message, retry) {
    super(message)
    this.reason = reason
    this.status = status
    this.retry = retry
  }
}

export class Unavailable extends EndpointError {}

// All requests share the account's upload allowance. After a rejection, hand out one upload slot per interval.
// A rejected attempt restarts Google's interval, so keep pacing long enough not to probe the limit again and again.
// Web2API reuses an upload for 25 minutes. Such an image needs no slot.
// Images omitted by fallback stay deferred and take the newest-first single slot on a later turn.
export function createUploadPacer({ window = 3600000, interval = 90000, patience = 180000, reuse = 24 * 60000 } = {}) {
  const validName = name => typeof name === 'string' && name.length > 0
  const maxDeferred = 256
  let limitedUntil = 0
  let nextSlot = 0
  const uploaded = new Map()
  const deferred = new Map()
  const reusable = name => validName(name) && uploaded.get(name) > performance.now()
  const pending = name => validName(name) && !reusable(name) && deferred.get(name) > performance.now()
  return {
    limited: () => performance.now() < limitedUntil,
    reusable,
    pending,
    accepted(names, startedAt) {
      const now = performance.now()
      for (const [name, until] of uploaded) if (until <= now) uploaded.delete(name)
      for (const [name, until] of deferred) if (until <= now) deferred.delete(name)
      for (const name of names) {
        if (!validName(name)) continue
        deferred.delete(name)
        if (!uploaded.has(name)) uploaded.set(name, startedAt + reuse)
      }
    },
    rejected(names) {
      for (const name of names) if (validName(name)) uploaded.delete(name)
      const now = performance.now()
      limitedUntil = now + window
      nextSlot = Math.max(nextSlot, now + interval)
    },
    defer(names) {
      const now = performance.now()
      for (const [name, until] of deferred) if (until <= now) deferred.delete(name)
      for (const name of names) {
        if (!validName(name) || reusable(name)) continue
        deferred.delete(name)
        deferred.set(name, now + window)
      }
      while (deferred.size > maxDeferred) deferred.delete(deferred.keys().next().value)
    },
    // Returns the delay before the reserved slot, or undefined if it is too far away.
    reserve(canWait, waitMs = 0, strictBudget = false) {
      const now = performance.now()
      const delay = Math.max(0, Math.ceil(nextSlot - now))
      const remaining = Math.max(0, Math.ceil(limitedUntil - now))
      const budget = strictBudget ? waitMs : Math.max(patience, waitMs)
      const limit = canWait && patience > 0 ? Math.min(remaining, budget) : 0
      if (delay > limit) return
      nextSlot = now + delay + interval
      return delay
    },
  }
}

// Each catalog entry has its own failure streak. Ignore old in-flight results after a trip.
export function createBreaker() {
  const states = new WeakMap()
  return model => {
    let state = states.get(model)
    if (!state) {
      state = { failures: 0, until: 0 }
      states.set(model, state)
    }
    const probe = state.until > 0
    const remaining = state.until - performance.now()
    if (remaining > 0) {
      const retry = Number.isFinite(remaining) ? Math.ceil(remaining / 1000) : 1
      throw new Unavailable('circuit_open', 503, 'Model endpoint temporarily unavailable.', String(retry))
    }
    if (probe) state.until = Infinity
    return outcome => {
      if (states.get(model) !== state) return
      if (outcome === 'cancelled') {
        if (probe) state.until = performance.now()
      } else if (outcome === 'success') {
        state.failures = state.until = 0
      } else if (++state.failures >= 3) {
        states.set(model, { failures: 3, until: performance.now() + 30000 })
      }
    }
  }
}
