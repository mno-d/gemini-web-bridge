// Zero-dependency Chrome DevTools Protocol (CDP) Browser Use tool suite.
// Uses only Node.js built-ins and ./schema.mjs for strict tool argument validation.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { validateToolArguments } from './schema.mjs'

const MAX_PATTERN_LENGTH = 200
const MAX_WAIT_MS = 12_000
const DEFAULT_CDP_TIMEOUT_MS = 15_000
const LAUNCH_TIMEOUT_MS = 15_000
const MAX_SNAPSHOT_CACHE = 5
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const METADATA_HOSTS = new Set([
  '169.254.169.254', '169.254.170.2', '100.100.100.200',
  'fd00:ec2::254', '[fd00:ec2::254]',
  'metadata.google.internal', 'metadata.goog',
])
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
  'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'treeitem', 'gridcell',
])
const SKIP_TEXT_PARENT_ROLES = new Set([
  'button', 'link', 'option', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'heading',
])
const INDENTS = Array.from({ length: 11 }, (_, i) => '  '.repeat(i))

// Pattern scanner token classes: \ [ ( ) { * + ? | ^ $
const PATTERN_CLASS = new Uint8Array(128)
for (const [ch, cls] of [[92, 1], [91, 2], [40, 4], [41, 5], [123, 6], [42, 7], [43, 7], [63, 7], [124, 8], [94, 8], [36, 8]]) {
  PATTERN_CLASS[ch] = cls
}

// --- Shared Result & Error Helpers ---

function okJson(value, extraContent = []) {
  return { isError: false, content: [{ type: 'json', value }, ...extraContent] }
}

function errResult(error_code, error, hint, extra = {}) {
  const value = { ok: false, error_code, error: String(error), ...(hint ? { hint } : {}), ...extra }
  return { isError: true, content: [{ type: 'json', value }] }
}

class ToolError extends Error {
  constructor(code, message, hint = '', extra = {}) {
    super(message)
    this.code = code
    this.hint = hint
    this.extra = extra
  }
}

class DialogOpenError extends ToolError {
  constructor(dialog) {
    super('dialog_open',
      `JavaScript ${dialog?.type || 'alert'} dialog is blocking the page: ${JSON.stringify(dialog?.message ?? '')}`,
      'Call browser_handle_dialog with action "accept" or "dismiss" before interacting with the page.',
      { dialog })
    this.dialog = dialog
  }
}

// --- Policy & Safety Helpers ---

function sanitizeChildEnv(overrides = {}, baseEnv = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue
    if (/^(GEMINI_WEB_|GWB_|DYLD_|LD_)/i.test(key)) continue
    if (key === 'OPENAI_API_KEY' || key === 'NODE_OPTIONS') continue
    out[key] = value
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === undefined) delete out[key]
    else out[key] = String(value)
  }
  return out
}

function getChildEnv(ctx, overrides = {}) {
  return typeof ctx?.policy?.childEnv === 'function' ? ctx.policy.childEnv(overrides) : sanitizeChildEnv(overrides)
}

function normalizeHost(hostname) {
  const lowered = String(hostname || '').toLowerCase().replace(/\.+$/, '')
  return lowered.startsWith('[') && lowered.endsWith(']') ? lowered.slice(1, -1) : lowered
}

function isLoopbackHost(hostname) {
  const raw = String(hostname || '').toLowerCase(), host = normalizeHost(raw)
  if (LOOPBACK_HOSTS.has(raw) || LOOPBACK_HOSTS.has(host)) return true
  if (host === '0.0.0.0' || host === '::' || host.endsWith('.localhost')) return true
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true
  return /^::ffff:127(?:\.\d{1,3}){3}$/.test(host) || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{4}$/.test(host)
}

function isMetadataHost(hostname) {
  const raw = String(hostname || '').toLowerCase(), host = normalizeHost(raw)
  if (METADATA_HOSTS.has(raw) || METADATA_HOSTS.has(host)) return true
  return host === '::ffff:169.254.169.254' || host === '::ffff:a9fe:a9fe'
    || host === '::ffff:169.254.170.2' || host === '::ffff:a9fe:aa02'
    || host === '::ffff:100.100.100.200' || host === '::ffff:6464:64c8'
}

function matchesBlockedHost(hostname, blockedHosts) {
  if (!Array.isArray(blockedHosts) || blockedHosts.length === 0) return false
  const host = normalizeHost(hostname)
  for (const entry of blockedHosts) {
    if (typeof entry !== 'string' || !entry.trim()) continue
    const blocked = normalizeHost(entry.trim())
    if (host === blocked || host.endsWith('.' + blocked)) return true
  }
  return false
}

function checkNavigationUrl(rawUrl, { allowLoopback = true, blockedHosts = [], allowBlank = false, policy = null } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new ToolError('invalid_url', 'URL must be a non-empty string.', 'Provide an http:// or https:// URL.')
  const trimmed = rawUrl.trim()
  if (allowBlank && trimmed === 'about:blank') return 'about:blank'
  let parsed
  try { parsed = new URL(trimmed) } catch { throw new ToolError('invalid_url', `Invalid URL: ${trimmed}`, 'Provide a valid http:// or https:// URL.') }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new ToolError('url_blocked', `Navigation protocol "${protocol}" is blocked.`, 'Only http: and https: URLs are allowed for top-level browser navigation.')
  }
  if (isMetadataHost(parsed.hostname)) {
    throw new ToolError('url_blocked', `Navigation to cloud metadata host "${parsed.hostname}" is blocked.`, 'Cloud metadata endpoints are always blocked for security.')
  }
  if (matchesBlockedHost(parsed.hostname, blockedHosts)) {
    throw new ToolError('url_blocked', `Navigation to blocked host "${parsed.hostname}" is not allowed.`, 'This host is listed in blockedHosts.')
  }
  if (!allowLoopback && isLoopbackHost(parsed.hostname)) {
    throw new ToolError('url_blocked', `Loopback host "${parsed.hostname}" is blocked by policy.`, 'Set allowLoopback: true to permit local loopback navigation.')
  }
  if (typeof policy?.checkUrl === 'function') {
    let decision
    try {
      decision = policy.checkUrl(parsed.href, { allowLoopback })
    } catch (err) {
      throw new ToolError('url_blocked', err.message || 'URL blocked by policy.', 'Choose a URL permitted by policy.')
    }
    if (decision === false || (decision && typeof decision === 'object' && decision.allowed === false)) {
      throw new ToolError('url_blocked', decision?.reason || decision?.error || `URL blocked by policy: ${parsed.href}`, 'Choose a URL permitted by policy.')
    }
  }
  return parsed.href
}

function validateCdpUrl(rawUrl, { allowRemoteCdp = false } = {}) {
  let parsed
  try { parsed = new URL(rawUrl) } catch { throw new ToolError('invalid_cdp_url', `Invalid CDP URL: ${rawUrl}`, 'Provide a loopback http:// or ws:// CDP URL.') }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'ws:' && protocol !== 'wss:') {
    throw new ToolError('invalid_cdp_url', `Unsupported CDP URL protocol: ${protocol}`, 'Use http://, https://, ws://, or wss://.')
  }
  if (parsed.username || parsed.password) throw new ToolError('invalid_cdp_url', 'CDP URL must not include embedded credentials.')
  if (!allowRemoteCdp && !isLoopbackHost(parsed.hostname)) {
    throw new ToolError('cdp_url_blocked', `CDP endpoint host "${parsed.hostname}" is not a loopback address.`, 'CDP connections are restricted to loopback hosts (127.0.0.1, localhost, [::1]) by default.')
  }
  return parsed
}

function resolveSavePath(savePath, ctx) {
  if (typeof savePath !== 'string' || !savePath.trim() || savePath.includes('\0')) throw new ToolError('invalid_path', 'Invalid save_path value.', 'Provide a valid file path without null bytes.')
  if (typeof ctx?.policy?.resolvePath === 'function') {
    try {
      const resolved = ctx.policy.resolvePath(savePath, { write: true })
      if (typeof resolved === 'string') return resolved
      if (resolved && typeof resolved.path === 'string') return resolved.path
      throw new Error('Policy rejected save_path')
    } catch (err) {
      throw new ToolError('path_blocked', err.message || 'save_path blocked by policy.')
    }
  }
  return resolve(savePath)
}

// --- Exported Pure Helpers ---

/**
 * Locate an installed Chrome/Chromium/Brave/Edge or Playwright Chromium binary.
 */
export function findChromeBinary(env = process.env, platform = process.platform) {
  const isFile = p => {
    if (!p || typeof p !== 'string') return false
    try { return existsSync(p) && statSync(p).isFile() } catch { return false }
  }
  const explicit = env?.GEMINI_WEB_CHROME_PATH
  if (explicit && isFile(explicit)) return explicit
  const home = env?.HOME || env?.USERPROFILE || homedir()
  const candidates = []
  if (platform === 'darwin') {
    const apps = [
      'Google Chrome.app/Contents/MacOS/Google Chrome', 'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      'Chromium.app/Contents/MacOS/Chromium', 'Brave Browser.app/Contents/MacOS/Brave Browser',
      'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]
    for (const app of apps) candidates.push('/Applications/' + app)
    for (const app of apps) candidates.push(join(home, 'Applications', app))
  } else if (platform === 'win32') {
    const roots = [env?.PROGRAMFILES, env?.['PROGRAMFILES(X86)'], env?.LOCALAPPDATA,
      'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean)
    const rels = ['Google\\Chrome\\Application\\chrome.exe', 'Chromium\\Application\\chrome.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe', 'Microsoft\\Edge\\Application\\msedge.exe']
    for (const root of roots) for (const rel of rels) candidates.push(join(root, rel))
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
      '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/brave-browser',
      '/usr/bin/microsoft-edge', '/usr/local/bin/chromium', '/usr/local/bin/google-chrome')
    const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge']
    for (const dir of String(env?.PATH || '').split(':').filter(Boolean)) {
      for (const name of names) candidates.push(join(dir, name))
    }
  }
  for (const candidate of candidates) if (isFile(candidate)) return candidate
  // Search ms-playwright browser caches
  const pwRoots = []
  if (env?.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') pwRoots.push(env.PLAYWRIGHT_BROWSERS_PATH)
  if (platform === 'darwin') pwRoots.push(join(home, 'Library/Caches/ms-playwright'))
  else if (platform === 'win32') {
    if (env?.LOCALAPPDATA) pwRoots.push(join(env.LOCALAPPDATA, 'ms-playwright'))
    pwRoots.push(join(home, 'AppData/Local/ms-playwright'))
  } else {
    if (env?.XDG_CACHE_HOME) pwRoots.push(join(env.XDG_CACHE_HOME, 'ms-playwright'))
    pwRoots.push(join(home, '.cache/ms-playwright'))
  }
  const pwRelPaths = platform === 'darwin'
    ? ['chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
       'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
       'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
       'chrome-headless-shell-mac-arm64/chrome-headless-shell', 'chrome-headless-shell-mac/chrome-headless-shell']
    : platform === 'win32'
      ? ['chrome-win/chrome.exe', 'chrome-win64/chrome.exe', 'chrome-headless-shell-win64/chrome-headless-shell.exe']
      : ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-headless-shell-linux64/chrome-headless-shell']
  for (const pwRoot of pwRoots) {
    if (!existsSync(pwRoot)) continue
    let entries
    try {
      entries = readdirSync(pwRoot).filter(name => /^chromium(?:_headless_shell)?-/.test(name)).sort().reverse()
    } catch { continue }
    for (const entry of entries) for (const rel of pwRelPaths) {
      const full = join(pwRoot, entry, rel)
      if (isFile(full)) return full
    }
  }
  return null
}

/**
 * Pure validator enforcing a ReDoS-safe regular expression subset:
 * lengths <= 200; no quantified groups, consecutive/bounded quantifiers,
 * backreferences, lookarounds, or special groups. Returns /.../i or throws Error.
 */
export function validateSafePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) throw new Error('Pattern must be a non-empty string')
  const len = pattern.length
  if (len > MAX_PATTERN_LENGTH) throw new Error(`Pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters`)
  let inCharClass = false
  let parenDepth = 0
  let unboundedQuantifiers = 0
  let prev = 0 // 0=start, 1=atom, 2=group_close, 3=quantifier, 4=operator
  for (let i = 0; i < len; i++) {
    const code = pattern.charCodeAt(i)
    if (inCharClass) {
      if (code === 92) {
        if (i + 1 >= len) throw new Error('Pattern cannot end with an unescaped backslash')
        i++
      } else if (code === 93) { inCharClass = false; prev = 1 }
      continue
    }
    const cls = code < 128 ? PATTERN_CLASS[code] : 0
    if (cls === 0) { prev = 1; continue }
    if (cls === 1) {
      if (i + 1 >= len) throw new Error('Pattern cannot end with an unescaped backslash')
      const next = pattern.charCodeAt(i + 1)
      if (next >= 49 && next <= 57) throw new Error(`Backreference \\${pattern[i + 1]} is not allowed in safe patterns`)
      if (next === 107) throw new Error('Named backreferences (\\k) are not allowed in safe patterns')
      prev = 1
      i++
      continue
    }
    if (cls === 2) { inCharClass = true; continue }
    if (cls === 4) {
      if (pattern.charCodeAt(i + 1) === 63) throw new Error('Lookarounds and special groups (?...) are not allowed in safe patterns')
      parenDepth++; prev = 4; continue
    }
    if (cls === 5) {
      if (parenDepth === 0) throw new Error('Unbalanced closing parenthesis in pattern')
      parenDepth--; prev = 2; continue
    }
    if (cls === 6) throw new Error('Brace quantifiers {n,m} are not allowed in safe patterns')
    if (cls === 7) {
      if (prev === 2) throw new Error('Quantified groups such as (ab)+ are not allowed in safe patterns')
      if (prev === 3) throw new Error('Consecutive quantifiers are not allowed in safe patterns')
      if (prev === 0 || prev === 4) throw new Error(`Unexpected quantifier "${pattern[i]}" with nothing to quantify`)
      if ((code === 42 || code === 43) && ++unboundedQuantifiers > 6) {
        throw new Error('Too many unbounded quantifiers (* or +) in safe pattern')
      }
      prev = 3
      continue
    }
    prev = 4 // | ^ $
  }
  if (inCharClass) throw new Error('Unclosed character class "[" in pattern')
  if (parenDepth !== 0) throw new Error('Unclosed group "(" in pattern')
  try { return new RegExp(pattern, 'i') } catch (err) { throw new Error(`Invalid regular expression: ${err.message}`) }
}

// --- Zero-Dependency CDP Connection & Session Multiplexer ---

function sleep(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) { rejectPromise(new ToolError('aborted', 'Operation aborted.')); return }
    const onAbort = () => { clearTimeout(timer); rejectPromise(new ToolError('aborted', 'Operation aborted.')) }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function resolveCdpWsUrl(cdpUrl, allowRemoteCdp) {
  const parsed = validateCdpUrl(cdpUrl, { allowRemoteCdp })
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') return parsed.href
  const base = parsed.href.replace(/\/+$/, '')
  const endpoint = base.endsWith('/json/version') ? base : base + '/json/version'
  let response
  try {
    response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  } catch (err) {
    throw new ToolError('cdp_connect_failed',
      `Failed to query CDP endpoint ${endpoint}: ${err.message}`,
      'Ensure Chrome is running with --remote-debugging-port and reachable at cdpUrl.')
  }
  if (!response.ok) throw new ToolError('cdp_connect_failed', `CDP version endpoint returned HTTP ${response.status}.`)
  const data = await response.json()
  if (!data?.webSocketDebuggerUrl) {
    throw new ToolError('cdp_connect_failed', 'CDP /json/version response missing webSocketDebuggerUrl.')
  }
  validateCdpUrl(data.webSocketDebuggerUrl, { allowRemoteCdp })
  return data.webSocketDebuggerUrl
}

function launchManagedChrome({ executablePath, headless, viewport, childEnv }) {
  const binary = executablePath || findChromeBinary()
  if (!binary) {
    throw new ToolError('chrome_not_found',
      'No Chrome, Chromium, Brave, or Edge binary was found.',
      'Install Google Chrome/Chromium or set GEMINI_WEB_CHROME_PATH.')
  }
  const userDataDir = mkdtempSync(join(tmpdir(), 'gwb-cdp-'))
  const args = [
    `--user-data-dir=${userDataDir}`, '--remote-debugging-port=0', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--disable-default-apps',
    '--disable-extensions', '--disable-sync', '--disable-translate', '--metrics-recording-only',
    '--mute-audio', '--disable-popup-blocking', '--disable-prompt-on-repost',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--password-store=basic', '--use-mock-keychain',
    `--window-size=${viewport.width},${viewport.height}`,
  ]
  if (headless) args.push('--headless=new')
  if (process.platform === 'linux' && (process.env.CI || process.env.GITHUB_ACTIONS || process.getuid?.() === 0)) {
    args.push('--no-sandbox', '--disable-dev-shm-usage')
  }
  args.push('about:blank')
  const child = spawn(binary, args, { env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] })
  const wsUrlPromise = new Promise((resolveUrl, rejectUrl) => {
    let settled = false
    let stderrBuf = ''
    const activePortPath = join(userDataDir, 'DevToolsActivePort')
    const cleanup = () => {
      clearInterval(pollTimer)
      clearTimeout(timeoutTimer)
      child.stderr?.off('data', onStderr)
      child.off('exit', onExit)
      child.off('error', onError)
    }
    const succeed = wsUrl => { if (settled) return; settled = true; cleanup(); resolveUrl(wsUrl) }
    const fail = err => {
      if (settled) return
      settled = true; cleanup()
      const cleanupDir = () => { try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {} }
      if (child.exitCode === null) {
        child.once('exit', cleanupDir)
        try { child.kill('SIGKILL') } catch { cleanupDir() }
      } else cleanupDir()
      rejectUrl(err)
    }
    const onStderr = chunk => {
      stderrBuf += chunk.toString('utf8')
      if (stderrBuf.length > 32_768) stderrBuf = stderrBuf.slice(-16_384)
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderrBuf)
      if (match) succeed(match[1])
    }
    const onExit = (code, signal) => {
      fail(new ToolError('chrome_launch_failed',
        `Chrome exited prematurely before DevTools became ready (code=${code}, signal=${signal}).`,
        stderrBuf.trim().slice(-400) || 'Check Chrome binary permissions or sandbox flags.'))
    }
    const onError = err => fail(new ToolError('chrome_launch_failed', `Failed to spawn Chrome: ${err.message}`))
    const pollTimer = setInterval(() => {
      if (!existsSync(activePortPath)) return
      try {
        const [portLine, pathLine] = readFileSync(activePortPath, 'utf8').trim().split(/\r?\n/)
        const port = Number(portLine)
        if (Number.isInteger(port) && port > 0 && pathLine && pathLine.startsWith('/')) succeed(`ws://127.0.0.1:${port}${pathLine.trim()}`)
      } catch {
        // File might still be written; retry next tick
      }
    }, 50)
    const timeoutTimer = setTimeout(() => {
      fail(new ToolError('chrome_launch_timeout',
        `Timed out after ${LAUNCH_TIMEOUT_MS}ms waiting for Chrome DevTools WebSocket URL.`,
        stderrBuf.trim().slice(-400)))
    }, LAUNCH_TIMEOUT_MS)
    child.stderr?.on('data', onStderr)
    child.once('exit', onExit)
    child.once('error', onError)
  })
  return { child, userDataDir, wsUrlPromise, binary }
}

class BrowserSessionManager {
  constructor(options) {
    this.options = options
    Object.assign(this, {
      ws: null, child: null, userDataDir: null, ownedBrowser: false, connected: false, connectPromise: null,
      closed: false, nextId: 1, pending: new Map(), pages: new Map(), sessionToTarget: new Map(),
      activeTargetId: null, eventWaiters: new Set(), exitCleanup: null,
    })
  }

  async ensureConnected(ctx) {
    if (ctx) this.activeCtx = ctx
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) return
    if (this.connectPromise) return this.connectPromise
    this.closed = false
    this.connectPromise = this._connect(ctx).finally(() => { this.connectPromise = null })
    return this.connectPromise
  }

  _rejectWaiters(code, message) {
    for (const waiter of Array.from(this.eventWaiters)) {
      this.eventWaiters.delete(waiter); waiter.reject?.(new ToolError(code, message))
    }
  }

  _rejectPending(code, message) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer); entry.reject(new ToolError(code, message)); this.pending.delete(id)
    }
  }

  async _cleanupStaleConnection() {
    const oldWs = this.ws
    this.ws = null
    if (oldWs) { try { oldWs.close() } catch {} }
    this._rejectWaiters('cdp_disconnected', 'Browser CDP connection reset.')
    this.pages.clear(); this.sessionToTarget.clear(); this.activeTargetId = null
    if (this.ownedBrowser && this.child) {
      const prevChild = this.child
      this.child = null
      if (prevChild.exitCode === null && !prevChild.killed) {
        await new Promise(resolveExit => {
          const timer = setTimeout(() => { try { prevChild.kill('SIGKILL') } catch {}; resolveExit() }, 1500)
          prevChild.once('exit', () => { clearTimeout(timer); resolveExit() })
          try { prevChild.kill('SIGTERM') } catch {}
        })
      }
    }
    if (this.ownedBrowser && this.userDataDir) {
      const prevDir = this.userDataDir
      this.userDataDir = null
      try { rmSync(prevDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
    }
  }

  async _connect(ctx) {
    await this._cleanupStaleConnection()
    this.activeCtx = ctx
    let wsUrl
    if (this.options.cdpUrl) {
      this.ownedBrowser = false
      wsUrl = await resolveCdpWsUrl(this.options.cdpUrl, this.options.allowRemoteCdp)
    } else {
      this.ownedBrowser = true
      const launched = launchManagedChrome({
        executablePath: this.options.executablePath, headless: this.options.headless,
        viewport: this.options.viewport, childEnv: getChildEnv(ctx),
      })
      this.child = launched.child; this.userDataDir = launched.userDataDir
      this._registerProcessCleanup()
      wsUrl = await launched.wsUrlPromise
    }
    await this._openWebSocket(wsUrl)
    await this.send('Target.setDiscoverTargets', { discover: true })
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
    const { targetInfos = [] } = await this.send('Target.getTargets')
    for (const info of targetInfos) {
      if (info.type !== 'page' || this.pages.has(info.targetId)) continue
      try {
        const { sessionId } = await this.send('Target.attachToTarget', { targetId: info.targetId, flatten: true })
        await this._registerPageSession(info, sessionId)
      } catch { /* attached via auto-attach event */ }
    }
    if (this.pages.size === 0) {
      const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' })
      await this._waitForPageAttached(targetId, 5000)
    }
    if (!this.activeTargetId || !this.pages.has(this.activeTargetId)) this.activeTargetId = this.pages.keys().next().value || null
    this.connected = true
  }

  _registerProcessCleanup() {
    if (this.exitCleanup) return
    this.exitCleanup = () => {
      try { this.child?.kill('SIGKILL') } catch {}
      if (this.userDataDir) { try { rmSync(this.userDataDir, { recursive: true, force: true }) } catch {} }
    }
    process.once('exit', this.exitCleanup)
  }

  _unregisterProcessCleanup() {
    if (!this.exitCleanup) return
    process.off('exit', this.exitCleanup)
    this.exitCleanup = null
  }

  _openWebSocket(wsUrl) {
    return new Promise((resolveWs, rejectWs) => {
      const ws = new WebSocket(wsUrl)
      let opened = false
      const timer = setTimeout(() => {
        if (opened) return
        try { ws.close() } catch {}
        rejectWs(new ToolError('cdp_connect_timeout', `Timed out connecting to CDP WebSocket ${wsUrl}`))
      }, 10_000)
      ws.addEventListener('open', () => {
        opened = true; clearTimeout(timer); this.ws = ws; resolveWs()
      })
      ws.addEventListener('message', event => this._handleMessage(event.data))
      ws.addEventListener('error', () => {
        if (opened) return
        clearTimeout(timer)
        rejectWs(new ToolError('cdp_connect_failed', `WebSocket error connecting to ${wsUrl}`))
      })
      ws.addEventListener('close', () => {
        clearTimeout(timer); this.connected = false
        this._rejectPending('cdp_disconnected', 'Browser CDP connection closed.')
        this._rejectWaiters('cdp_disconnected', 'Browser CDP connection closed.')
      })
    })
  }

  _handleMessage(raw) {
    let msg
    try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) } catch { return }
    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id); clearTimeout(entry.timer)
      if (msg.error) {
        entry.reject(new ToolError('cdp_error',
          `CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`, '', { cdpCode: msg.error.code }))
      } else entry.resolve(msg.result ?? {})
      return
    }
    if (typeof msg.method === 'string') this._handleEvent(msg.method, msg.params || {}, msg.sessionId || null)
  }

  _handleEvent(method, params, sessionId) {
    if (method === 'Target.attachedToTarget') {
      const info = params.targetInfo
      if (info && info.type === 'page' && params.sessionId) this._registerPageSession(info, params.sessionId).catch(() => {})
    } else if (method === 'Target.detachedFromTarget') {
      const targetId = this.sessionToTarget.get(params.sessionId)
      if (targetId) {
        this._rejectSessionPending(params.sessionId, new ToolError('page_closed', 'Target session detached.'))
        this.sessionToTarget.delete(params.sessionId); this.pages.delete(targetId)
        if (this.activeTargetId === targetId) this.activeTargetId = this.pages.keys().next().value || null
      }
    } else if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo
      const page = info && this.pages.get(info.targetId)
      if (page) {
        if (info.url) page.url = info.url
        if (info.title !== undefined) page.title = info.title
      }
    } else if (method === 'Target.targetDestroyed') {
      const page = this.pages.get(params.targetId)
      if (page) {
        this._rejectSessionPending(page.sessionId, new ToolError('page_closed', 'Page target was closed.'))
        this.sessionToTarget.delete(page.sessionId); this.pages.delete(params.targetId)
        if (this.activeTargetId === params.targetId) this.activeTargetId = this.pages.keys().next().value || null
      }
    } else if (sessionId) {
      const targetId = this.sessionToTarget.get(sessionId)
      const page = targetId ? this.pages.get(targetId) : null
      if (page) {
        if (method === 'Page.javascriptDialogOpening') {
          page.activeDialog = {
            type: params.type || 'alert', message: params.message ?? '',
            defaultPrompt: params.defaultPrompt ?? '', url: params.url || page.url,
          }
          this._rejectSessionPending(sessionId, new DialogOpenError(page.activeDialog), 'Page.handleJavaScriptDialog')
        } else if (method === 'Page.javascriptDialogClosed') {
          page.activeDialog = null
        } else if (method === 'Fetch.requestPaused') {
          const reqUrl = params.request?.url || ''
          let blocked = false
          if (reqUrl && reqUrl !== 'about:blank') {
            try {
              checkNavigationUrl(reqUrl, {
                allowLoopback: this.options.allowLoopback, blockedHosts: this.options.blockedHosts,
                policy: this.activeCtx?.policy,
              })
            } catch { blocked = true }
          }
          this.send(blocked ? 'Fetch.failRequest' : 'Fetch.continueRequest',
            blocked ? { requestId: params.requestId, errorReason: 'BlockedByClient' } : { requestId: params.requestId },
            sessionId).catch(() => {})
        } else if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
          if (params.frame?.url) page.url = params.frame.url
          this.invalidatePage(page)
        } else if (method === 'Page.navigatedWithinDocument') {
          if (params.url) page.url = params.url
          this.invalidatePage(page)
        } else if (method === 'DOM.documentUpdated') {
          this.invalidatePage(page)
        }
      }
    }
    for (const waiter of Array.from(this.eventWaiters)) {
      if (!waiter.filter(method, params, sessionId)) continue
      this.eventWaiters.delete(waiter); waiter.resolve({ method, params, sessionId })
    }
  }

  _rejectSessionPending(sessionId, error, exceptMethod = null) {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.sessionId !== sessionId) continue
      if (exceptMethod && entry.method === exceptMethod) continue
      clearTimeout(entry.timer); this.pending.delete(id); entry.reject(error)
    }
  }

  async _registerPageSession(targetInfo, sessionId) {
    let page = this.pages.get(targetInfo.targetId)
    if (page && page.sessionId === sessionId) {
      if (targetInfo.url) page.url = targetInfo.url
      if (targetInfo.title !== undefined) page.title = targetInfo.title
      return page.readyPromise
    }
    page = {
      targetId: targetInfo.targetId, sessionId,
      url: targetInfo.url || 'about:blank', title: targetInfo.title || '',
      activeDialog: null, generation: 1, uidMap: new Map(), snapshots: new Map(), readyPromise: null,
    }
    this.pages.set(targetInfo.targetId, page)
    this.sessionToTarget.set(sessionId, targetInfo.targetId)
    if (!this.activeTargetId) this.activeTargetId = targetInfo.targetId
    page.readyPromise = (async () => {
      const enables = [
        this.send('Page.enable', {}, sessionId), this.send('DOM.enable', {}, sessionId),
        this.send('Accessibility.enable', {}, sessionId), this.send('Runtime.enable', {}, sessionId),
        this.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, sessionId),
      ]
      if (this.ownedBrowser && this.options.viewport) {
        enables.push(this.send('Emulation.setDeviceMetricsOverride', {
          width: this.options.viewport.width, height: this.options.viewport.height, deviceScaleFactor: 1, mobile: false,
        }, sessionId))
      }
      await Promise.allSettled(enables)
    })()
    return page.readyPromise
  }

  async _waitForPageAttached(targetId, timeoutMs = 5000) {
    const existing = this.pages.get(targetId)
    if (existing) { await existing.readyPromise; return existing }
    const attachPromise = this.send('Target.attachToTarget', { targetId, flatten: true })
      .then(async ({ sessionId }) => {
        const { targetInfo } = await this.send('Target.getTargetInfo', { targetId }).catch(() => ({ targetInfo: { targetId, type: 'page' } }))
        await this._registerPageSession(targetInfo || { targetId, type: 'page' }, sessionId)
        return this.pages.get(targetId)
      }).catch(() => null)
    const eventPromise = this.waitForEvent(
      (method, params) => method === 'Target.attachedToTarget' && params.targetInfo?.targetId === targetId, timeoutMs
    ).then(async () => {
      const page = this.pages.get(targetId)
      if (page) await page.readyPromise
      return page
    }).catch(() => null)
    const page = await Promise.race([attachPromise, eventPromise])
    if (page) return page
    const late = this.pages.get(targetId)
    if (late) { await late.readyPromise; return late }
    throw new ToolError('page_attach_timeout', `Timed out attaching to page ${targetId}.`)
  }

  waitForEvent(filter, timeoutMs = 10_000, signal = null) {
    return new Promise((resolveEvent, rejectEvent) => {
      if (signal?.aborted) { rejectEvent(new ToolError('aborted', 'Operation aborted.')); return }
      const done = (fn, value) => {
        clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(value)
      }
      const waiter = { filter, resolve: val => done(resolveEvent, val), reject: err => done(rejectEvent, err) }
      const onAbort = () => {
        clearTimeout(timer); this.eventWaiters.delete(waiter)
        rejectEvent(new ToolError('aborted', 'Operation aborted.'))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort); this.eventWaiters.delete(waiter)
        rejectEvent(new ToolError('timeout', 'Timed out waiting for browser event.'))
      }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.eventWaiters.add(waiter)
    })
  }

  invalidatePage(page) { page.generation += 1; page.uidMap = new Map() }

  send(method, params = {}, sessionId = undefined, { timeoutMs = DEFAULT_CDP_TIMEOUT_MS, signal = null } = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ToolError('cdp_disconnected', 'CDP WebSocket is not open.'))
    }
    if (sessionId && method !== 'Page.handleJavaScriptDialog') {
      const targetId = this.sessionToTarget.get(sessionId)
      const page = targetId ? this.pages.get(targetId) : null
      if (page?.activeDialog) return Promise.reject(new DialogOpenError(page.activeDialog))
    }
    if (signal?.aborted) return Promise.reject(new ToolError('aborted', 'Operation aborted.'))
    const id = this.nextId++
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
    return new Promise((resolveCmd, rejectCmd) => {
      const detach = () => signal?.removeEventListener('abort', onAbort)
      const onAbort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        clearTimeout(entry.timer); this.pending.delete(id)
        rejectCmd(new ToolError('aborted', `CDP ${method} aborted.`))
      }
      const timer = setTimeout(() => {
        detach(); this.pending.delete(id)
        rejectCmd(new ToolError('cdp_timeout', `CDP ${method} timed out after ${timeoutMs}ms.`))
      }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        sessionId: sessionId || null, method, timer,
        resolve: val => { detach(); resolveCmd(val) }, reject: err => { detach(); rejectCmd(err) },
      })
      try { this.ws.send(JSON.stringify(payload)) } catch (err) {
        clearTimeout(timer); detach(); this.pending.delete(id)
        rejectCmd(new ToolError('cdp_send_failed', `Failed to send CDP command ${method}: ${err.message}`))
      }
    })
  }

  async resolvePage(pageId, ctx) {
    await this.ensureConnected(ctx)
    const id = pageId || this.activeTargetId
    if (!id || !this.pages.has(id)) {
      throw new ToolError('no_such_page',
        pageId ? `Page "${pageId}" does not exist.` : 'No active browser page is available.',
        'Call browser_list_pages to see open pages or browser_new_page to open one.')
    }
    const page = this.pages.get(id)
    if (page.readyPromise) await page.readyPromise
    return page
  }

  resolveUid(page, uid) {
    if (typeof uid !== 'string' || !/^\d+_\d+$/.test(uid)) {
      throw new ToolError('no_such_uid', `Invalid element uid "${uid}".`, 'Call browser_snapshot to obtain valid element uids.')
    }
    const gen = Number(uid.slice(0, uid.indexOf('_')))
    if (gen !== page.generation) {
      throw new ToolError('stale_snapshot',
        `Element uid "${uid}" is from an older snapshot generation (${gen} != current ${page.generation}).`,
        'Call browser_snapshot to inspect the updated page before acting on elements.')
    }
    const entry = page.uidMap.get(uid)
    if (!entry) {
      throw new ToolError('no_such_uid', `Element uid "${uid}" was not found in the current snapshot.`,
        'Call browser_snapshot or browser_find to get valid uids.')
    }
    return entry
  }

  async getPageMetadata(page, signal) {
    try {
      const res = await this.send('Runtime.evaluate', {
        expression: `(() => ({ url: location.href, title: document.title || '',
          scrollX: window.scrollX || 0, scrollY: window.scrollY || 0,
          innerWidth: window.innerWidth || 0, innerHeight: window.innerHeight || 0,
          scrollWidth: document.documentElement?.scrollWidth || 0,
          scrollHeight: document.documentElement?.scrollHeight || 0 }))()`,
        returnByValue: true,
      }, page.sessionId, { timeoutMs: 5000, signal })
      const val = res?.result?.value
      if (val && typeof val === 'object') {
        page.url = val.url || page.url; page.title = val.title ?? page.title
        return val
      }
    } catch (err) {
      if (err instanceof DialogOpenError) throw err
    }
    const w = this.options.viewport.width, h = this.options.viewport.height
    return { url: page.url, title: page.title, scrollX: 0, scrollY: 0, innerWidth: w, innerHeight: h, scrollWidth: w, scrollHeight: h }
  }

  async buildSnapshot(page, { filter = 'all', scope = 'full', startLine = 1, endLine = null, signal = null } = {}) {
    if (page.activeDialog) throw new DialogOpenError(page.activeDialog)
    const meta = await this.getPageMetadata(page, signal)
    const [axRes, domSnapRes] = await Promise.all([
      this.send('Accessibility.getFullAXTree', {}, page.sessionId, { signal }),
      this.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }, page.sessionId, { signal }).catch(() => null),
    ])
    const domInfoByBackendId = extractDomSnapshotInfo(domSnapRes)
    const nodes = axRes?.nodes || []
    page.generation += 1
    const gen = page.generation, uidMap = new Map(), lines = [], visited = new Set(), byId = new Map()
    page.uidMap = uidMap
    for (let i = 0; i < nodes.length; i++) byId.set(nodes[i].nodeId, nodes[i])
    const sessionId = page.sessionId
    let counter = 0
    const viewport = scope === 'viewport', interactiveOnly = filter === 'interactive'
    const vx1 = meta.scrollX, vy1 = meta.scrollY, vx2 = vx1 + meta.innerWidth, vy2 = vy1 + meta.innerHeight
    const visit = (node, depth, parentName, parentRole) => {
      if (!node || visited.has(node.nodeId)) return
      visited.add(node.nodeId)
      const role = String(node.role?.value || '').toLowerCase()
      const rawName = node.name?.value
      const name = typeof rawName === 'string' ? rawName.trim() : ''
      const rawValue = node.value?.value
      const value = rawValue !== undefined && rawValue !== null ? String(rawValue) : null
      const backendNodeId = typeof node.backendDOMNodeId === 'number' ? node.backendDOMNodeId : null
      const domInfo = backendNodeId !== null ? domInfoByBackendId.get(backendNodeId) : null
      const isInteractive = INTERACTIVE_ROLES.has(role) || domInfo?.interactive === true
      let emit = !node.ignored && role !== 'rootwebarea' && role !== 'webarea' && role !== 'inlinetextbox'
      if (emit && role === 'statictext' && SKIP_TEXT_PARENT_ROLES.has(parentRole) && name === parentName) emit = false
      if (emit && role === 'generic' && !name && !value && !domInfo?.href) emit = false
      if (emit && role === 'none' && !name && !value) emit = false
      if (emit && interactiveOnly && !isInteractive) emit = false
      if (emit && viewport && domInfo?.bounds) {
        const b = domInfo.bounds
        if ((b[2] <= 0 && b[3] <= 0) || b[0] + b[2] < vx1 || b[0] > vx2 || b[1] + b[3] < vy1 || b[1] > vy2) emit = false
      }
      let nextDepth = depth
      if (emit) {
        const uid = `${gen}_${++counter}`
        let hasChecked = false, checked = false, hasSelected = false, selected = false
        let hasExpanded = false, expanded = false, disabled = false, required = false, propUrl = null
        const properties = node.properties
        if (Array.isArray(properties)) for (let pi = 0; pi < properties.length; pi++) {
            const prop = properties[pi]
            if (!prop?.name) continue
            const pval = prop.value?.value, pname = prop.name
            if (pname === 'checked') { hasChecked = true; checked = pval === 'true' || pval === true }
            else if (pname === 'selected') { hasSelected = true; selected = Boolean(pval) }
            else if (pname === 'expanded') { hasExpanded = true; expanded = Boolean(pval) }
            else if (pname === 'disabled') disabled = Boolean(pval)
            else if (pname === 'required') required = Boolean(pval)
            else if (pname === 'url' && typeof pval === 'string') propUrl = pval
        }
        const href = domInfo?.href || propUrl || null
        let attrs = ''
        if (value !== null && value !== '' && value !== name) attrs += ' value=' + JSON.stringify(value)
        if (href) attrs += ' href=' + JSON.stringify(href)
        if (hasChecked) attrs += ` checked=${checked}`
        if (hasSelected) attrs += ` selected=${selected}`
        if (hasExpanded) attrs += ` expanded=${expanded}`
        if (disabled) attrs += ' disabled=true'
        if (required) attrs += ' required=true'
        if (domInfo?.inputType && role === 'textbox') attrs += ' type=' + JSON.stringify(domInfo.inputType)
        const line = `${INDENTS[depth < 10 ? depth : 10]}[${uid}] ${role || 'element'}${
          name ? ` ${JSON.stringify(name)}` : ''}${attrs}`
        lines.push(line)
        const trimmed = line.trim()
        // NUL-delimited lowercase haystack: a NUL-free needle only matches inside one field.
        const searchLower = (name + '\0' + (value || '') + '\0' + trimmed).toLowerCase()
        uidMap.set(uid, {
          uid, backendNodeId, sessionId, role: role || 'element', name, value, href,
          line: trimmed, interactive: isInteractive, searchLower,
        })
        nextDepth = depth + 1
      }
      if (Array.isArray(node.childIds)) {
        const childParentName = name || parentName, childParentRole = role || parentRole
        for (let ci = 0; ci < node.childIds.length; ci++) {
          const child = byId.get(node.childIds[ci])
          if (child) visit(child, nextDepth, childParentName, childParentRole)
        }
      }
    }
    if (nodes.length > 0) visit(nodes[0], 0, '', '')
    const snapshot_id = `snap_${gen}_${Date.now().toString(36)}`
    const snapshotRecord = { snapshot_id, generation: gen, page_id: page.targetId, url: meta.url, title: meta.title, filter, scope, lines }
    page.snapshots.set(snapshot_id, snapshotRecord)
    if (page.snapshots.size > MAX_SNAPSHOT_CACHE) page.snapshots.delete(page.snapshots.keys().next().value)
    return formatSnapshotSlice(snapshotRecord, startLine, endLine)
  }

  async waitForNavigationSettle(page, waitUntil = 'load', timeoutMs = 10_000, signal = null) {
    const eventName = waitUntil === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired'
    try {
      await this.waitForEvent(
        (method, _params, sid) => sid === page.sessionId && (method === eventName || method === 'Page.javascriptDialogOpening'),
        timeoutMs, signal)
    } catch (err) {
      if (err?.code === 'aborted') throw err
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true; this.connected = false
    const ws = this.ws
    this.ws = null
    if (this.ownedBrowser && ws && ws.readyState === WebSocket.OPEN) {
      try {
        await new Promise(resolveSend => {
          const id = this.nextId++
          const timer = setTimeout(resolveSend, 1200)
          const finish = () => { clearTimeout(timer); resolveSend() }
          this.pending.set(id, {
            sessionId: null, method: 'Browser.close', timer, resolve: finish, reject: finish,
          })
          try { ws.send(JSON.stringify({ id, method: 'Browser.close', params: {} })) } catch {
            clearTimeout(timer); this.pending.delete(id); resolveSend()
          }
        })
      } catch {}
    }
    this._rejectPending('browser_closed', 'Browser manager was closed.')
    if (ws) { try { ws.close() } catch {} }
    if (this.ownedBrowser && this.child) {
      const child = this.child
      this.child = null
      if (child.exitCode === null && !child.killed) {
        await new Promise(resolveExit => {
          let done = false
          const finish = () => { if (done) return; done = true; clearTimeout(termTimer); clearTimeout(killTimer); resolveExit() }
          child.once('exit', finish)
          const termTimer = setTimeout(() => { try { child.kill('SIGTERM') } catch {} }, 300)
          const killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch {}; finish() }, 2500)
        })
      }
    }
    if (this.ownedBrowser && this.userDataDir) {
      const dir = this.userDataDir
      this.userDataDir = null
      for (let attempt = 0; attempt < 3; attempt++) {
        try { rmSync(dir, { recursive: true, force: true }); break } catch { await sleep(100).catch(() => {}) }
      }
    }
    this._unregisterProcessCleanup()
    this.pages.clear(); this.sessionToTarget.clear(); this.activeTargetId = null
  }
}

function extractDomSnapshotInfo(domSnap) {
  const map = new Map()
  if (!domSnap || !Array.isArray(domSnap.documents) || !Array.isArray(domSnap.strings)) return map
  const strings = domSnap.strings
  const doc = domSnap.documents[0]
  const nodes = doc?.nodes
  if (!nodes) return map
  const backendIds = nodes.backendNodeId || [], nodeNames = nodes.nodeName || [], attrsList = nodes.attributes || []
  const layoutNodes = doc.layout?.nodeIndex || [], layoutBounds = doc.layout?.bounds || []
  const boundsByIndex = backendIds.length > 0 ? new Array(backendIds.length) : []
  for (let i = 0; i < layoutNodes.length; i++) boundsByIndex[layoutNodes[i]] = layoutBounds[i]
  for (let i = 0; i < backendIds.length; i++) {
    const backendId = backendIds[i]
    if (typeof backendId !== 'number' || backendId <= 0) continue
    const rawTag = strings[nodeNames[i]]
    const tag = typeof rawTag === 'string' ? rawTag.toLowerCase() : String(rawTag || '').toLowerCase()
    const rawAttrs = attrsList[i]
    let href = null, inputType = null
    let interactive = tag === 'a' || tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea'
    if (rawAttrs) {
      for (let j = 0; j + 1 < rawAttrs.length; j += 2) {
        const rawName = strings[rawAttrs[j]]
        const attrName = typeof rawName === 'string' ? rawName.toLowerCase() : String(rawName || '').toLowerCase()
        const rawVal = strings[rawAttrs[j + 1]]
        const attrVal = typeof rawVal === 'string' ? rawVal : String(rawVal || '')
        if (attrName === 'href' && attrVal) href = attrVal
        else if (attrName === 'type') inputType = attrVal.toLowerCase()
        else if (attrName === 'contenteditable' && attrVal !== 'false') interactive = true
        else if (attrName === 'tabindex' && attrVal !== '-1') interactive = true
      }
    }
    map.set(backendId, { tag, href, inputType, interactive, bounds: boundsByIndex[i] || null })
  }
  return map
}

function formatSnapshotSlice(record, startLine = 1, endLine = null) {
  const total = record.lines.length
  const start = Math.max(1, Number.isInteger(startLine) ? startLine : 1)
  const defaultEnd = Math.min(total, start + 199)
  const end = endLine == null ? defaultEnd : Math.min(total, Math.max(start, endLine))
  const sliced = total === 0 ? [] : record.lines.slice(start - 1, end)
  return {
    ok: true, page_id: record.page_id, url: record.url, title: record.title,
    snapshot_id: record.snapshot_id, generation: record.generation,
    filter: record.filter, scope: record.scope,
    total_lines: total, start_line: total === 0 ? 0 : start, end_line: total === 0 ? 0 : end,
    truncated: end < total, tree: sliced.join('\n'),
  }
}

async function resolveElementCenter(mgr, page, backendNodeId, signal) {
  if (typeof backendNodeId !== 'number') throw new ToolError('element_not_addressable', 'Target element does not have a DOM backendNodeId.')
  await mgr.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, page.sessionId, { signal }).catch(() => {})
  let quad = null
  try {
    const { quads } = await mgr.send('DOM.getContentQuads', { backendNodeId }, page.sessionId, { signal })
    if (Array.isArray(quads) && quads.length > 0 && quads[0].length >= 8) quad = quads[0]
  } catch (err) {
    if (err instanceof DialogOpenError) throw err
  }
  if (!quad) {
    const { model } = await mgr.send('DOM.getBoxModel', { backendNodeId }, page.sessionId, { signal })
    const border = model?.content || model?.border
    if (Array.isArray(border) && border.length >= 8) quad = border
  }
  if (!quad) throw new ToolError('element_not_visible', 'Element has no visible layout box to click.', 'Scroll the page or verify the element is visible.')
  return {
    x: Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4),
    y: Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4),
  }
}

async function fillSingleElement(mgr, page, entry, value, signal) {
  if (typeof entry.backendNodeId !== 'number') throw new ToolError('element_not_addressable', `Element ${entry.uid} has no DOM backendNodeId.`)
  const { object } = await mgr.send('DOM.resolveNode', { backendNodeId: entry.backendNodeId }, page.sessionId, { signal })
  if (!object?.objectId) throw new ToolError('stale_snapshot', `Element ${entry.uid} is no longer attached to the DOM.`, 'Call browser_snapshot again.')
  const res = await mgr.send('Runtime.callFunctionOn', {
    objectId: object.objectId,
    arguments: [{ value }],
    returnByValue: true,
    functionDeclaration: `function(val) {
      const el = this;
      if (!el || el.nodeType !== 1) return { ok: false, error: 'Target is not a DOM Element' };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      try { el.focus(); } catch {}
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'select') {
        const strVal = String(val);
        let matched = false;
        for (let i = 0; i < el.options.length; i++) {
          const opt = el.options[i];
          if (opt.value === strVal || (opt.textContent || '').trim() === strVal) {
            el.selectedIndex = i; matched = true; break;
          }
        }
        if (!matched) el.value = strVal;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag, value: el.value };
      }
      if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
        const nextChecked = typeof val === 'boolean' ? val : String(val).toLowerCase() !== 'false' && val !== '' && val !== '0';
        const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
        const prev = el.checked;
        if (desc && typeof desc.set === 'function') desc.set.call(el, nextChecked);
        else el.checked = nextChecked;
        if (el._valueTracker) el._valueTracker.setValue(String(prev));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag, type: el.type, checked: el.checked };
      }
      if (tag === 'input' || tag === 'textarea') {
        const strVal = String(val);
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        const prev = el.value;
        if (desc && typeof desc.set === 'function') desc.set.call(el, strVal);
        else el.value = strVal;
        if (el._valueTracker) el._valueTracker.setValue(prev);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag, value: el.value };
      }
      if (el.isContentEditable) {
        const strVal = String(val);
        el.textContent = strVal;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag, contentEditable: true, value: el.textContent };
      }
      return { ok: false, error: 'Element <' + tag + '> is not fillable (expected input, textarea, select, or contenteditable)' };
    }`,
  }, page.sessionId, { signal })
  const out = res?.result?.value
  if (!out || out.ok !== true) throw new ToolError('fill_failed', out?.error || `Failed to fill element ${entry.uid}.`)
  return out
}

// --- Tool Factory ---

function defineTool(def) {
  const { execute, ...meta } = def
  return {
    ...meta,
    async execute(args = {}, ctx = {}) {
      try {
        validateToolArguments(meta.parameters, args ?? {})
        return await execute(args ?? {}, ctx ?? {})
      } catch (err) {
        if (err instanceof ToolError) return errResult(err.code, err.message, err.hint, err.extra)
        if (err?.message?.startsWith('Invalid tool arguments:')) {
          return errResult('invalid_arguments', err.message, 'Check the tool schema and provide valid arguments.')
        }
        return errResult('browser_error', err?.message || String(err))
      }
    },
  }
}

function browserTool(name, gate, description, parameters, describeCall, flags, execute) {
  return defineTool({
    name, category: 'browser', description, parameters, readOnly: false, destructive: false,
    gate, describeCall, ...flags, execute,
  })
}

function objSchema(properties, required) {
  return required
    ? { type: 'object', properties, required, additionalProperties: false }
    : { type: 'object', properties, additionalProperties: false }
}

export function createBrowserTools({
  cdpUrl = null,
  headless = true,
  allowScript = false,
  allowLoopback = true,
  allowRemoteCdp = false,
  blockedHosts = [],
  executablePath = null,
  viewport = { width: 1280, height: 800 },
} = {}) {
  const options = {
    cdpUrl,
    headless: Boolean(headless),
    allowScript: Boolean(allowScript),
    allowLoopback: Boolean(allowLoopback),
    allowRemoteCdp: Boolean(allowRemoteCdp),
    blockedHosts: Array.isArray(blockedHosts) ? [...blockedHosts] : [],
    executablePath,
    viewport: {
      width: Number.isInteger(viewport?.width) && viewport.width > 0 ? viewport.width : 1280,
      height: Number.isInteger(viewport?.height) && viewport.height > 0 ? viewport.height : 800,
    },
  }
  const mgr = new BrowserSessionManager(options)
  const navOpts = ctx => ({
    allowLoopback: options.allowLoopback,
    blockedHosts: options.blockedHosts,
    policy: ctx?.policy,
  })
  const pPageId = { type: 'string' }
  const pUid = { type: 'string', minLength: 1 }
  const pIncludeSnapshot = { type: 'boolean' }
  const pValue = { type: ['string', 'boolean', 'number'] }
  const pField = { type: 'object', properties: { uid: pUid, value: pValue }, required: ['uid', 'value'], additionalProperties: false }
  const openPage = async (pageId, ctx) => {
    const page = await mgr.resolvePage(pageId, ctx)
    if (page.activeDialog) throw new DialogOpenError(page.activeDialog)
    return page
  }
  const pageSend = (page, ctx, method, params = {}, extra = null) =>
    mgr.send(method, params, page.sessionId, extra ? { signal: ctx.signal, ...extra } : { signal: ctx.signal })

  const tools = [
    browserTool('browser_list_pages', 'browser_read',
      'List all open browser pages/tabs with their page_id, URL, title, and active status.',
      objSchema({}), () => 'List open browser pages', { readOnly: true }, async (_args, ctx) => {
        await mgr.ensureConnected(ctx)
        const pages = []
        for (const page of mgr.pages.values()) pages.push({
          page_id: page.targetId, url: page.url, title: page.title,
          active: page.targetId === mgr.activeTargetId, has_dialog: Boolean(page.activeDialog),
        })
        return okJson({ ok: true, active_page_id: mgr.activeTargetId, pages })
      }),
    browserTool('browser_new_page', 'browser_act',
      'Open a new browser tab/page, optionally navigating to a URL, and select it as active.',
      objSchema({
        url: { type: 'string', description: 'Optional http(s) URL to open (defaults to about:blank).' },
        include_snapshot: { type: 'boolean', description: 'Include a fresh accessibility snapshot.' },
      }), args => `Open new browser page${args?.url ? ': ' + args.url : ''}`, {}, async (args, ctx) => {
        const targetUrl = args.url ? checkNavigationUrl(args.url, navOpts(ctx)) : 'about:blank'
        await mgr.ensureConnected(ctx)
        const { targetId } = await mgr.send('Target.createTarget', { url: targetUrl }, undefined, { signal: ctx.signal })
        const page = await mgr._waitForPageAttached(targetId, 8000)
        mgr.activeTargetId = page.targetId
        if (targetUrl !== 'about:blank') await mgr.waitForNavigationSettle(page, 'load', 8000, ctx.signal)
        const meta = await mgr.getPageMetadata(page, ctx.signal)
        const payload = { ok: true, page_id: page.targetId, url: meta.url, title: meta.title }
        if (args.include_snapshot && !page.activeDialog) payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        else if (page.activeDialog) Object.assign(payload, { dialog_open: true, dialog: page.activeDialog })
        return okJson(payload)
      }),
    browserTool('browser_select_page', 'browser_act',
      'Switch the active browser tab/page by page_id.', objSchema({ page_id: pUid }, ['page_id']),
      args => `Select browser page ${args?.page_id || ''}`, {}, async (args, ctx) => {
        const page = await mgr.resolvePage(args.page_id, ctx)
        await mgr.send('Target.activateTarget', { targetId: page.targetId }, undefined, { signal: ctx.signal })
        mgr.activeTargetId = page.targetId
        return okJson({
          ok: true, page_id: page.targetId, url: page.url, title: page.title,
          has_dialog: Boolean(page.activeDialog),
        })
      }),
    browserTool('browser_close_page', 'browser_act',
      'Close a browser tab/page by page_id (defaults to the currently active page).',
      objSchema({ page_id: pUid }), args => `Close browser page ${args?.page_id || '(active)'}`, {}, async (args, ctx) => {
        const page = await mgr.resolvePage(args.page_id, ctx)
        const targetId = page.targetId
        await mgr.send('Target.closeTarget', { targetId }, undefined, { signal: ctx.signal })
        mgr.pages.delete(targetId)
        mgr.sessionToTarget.delete(page.sessionId)
        if (mgr.activeTargetId === targetId) mgr.activeTargetId = mgr.pages.keys().next().value || null
        return okJson({ ok: true, closed_page_id: targetId, active_page_id: mgr.activeTargetId })
      }),
    browserTool('browser_navigate', 'browser_act',
      'Navigate the active (or specified) page to a URL, back, forward, or reload.',
      objSchema({
        type: { type: 'string', enum: ['url', 'back', 'forward', 'reload'] },
        url: { type: 'string' }, page_id: pPageId, include_snapshot: pIncludeSnapshot,
      }), args => `Navigate browser (${args?.type || 'url'}${args?.url ? ': ' + args.url : ''})`, {}, async (args, ctx) => {
        const navType = args.type || 'url'
        let safeUrl = null
        if (navType === 'url') {
          if (!args.url) throw new ToolError('invalid_arguments', 'url is required when type is "url".')
          safeUrl = checkNavigationUrl(args.url, navOpts(ctx))
        }
        const page = await openPage(args.page_id, ctx)
        mgr.activeCtx = ctx
        const loadWait = mgr.waitForNavigationSettle(page, 'load', 10_000, ctx.signal)
        loadWait.catch(() => {})
        if (navType === 'url') {
          const navRes = await pageSend(page, ctx, 'Page.navigate', { url: safeUrl })
          if (navRes.errorText) throw new ToolError('navigation_failed', `Navigation failed: ${navRes.errorText}`)
          await loadWait
        } else if (navType === 'reload') {
          await pageSend(page, ctx, 'Page.reload', {})
          await loadWait
        } else if (navType === 'back' || navType === 'forward') {
          const hist = await pageSend(page, ctx, 'Page.getNavigationHistory', {})
          const entry = hist.entries?.[hist.currentIndex + (navType === 'back' ? -1 : 1)]
          if (!entry) throw new ToolError('no_history_entry', `Cannot navigate ${navType}: no history entry available.`)
          await pageSend(page, ctx, 'Page.navigateToHistoryEntry', { entryId: entry.id })
          await loadWait
        }
        mgr.invalidatePage(page)
        if (page.activeDialog) {
          return okJson({
            ok: true, page_id: page.targetId, url: page.url,
            dialog_open: true, dialog: page.activeDialog,
            hint: 'A JavaScript dialog opened during navigation; call browser_handle_dialog.',
          })
        }
        const meta = await mgr.getPageMetadata(page, ctx.signal)
        const payload = { ok: true, page_id: page.targetId, url: meta.url, title: meta.title }
        if (args.include_snapshot) payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        return okJson(payload)
      }),
    browserTool('browser_snapshot', 'browser_read',
      'Capture a structured accessibility/DOM snapshot with generation-tagged element uids, or paginate a cached snapshot_id.',
      objSchema({
        page_id: pPageId,
        filter: { type: 'string', enum: ['all', 'interactive'] },
        scope: { type: 'string', enum: ['viewport', 'full'] },
        snapshot_id: { type: 'string' },
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
      }), args => `Snapshot browser page (${args?.filter || 'all'}/${args?.scope || 'full'})`, { readOnly: true }, async (args, ctx) => {
        const page = await openPage(args.page_id, ctx)
        if (args.snapshot_id) {
          const cached = page.snapshots.get(args.snapshot_id)
          if (!cached) {
            throw new ToolError('stale_snapshot',
              `Cached snapshot "${args.snapshot_id}" was not found.`,
              'Call browser_snapshot without snapshot_id to capture a fresh snapshot.')
          }
          return okJson(formatSnapshotSlice(cached, args.start_line ?? 1, args.end_line ?? null))
        }
        return okJson(await mgr.buildSnapshot(page, {
          filter: args.filter || 'all', scope: args.scope || 'full',
          startLine: args.start_line ?? 1, endLine: args.end_line ?? null,
          signal: ctx.signal,
        }))
      }),
    browserTool('browser_find', 'browser_read',
      'Find elements on the page by text, ARIA role, CSS selector, or ReDoS-safe regex pattern.',
      objSchema({
        by: { type: 'string', enum: ['text', 'role', 'selector', 'pattern'] },
        query: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        page_id: pPageId,
      }, ['by', 'query']), args => `Find browser elements by ${args?.by}: ${args?.query}`, { readOnly: true }, async (args, ctx) => {
        const limit = args.limit ?? 20
        let compiledPattern = null
        if (args.by === 'pattern') {
          try {
            compiledPattern = validateSafePattern(args.query)
          } catch (err) {
            throw new ToolError('invalid_pattern', err.message, 'Use a simple pattern (<=200 chars, no quantified groups, lookarounds, {n,m}, or backreferences).')
          }
        }
        const page = await openPage(args.page_id, ctx)
        if (page.uidMap.size === 0) await mgr.buildSnapshot(page, { signal: ctx.signal })
        const matches = []
        if (args.by === 'selector') {
          const { root } = await pageSend(page, ctx, 'DOM.getDocument', { depth: 0 })
          const { nodeIds = [] } = await pageSend(page, ctx, 'DOM.querySelectorAll', {
            nodeId: root.nodeId, selector: args.query,
          })
          const byBackend = new Map()
          for (const entry of page.uidMap.values()) {
            if (entry.backendNodeId != null) byBackend.set(entry.backendNodeId, entry)
          }
          for (const nodeId of nodeIds.slice(0, limit)) {
            const { node } = await pageSend(page, ctx, 'DOM.describeNode', { nodeId })
            const snapEntry = byBackend.get(node.backendNodeId)
            if (snapEntry) {
              matches.push({ uid: snapEntry.uid, role: snapEntry.role, name: snapEntry.name, line: snapEntry.line })
            } else {
              matches.push({
                uid: null, tag: String(node.localName || node.nodeName || '').toLowerCase(),
                backend_node_id: node.backendNodeId,
              })
            }
          }
        } else {
          const by = args.by
          const needle = by === 'pattern' ? '' : args.query.toLowerCase()
          const nulFreeNeedle = by !== 'text' || !needle.includes('\0')
          for (const entry of page.uidMap.values()) {
            let hit = false
            if (by === 'text') {
              hit = nulFreeNeedle
                ? entry.searchLower.includes(needle)
                : entry.name.toLowerCase().includes(needle)
                  || (entry.value && entry.value.toLowerCase().includes(needle))
                  || entry.line.toLowerCase().includes(needle)
            } else if (by === 'role') {
              hit = entry.role.includes(needle)
            } else {
              hit = compiledPattern.test(entry.name) || compiledPattern.test(entry.line)
            }
            if (!hit) continue
            matches.push({
              uid: entry.uid, role: entry.role, name: entry.name,
              ...(entry.value ? { value: entry.value } : {}),
              ...(entry.href ? { href: entry.href } : {}),
              line: entry.line,
            })
            if (matches.length >= limit) break
          }
        }
        return okJson({
          ok: true, page_id: page.targetId, generation: page.generation,
          by: args.by, query: args.query, count: matches.length, matches,
        })
      }),
    browserTool('browser_click', 'browser_act',
      'Scroll an element into view and perform a trusted mouse click (or double-click) by snapshot uid.',
      objSchema({
        uid: pUid, double_click: { type: 'boolean' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        page_id: pPageId, include_snapshot: pIncludeSnapshot,
      }, ['uid']), args => `${args?.double_click ? 'Double-click' : 'Click'} element ${args?.uid || ''}`, {}, async (args, ctx) => {
        const page = await openPage(args.page_id, ctx)
        const entry = mgr.resolveUid(page, args.uid)
        const point = await resolveElementCenter(mgr, page, entry.backendNodeId, ctx.signal)
        const button = args.button || 'left', buttonsMask = button === 'right' ? 2 : button === 'middle' ? 4 : 1
        const clickCount = args.double_click ? 2 : 1
        const sendMouse = (type, extra) => mgr.send('Input.dispatchMouseEvent', {
          type, x: point.x, y: point.y, button: type === 'mouseMoved' ? 'none' : button, ...extra,
        }, page.sessionId, { signal: ctx.signal })
        let openedDialog = null
        try {
          await sendMouse('mouseMoved', { buttons: 0 })
          for (let c = 1; c <= clickCount; c++) {
            await sendMouse('mousePressed', { buttons: buttonsMask, clickCount: c })
            await sendMouse('mouseReleased', { button, buttons: 0, clickCount: c })
          }
        } catch (err) {
          if (err instanceof DialogOpenError) openedDialog = err.dialog
          else throw err
        }
        await sleep(60, ctx.signal).catch(() => {})
        mgr.invalidatePage(page)
        const dialog = openedDialog || page.activeDialog
        if (dialog) {
          return okJson({
            ok: true, page_id: page.targetId, clicked: args.uid, point,
            dialog_open: true, dialog,
            hint: 'Clicking this element opened a JavaScript dialog; call browser_handle_dialog to respond.',
          })
        }
        const payload = {
          ok: true, page_id: page.targetId, clicked: args.uid, point,
          double_click: Boolean(args.double_click),
        }
        if (args.include_snapshot) payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        return okJson(payload)
      }),
    browserTool('browser_fill', 'browser_act',
      'Fill an input, textarea, select, checkbox, radio, or contenteditable element by snapshot uid.',
      objSchema({ uid: pUid, value: pValue, page_id: pPageId, include_snapshot: pIncludeSnapshot }, ['uid', 'value']),
      args => `Fill element ${args?.uid || ''}`, {}, async (args, ctx) => {
        const page = await openPage(args.page_id, ctx)
        const entry = mgr.resolveUid(page, args.uid)
        const filled = await fillSingleElement(mgr, page, entry, args.value, ctx.signal)
        mgr.invalidatePage(page)
        const payload = { ok: true, page_id: page.targetId, uid: args.uid, result: filled }
        if (args.include_snapshot && !page.activeDialog) payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        return okJson(payload)
      }),
    browserTool('browser_fill_form', 'browser_act',
      'Batch-fill multiple form fields using uids from the same snapshot before invalidating once.',
      objSchema({
        fields: { type: 'array', minItems: 1, maxItems: 50, items: pField },
        page_id: pPageId, include_snapshot: pIncludeSnapshot,
      }, ['fields']), args => `Fill ${args?.fields?.length || 0} form fields`, {}, async (args, ctx) => {
        const page = await openPage(args.page_id, ctx)
        const resolved = args.fields.map(field => ({ entry: mgr.resolveUid(page, field.uid), value: field.value }))
        const results = []
        for (const item of resolved) {
          const out = await fillSingleElement(mgr, page, item.entry, item.value, ctx.signal)
          results.push({ uid: item.entry.uid, ...out })
        }
        mgr.invalidatePage(page)
        const payload = { ok: true, page_id: page.targetId, filled: results }
        if (args.include_snapshot && !page.activeDialog) payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        return okJson(payload)
      }),
    browserTool('browser_scroll', 'browser_act',
      'Scroll an element into view by uid, or scroll the page in a direction by page, half, or end.',
      objSchema({
        uid: pUid, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'string', enum: ['page', 'half', 'end'] },
        page_id: pPageId, include_snapshot: pIncludeSnapshot,
      }), args => args?.uid ? `Scroll element ${args.uid} into view` : `Scroll page ${args?.direction || 'down'}`, {}, async (args, ctx) => {
        if (!args.uid && !args.direction) {
          throw new ToolError('invalid_arguments', 'Provide either uid or direction to browser_scroll.')
        }
        const page = await openPage(args.page_id, ctx)
        if (args.uid) {
          const entry = mgr.resolveUid(page, args.uid)
          await pageSend(page, ctx, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backendNodeId })
        } else {
          const direction = args.direction, amount = args.amount || 'page'
          await pageSend(page, ctx, 'Runtime.evaluate', {
            expression: `((dir, amt) => {
              const h = window.innerHeight || 800;
              const w = window.innerWidth || 1280;
              const docH = document.documentElement?.scrollHeight || document.body?.scrollHeight || h;
              const docW = document.documentElement?.scrollWidth || document.body?.scrollWidth || w;
              if (amt === 'end') {
                if (dir === 'down') window.scrollTo(window.scrollX, docH);
                else if (dir === 'up') window.scrollTo(window.scrollX, 0);
                else if (dir === 'right') window.scrollTo(docW, window.scrollY);
                else if (dir === 'left') window.scrollTo(0, window.scrollY);
                return;
              }
              const factor = amt === 'half' ? 0.5 : 0.9;
              const dy = dir === 'down' ? Math.round(h * factor) : dir === 'up' ? -Math.round(h * factor) : 0;
              const dx = dir === 'right' ? Math.round(w * factor) : dir === 'left' ? -Math.round(w * factor) : 0;
              window.scrollBy(dx, dy);
            })(${JSON.stringify(direction)}, ${JSON.stringify(amount)})`,
            returnByValue: true,
          })
        }
        mgr.invalidatePage(page)
        const meta = await mgr.getPageMetadata(page, ctx.signal)
        const payload = { ok: true, page_id: page.targetId, scrollX: meta.scrollX, scrollY: meta.scrollY }
        if (args.include_snapshot) payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        return okJson(payload)
      }),
    browserTool('browser_wait_for', 'browser_read',
      'Wait up to 12000ms for specified text to appear on the page.',
      objSchema({
        text: { type: 'string', minLength: 1 },
        timeout_ms: { type: 'integer', minimum: 50, maximum: 60000 },
        page_id: pPageId,
      }, ['text']), args => `Wait for text ${JSON.stringify(args?.text || '')}`, { readOnly: true }, async (args, ctx) => {
        const page = await mgr.resolvePage(args.page_id, ctx)
        const capMs = Math.min(args.timeout_ms ?? 5000, MAX_WAIT_MS), started = Date.now(), deadline = started + capMs
        while (true) {
          if (page.activeDialog) throw new DialogOpenError(page.activeDialog)
          const res = await pageSend(page, ctx, 'Runtime.evaluate', {
            expression: `((needle) => {
              const text = (document.body && document.body.innerText) || document.documentElement?.textContent || '';
              return text.includes(needle);
            })(${JSON.stringify(args.text)})`,
            returnByValue: true,
          }, { timeoutMs: 3000 })
          if (res?.result?.value === true) {
            return okJson({
              ok: true, page_id: page.targetId, text: args.text, found: true,
              elapsed_ms: Date.now() - started,
            })
          }
          if (Date.now() >= deadline) {
            throw new ToolError('timeout',
              `Timed out after ${capMs}ms waiting for text ${JSON.stringify(args.text)}.`,
              'Inspect the current page with browser_snapshot or increase timeout_ms (up to 12000ms).')
          }
          await sleep(100, ctx.signal)
        }
      }),
    browserTool('browser_handle_dialog', 'browser_act',
      'Accept or dismiss an open JavaScript alert, confirm, or prompt dialog.',
      objSchema({
        action: { type: 'string', enum: ['accept', 'dismiss'] },
        prompt_text: { type: 'string' }, page_id: pPageId,
      }, ['action']), args => `${args?.action === 'accept' ? 'Accept' : 'Dismiss'} browser dialog`, {}, async (args, ctx) => {
        const page = await mgr.resolvePage(args.page_id, ctx)
        const priorDialog = page.activeDialog
        const params = { accept: args.action === 'accept' }
        if (args.prompt_text !== undefined) params.promptText = args.prompt_text
        try {
          await pageSend(page, ctx, 'Page.handleJavaScriptDialog', params)
        } catch (err) {
          if (!priorDialog) throw new ToolError('no_dialog_open', 'No JavaScript dialog is currently open on this page.')
          throw err
        }
        page.activeDialog = null; mgr.invalidatePage(page)
        return okJson({ ok: true, page_id: page.targetId, action: args.action, handled_dialog: priorDialog })
      }),
    browserTool('browser_screenshot', 'browser_read',
      'Capture a PNG screenshot of the browser page and return it as an image block plus page metadata.',
      objSchema({
        full_page: { type: 'boolean' }, save_path: { type: 'string' }, page_id: pPageId,
      }), args => `Capture browser screenshot${args?.full_page ? ' (full page)' : ''}`, { readOnly: true }, async (args, ctx) => {
        let resolvedPath = null
        if (args.save_path) {
          resolvedPath = resolveSavePath(args.save_path, ctx)
          if (typeof ctx?.policy?.authorize === 'function') {
            await ctx.policy.authorize({
              tool: 'browser_screenshot', category: 'browser', gate: 'fs_write',
              readOnly: false, destructive: true,
              summary: `Save browser screenshot to ${args.save_path}`,
              details: { save_path: args.save_path },
            }, { signal: ctx?.signal })
          }
        }
        const page = await openPage(args.page_id, ctx)
        const meta = await mgr.getPageMetadata(page, ctx.signal)
        const captureParams = { format: 'png', fromSurface: true }
        if (args.full_page) captureParams.captureBeyondViewport = true
        const { data } = await pageSend(page, ctx, 'Page.captureScreenshot', captureParams)
        const buffer = Buffer.from(data, 'base64')
        if (resolvedPath) { await mkdir(dirname(resolvedPath), { recursive: true }); await writeFile(resolvedPath, buffer) }
        return okJson(
          {
            ok: true, page_id: page.targetId, url: meta.url, title: meta.title,
            bytes: buffer.length,
            ...(resolvedPath ? { save_path: resolvedPath } : {}),
          },
          [{
            type: 'image', mimeType: 'image/png', data: buffer,
            ...(resolvedPath ? { path: resolvedPath } : {}),
            label: meta.title || meta.url || 'Browser screenshot',
          }]
        )
      }),
    browserTool('browser_evaluate_script', 'browser_script',
      'Evaluate JavaScript in the active page context (disabled unless allowScript: true).',
      objSchema({
        expression: { type: 'string', minLength: 1 },
        await_promise: { type: 'boolean' }, page_id: pPageId,
      }, ['expression']), () => 'Evaluate JavaScript in browser page', { destructive: true }, async (args, ctx) => {
        if (!options.allowScript) {
          throw new ToolError('script_disabled',
            'browser_evaluate_script is disabled by default for security.',
            'Enable allowScript: true in createBrowserTools() if arbitrary page JavaScript evaluation is required.')
        }
        const page = await openPage(args.page_id, ctx)
        const res = await pageSend(page, ctx, 'Runtime.evaluate', {
          expression: args.expression, returnByValue: true, awaitPromise: Boolean(args.await_promise),
        })
        if (res.exceptionDetails) {
          throw new ToolError('script_exception',
            res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JavaScript evaluation threw an exception.')
        }
        return okJson({ ok: true, page_id: page.targetId, value: res?.result?.value ?? null })
      }),
  ]

  function probe() {
    const binaryPath = options.executablePath || findChromeBinary()
    return {
      available: Boolean(options.cdpUrl || binaryPath),
      mode: options.cdpUrl ? 'cdp_attach' : 'managed_launch',
      binaryPath: binaryPath || null,
      cdpUrl: options.cdpUrl || null,
      headless: options.headless,
      allowScript: options.allowScript,
      allowLoopback: options.allowLoopback,
      running: mgr.connected,
      toolCount: tools.length,
    }
  }
  async function close() { await mgr.close() }

  return { tools, probe, close }
}
