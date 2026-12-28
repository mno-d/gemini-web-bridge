// Cross-platform Desktop GUI & Accessibility Computer Use tool suite.
// Uses only Node.js built-ins and ./schema.mjs, with clean OS driver dependency injection.
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { validateToolArguments } from './schema.mjs'
const MAX_WAIT_SECONDS = 30
const MACOS_DOWNSCALE_MAX_DIM = 1568
const NON_ASCII_RE = /[^\x20-\x7e]/
const BLOCKED_ENV_RE = /^(GEMINI_WEB_|GWB_|DYLD_|LD_)/i
const isWaylandEnv = env => Boolean(env?.WAYLAND_DISPLAY || env?.XDG_SESSION_TYPE === 'wayland')
const hasLinuxTool = (name, env) => Boolean(whichBinary(name, env, 'linux'))
const findPowerShell = env => whichBinary('powershell.exe', env, 'win32') || whichBinary('pwsh.exe', env, 'win32')
// --- Shared Result & Error Helpers ---
const okJson = (value, extraContent = []) => ({ isError: false, content: [{ type: 'json', value }, ...extraContent] })
function errResult(error_code, error, hint, extra = {}) {
  const value = { ok: false, error_code, error: String(error), ...(hint ? { hint } : {}), ...extra }
  return { isError: true, content: [{ type: 'json', value }] }
}
class ComputerError extends Error {
  constructor(code, message, hint = '', extra = {}) {
    super(message)
    this.code = code
    this.hint = hint
    this.extra = extra
  }
}
// --- Policy & Execution Helpers ---
function sanitizeChildEnv(overrides = {}, baseEnv = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || BLOCKED_ENV_RE.test(key) || key === 'OPENAI_API_KEY' || key === 'NODE_OPTIONS') continue
    out[key] = value
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === undefined) delete out[key]
    else out[key] = String(value)
  }
  return out
}
const getChildEnv = (ctx, overrides = {}) =>
  typeof ctx?.policy?.childEnv === 'function' ? ctx.policy.childEnv(overrides) : sanitizeChildEnv(overrides)
function resolveSavePath(savePath, ctx) {
  if (typeof savePath !== 'string' || !savePath.trim() || savePath.includes('\0')) {
    throw new ComputerError('invalid_path', 'Invalid save_path value.', 'Provide a valid file path without null bytes.')
  }
  if (typeof ctx?.policy?.resolvePath === 'function') {
    try {
      const resolved = ctx.policy.resolvePath(savePath, { write: true })
      if (typeof resolved === 'string') return resolved
      if (resolved && typeof resolved.path === 'string') return resolved.path
      throw new Error('Policy rejected save_path')
    } catch (err) {
      throw new ComputerError('path_blocked', err.message || 'save_path blocked by policy.')
    }
  }
  return resolve(savePath)
}
function execBinary(command, args, { env, input, timeoutMs = 15_000, signal, encoding = 'utf8' } = {}) {
  return new Promise((resolveExec, rejectExec) => {
    const child = execFile(
      command, args,
      { env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, signal, encoding },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message || '').toString().trim()
          rejectExec(new ComputerError('command_failed', `${command} failed: ${detail}`, '', { exitCode: err.code }))
          return
        }
        resolveExec({ stdout, stderr })
      }
    )
    if (input !== undefined && child.stdin) child.stdin.end(input)
  })
}
function sleep(ms, signal) {
  return new Promise((resolveWait, rejectWait) => {
    if (signal?.aborted) {
      rejectWait(new ComputerError('aborted', 'Wait aborted.'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      rejectWait(new ComputerError('aborted', 'Wait aborted.'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveWait()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
function isFile(path) {
  try {
    return existsSync(path) && statSync(path).isFile()
  } catch {
    return false
  }
}
function whichBinary(name, env = process.env, platform = process.platform) {
  if (name.includes('/') || name.includes('\\')) return isFile(name) ? name : null
  const sep = platform === 'win32' ? ';' : ':'
  const dirs = (env?.PATH || env?.Path || '').split(sep).filter(Boolean)
  const exts = platform === 'win32' ? (env?.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, ext && !name.toLowerCase().endsWith(ext.toLowerCase()) ? name + ext : name)
      if (isFile(candidate)) return candidate
    }
  }
  return null
}
async function captureTempPng(runCapture) {
  const tempDir = mkdtempSync(join(tmpdir(), 'gwb-cap-'))
  const filePath = join(tempDir, 'screen.png')
  try {
    await runCapture(filePath)
    return await readFile(filePath)
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
}
// --- Exported Pure Helpers ---
/**
 * Map normalized 0..999 coordinates to logical display bounds { x, y, width, height }.
 * Supports Retina logical coordinates and negative multi-monitor origin offsets.
 */
export function mapNormalizedPoint(x, y, bounds) {
  if (!(typeof x === 'number' && x >= 0 && x <= 999 && typeof y === 'number' && y >= 0 && y <= 999)) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new RangeError('Normalized coordinates x and y must be finite numbers in 0..999')
    }
    throw new RangeError(`Normalized coordinates (${x}, ${y}) are out of range 0..999`)
  }
  if (!bounds || typeof bounds !== 'object') {
    throw new RangeError('Display bounds must be an object with width and height')
  }
  const { x: originX = 0, y: originY = 0, width, height } = bounds
  if (
    !Number.isFinite(originX) || !Number.isFinite(originY) ||
    !Number.isFinite(width) || width <= 0 ||
    !Number.isFinite(height) || height <= 0
  ) {
    throw new RangeError('Display bounds must contain finite origin (x, y) and positive width, height')
  }
  const px = originX + Math.round((x / 999) * (width - 1))
  const py = originY + Math.round((y / 999) * (height - 1))
  const maxX = originX + width - 1
  const maxY = originY + height - 1
  return {
    x: px > maxX ? maxX : px < originX ? originX : px,
    y: py > maxY ? maxY : py < originY ? originY : py,
  }
}
// --- KeySym Lookup Tables ---
// [name, canonical, darwinKeyCode, darwinModifierFlag, win32Vk, linuxKeysym, linuxKeyCode, isModifier?, char?]
const SPECIAL_KEY_ROWS = [
  ['return', 'Return', 36, '', 0x0d, 'Return', 28],
  ['backspace', 'BackSpace', 51, '', 0x08, 'BackSpace', 14],
  ['delete', 'Delete', 117, '', 0x2e, 'Delete', 111],
  ['escape', 'Escape', 53, '', 0x1b, 'Escape', 1],
  ['tab', 'Tab', 48, '', 0x09, 'Tab', 15],
  ['space', 'space', 49, '', 0x20, 'space', 57, false, ' '],
  ['control_l', 'Control_L', 59, 'control', 0xa2, 'Control_L', 29, true],
  ['control_r', 'Control_R', 62, 'control', 0xa3, 'Control_R', 97, true],
  ['alt_l', 'Alt_L', 58, 'alternate', 0xa4, 'Alt_L', 56, true],
  ['alt_r', 'Alt_R', 61, 'alternate', 0xa5, 'Alt_R', 100, true],
  ['shift_l', 'Shift_L', 56, 'shift', 0xa0, 'Shift_L', 42, true],
  ['shift_r', 'Shift_R', 60, 'shift', 0xa1, 'Shift_R', 54, true],
  ['super_l', 'Super_L', 55, 'command', 0x5b, 'Super_L', 125, true],
  ['super_r', 'Super_R', 54, 'command', 0x5c, 'Super_R', 126, true],
  ['left', 'Left', 123, '', 0x25, 'Left', 105],
  ['right', 'Right', 124, '', 0x27, 'Right', 106],
  ['down', 'Down', 125, '', 0x28, 'Down', 108],
  ['up', 'Up', 126, '', 0x26, 'Up', 103],
  ['home', 'Home', 115, '', 0x24, 'Home', 102],
  ['end', 'End', 119, '', 0x23, 'End', 107],
  ['page_up', 'Page_Up', 116, '', 0x21, 'Page_Up', 104],
  ['page_down', 'Page_Down', 121, '', 0x22, 'Page_Down', 109],
  ['insert', 'Insert', 114, '', 0x2d, 'Insert', 110],
  ['f1', 'F1', 122, '', 0x70, 'F1', 59],
  ['f2', 'F2', 120, '', 0x71, 'F2', 60],
  ['f3', 'F3', 99, '', 0x72, 'F3', 61],
  ['f4', 'F4', 118, '', 0x73, 'F4', 62],
  ['f5', 'F5', 96, '', 0x74, 'F5', 63],
  ['f6', 'F6', 97, '', 0x75, 'F6', 64],
  ['f7', 'F7', 98, '', 0x76, 'F7', 65],
  ['f8', 'F8', 100, '', 0x77, 'F8', 66],
  ['f9', 'F9', 101, '', 0x78, 'F9', 67],
  ['f10', 'F10', 109, '', 0x79, 'F10', 68],
  ['f11', 'F11', 103, '', 0x7a, 'F11', 87],
  ['f12', 'F12', 111, '', 0x7b, 'F12', 88],
]
const KEY_ALIASES = {
  enter: 'return', kp_enter: 'return', del: 'delete', esc: 'escape',
  ctrl: 'control_l', control: 'control_l', alt: 'alt_l', option: 'alt_l',
  shift: 'shift_l', super: 'super_l', command: 'super_l', cmd: 'super_l',
  meta: 'super_l', meta_l: 'super_l', meta_r: 'super_r', win: 'super_l',
  arrowleft: 'left', arrowright: 'right', arrowdown: 'down', arrowup: 'up',
  pageup: 'page_up', pagedown: 'page_down',
}
// macOS US ANSI keycodes for single ASCII characters
const DARWIN_CHAR_KEYCODES = {
  ' ': 49, a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13,
  e: 14, r: 15, y: 16, t: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, '=': 24,
  9: 25, 7: 26, '-': 27, 8: 28, 0: 29, ']': 30, o: 31, u: 32, '[': 33, i: 34,
  p: 35, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45,
  m: 46, '.': 47, '`': 50,
}
const DARWIN_SHIFTED_SYMBOLS = {
  '~': 50, '!': 18, '@': 19, '#': 20, '$': 21, '%': 23, '^': 22, '&': 26, '*': 28,
  '(': 25, ')': 29, '_': 27, '+': 24, '{': 33, '}': 30, '|': 42, ':': 41, '"': 39,
  '<': 43, '>': 47, '?': 44,
}
const WIN32_SYMBOL_VKS = {
  ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0,
  '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
}
const LINUX_CHAR_KEYCODES = {
  1: 2, 2: 3, 3: 4, 4: 5, 5: 6, 6: 7, 7: 8, 8: 9, 9: 10, 0: 11, '-': 12, '=': 13,
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25, '[': 26, ']': 27,
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38, ';': 39, "'": 40, '`': 41,
  '\\': 43, z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50, ',': 51, '.': 52, '/': 53,
}
const LINUX_SYMBOL_KEYSYMS = {
  '-': 'minus', '=': 'equal', '[': 'bracketleft', ']': 'bracketright', '\\': 'backslash',
  ';': 'semicolon', "'": 'apostrophe', ',': 'comma', '.': 'period', '/': 'slash', '`': 'grave',
}
const PLATFORMS = ['darwin', 'win32', 'linux']
const KEY_MAPS = { darwin: new Map(), win32: new Map(), linux: new Map() }
const CHAR_TABLES = { darwin: [], win32: [], linux: [] }
for (const [name, canonical, keyCode, flag, vk, keysym, linuxKeyCode, isModifier = false, char] of SPECIAL_KEY_ROWS) {
  const base = { canonical, isModifier }
  KEY_MAPS.darwin.set(name, {
    ...base, platform: 'darwin', keyCode,
    ...(flag ? { modifierFlag: flag } : {}),
    ...(char !== undefined ? { char } : {}),
  })
  KEY_MAPS.win32.set(name, { ...base, platform: 'win32', vk, ...(char !== undefined ? { char } : {}) })
  KEY_MAPS.linux.set(name, { ...base, platform: 'linux', keysym, linuxKeyCode })
}
for (const [alias, target] of Object.entries(KEY_ALIASES)) {
  for (const platform of PLATFORMS) KEY_MAPS[platform].set(alias, KEY_MAPS[platform].get(target))
}
for (const [ch, keyCode] of Object.entries(DARWIN_CHAR_KEYCODES)) {
  if (ch === ' ') continue
  const isLetter = ch >= 'a' && ch <= 'z'
  const vk = isLetter ? ch.toUpperCase().charCodeAt(0) : ch >= '0' && ch <= '9' ? ch.charCodeAt(0) : WIN32_SYMBOL_VKS[ch]
  const keysym = LINUX_SYMBOL_KEYSYMS[ch] || ch
  const linuxKeyCode = LINUX_CHAR_KEYCODES[ch]
  const code = ch.charCodeAt(0)
  CHAR_TABLES.darwin[code] = { canonical: ch, isModifier: false, platform: 'darwin', keyCode, char: ch }
  CHAR_TABLES.win32[code] = { canonical: ch, isModifier: false, platform: 'win32', vk, char: ch }
  CHAR_TABLES.linux[code] = { canonical: ch, isModifier: false, platform: 'linux', keysym, linuxKeyCode, char: ch }
  if (isLetter) {
    const upper = ch.toUpperCase()
    const upperCode = upper.charCodeAt(0)
    CHAR_TABLES.darwin[upperCode] = { canonical: upper, isModifier: false, platform: 'darwin', keyCode, char: upper, shift: true }
    CHAR_TABLES.win32[upperCode] = { canonical: upper, isModifier: false, platform: 'win32', vk, char: upper, shift: true }
    CHAR_TABLES.linux[upperCode] = { canonical: upper, isModifier: false, platform: 'linux', keysym: upper, linuxKeyCode, char: upper, shift: true }
  }
}
function cloneDarwin(t) {
  const out = { canonical: t.canonical, isModifier: t.isModifier, platform: 'darwin', keyCode: t.keyCode }
  if (t.modifierFlag !== undefined) out.modifierFlag = t.modifierFlag
  if (t.char !== undefined) out.char = t.char
  if (t.shift) out.shift = true
  return out
}
function cloneWin32(t) {
  const out = { canonical: t.canonical, isModifier: t.isModifier, platform: 'win32', vk: t.vk }
  if (t.char !== undefined) out.char = t.char
  if (t.shift) out.shift = true
  return out
}
function cloneLinux(t) {
  const out = { canonical: t.canonical, isModifier: t.isModifier, platform: 'linux', keysym: t.keysym, linuxKeyCode: t.linuxKeyCode }
  if (t.char !== undefined) out.char = t.char
  if (t.shift) out.shift = true
  return out
}
/**
 * Resolve a case-insensitive X KeySym or single ASCII character into an OS-specific key descriptor.
 */
export function resolveKeySym(key, platform = process.platform) {
  if (typeof key !== 'string') throw new Error('Key must be a non-empty string')
  const raw = key.trim()
  if (!raw) throw new Error('Key must be a non-empty string')
  if (platform === 'darwin') {
    const found = (raw.length === 1 && CHAR_TABLES.darwin[raw.charCodeAt(0)]) || KEY_MAPS.darwin.get(raw.toLowerCase())
    if (!found) throw new Error(`Unsupported or unknown key name: "${key}"`)
    return cloneDarwin(found)
  }
  if (platform === 'win32') {
    const found = (raw.length === 1 && CHAR_TABLES.win32[raw.charCodeAt(0)]) || KEY_MAPS.win32.get(raw.toLowerCase())
    if (!found) throw new Error(`Unsupported or unknown key name: "${key}"`)
    return cloneWin32(found)
  }
  const found = (raw.length === 1 && CHAR_TABLES.linux[raw.charCodeAt(0)]) || KEY_MAPS.linux.get(raw.toLowerCase())
  if (!found) throw new Error(`Unsupported or unknown key name: "${key}"`)
  return cloneLinux(found)
}
/**
 * Non-destructive capability probe across macOS, Windows, and Linux.
 * Never triggers macOS TCC permission popups (uses CGPreflightScreenCaptureAccess & AXIsProcessTrusted).
 */
export async function probeComputerCapabilities({
  platform = process.platform,
  env = process.env,
  runProbe = null,
  fast = false,
} = {}) {
  if (platform === 'darwin') {
    const tools = {
      screencapture: existsSync('/usr/sbin/screencapture'), osascript: existsSync('/usr/bin/osascript'),
      sips: existsSync('/usr/bin/sips'), pbcopy: existsSync('/usr/bin/pbcopy'),
      pbpaste: existsSync('/usr/bin/pbpaste'), open: existsSync('/usr/bin/open'),
    }
    if (fast) {
      return { platform: 'darwin', fast: true, available: tools.screencapture && tools.osascript, tools, permissions: null, missingPermissions: [] }
    }
    let permissions = { screenRecording: false, accessibility: false }
    let probeError = null
    const jxaPreflight = [
      'ObjC.import("CoreGraphics");',
      'ObjC.import("ApplicationServices");',
      'JSON.stringify({',
      '  screenRecording: Boolean($.CGPreflightScreenCaptureAccess()),',
      '  accessibility: Boolean($.AXIsProcessTrusted())',
      '});',
    ].join('\n')
    try {
      const rawOut = typeof runProbe === 'function'
        ? await runProbe('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxaPreflight])
        : (await execBinary('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxaPreflight], {
          env: sanitizeChildEnv({}, env),
          timeoutMs: 5000,
        })).stdout
      const parsed = typeof rawOut === 'string' ? JSON.parse(rawOut.trim()) : rawOut
      permissions = { screenRecording: Boolean(parsed?.screenRecording), accessibility: Boolean(parsed?.accessibility) }
    } catch (err) {
      probeError = err.message || String(err)
    }
    const missingPermissions = []
    if (!permissions.screenRecording) missingPermissions.push('screen_recording')
    if (!permissions.accessibility) missingPermissions.push('accessibility')
    return {
      platform: 'darwin',
      fast: false,
      available: tools.screencapture && tools.osascript && missingPermissions.length === 0,
      tools,
      permissions,
      missingPermissions,
      ...(probeError ? { probeError } : {}),
    }
  }
  if (platform === 'win32') {
    const powershell = findPowerShell(env)
    return {
      platform: 'win32',
      fast: Boolean(fast),
      available: Boolean(powershell),
      tools: { powershell: Boolean(powershell), powershellPath: powershell },
    }
  }
  const isWayland = isWaylandEnv(env)
  const isX11 = !isWayland && Boolean(env?.DISPLAY)
  const sessionType = isWayland ? 'wayland' : isX11 ? 'x11' : 'headless'
  const tools = {}
  for (const [key, binary] of [
    ['grim', 'grim'], ['ydotool', 'ydotool'], ['wtype', 'wtype'], ['wlCopy', 'wl-copy'],
    ['wlPaste', 'wl-paste'], ['scrot', 'scrot'], ['gnomeScreenshot', 'gnome-screenshot'],
    ['import', 'import'], ['xdotool', 'xdotool'], ['xclip', 'xclip'], ['xsel', 'xsel'],
    ['xrandr', 'xrandr'], ['xdpyinfo', 'xdpyinfo'], ['gtkLaunch', 'gtk-launch'], ['xdgOpen', 'xdg-open'],
  ]) {
    tools[key] = hasLinuxTool(binary, env)
  }
  const canScreenshot = isWayland ? tools.grim : (tools.scrot || tools.gnomeScreenshot || tools.import)
  const canInput = isWayland ? (tools.ydotool || tools.wtype) : tools.xdotool
  return {
    platform: 'linux',
    sessionType,
    fast: Boolean(fast),
    available: sessionType !== 'headless' && (canScreenshot || canInput),
    tools,
  }
}
// --- OS Drivers ---
function createMacOSDriver() {
  const TCC_CHECKS = {
    screenRecording: [
      'CoreGraphics', 'CGPreflightScreenCaptureAccess', 'tcc_screen_recording_denied',
      'macOS Screen Recording permission is not granted for this process.',
      'Grant Screen Recording permission in System Settings > Privacy & Security > Screen Recording and restart the host app.',
    ],
    accessibility: [
      'ApplicationServices', 'AXIsProcessTrusted', 'tcc_accessibility_denied',
      'macOS Accessibility permission is not granted for this process.',
      'Grant Accessibility permission in System Settings > Privacy & Security > Accessibility and restart the host app.',
    ],
  }
  const execMac = (ctx, command, args, timeoutMs = 15_000, extra = {}) =>
    execBinary(command, args, { env: getChildEnv(ctx), signal: ctx?.signal, timeoutMs, ...extra })
  const runJxa = (script, payload, ctx, timeoutMs = 15_000) =>
    execMac(ctx, '/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, JSON.stringify(payload ?? {})], timeoutMs)
      .then(({ stdout }) => stdout.trim())
  async function requireTcc(kind, ctx) {
    const [api, check, code, message, hint] = TCC_CHECKS[kind]
    const out = await runJxa(
      `function run() { ObjC.import("${api}"); return JSON.stringify({ ok: Boolean($.${check}()) }); }`,
      {}, ctx, 5000
    )
    if (!JSON.parse(out || '{}').ok) throw new ComputerError(code, message, hint)
  }
  async function getScreenBounds(ctx) {
    const out = await runJxa(
      `function run() {
        ObjC.import("CoreGraphics");
        const b = $.CGDisplayBounds($.CGMainDisplayID());
        return JSON.stringify({ x: b.origin.x, y: b.origin.y, width: b.size.width, height: b.size.height });
      }`,
      {}, ctx, 5000
    )
    return JSON.parse(out)
  }
  const clipboardGet = async ctx => (await execMac(ctx, '/usr/bin/pbpaste', [], 5000)).stdout
  const clipboardSet = async (text, ctx) => {
    await execMac(ctx, '/usr/bin/pbcopy', [], 5000, { input: String(text) })
  }
  async function postKeyCombo(keyDescs, ctx) {
    await requireTcc('accessibility', ctx)
    const script = `function run(argv) {
      ObjC.import("CoreGraphics");
      const args = JSON.parse(argv[0]);
      const flagMap = {
        command: $.kCGEventFlagMaskCommand,
        control: $.kCGEventFlagMaskControl,
        alternate: $.kCGEventFlagMaskAlternate,
        shift: $.kCGEventFlagMaskShift,
      };
      let flags = 0;
      const nonMods = [];
      const mods = [];
      for (const k of args.keys) {
        if (k.modifierFlag && flagMap[k.modifierFlag]) {
          flags |= flagMap[k.modifierFlag];
          mods.push(k);
        } else {
          if (k.shift) flags |= $.kCGEventFlagMaskShift;
          nonMods.push(k);
        }
      }
      const targets = nonMods.length > 0 ? nonMods : mods;
      for (const k of targets) {
        const down = $.CGEventCreateKeyboardEvent(null, k.keyCode, true);
        if (flags) $.CGEventSetFlags(down, flags);
        $.CGEventPost($.kCGHIDEventTap, down);
        delay(0.015);
        const up = $.CGEventCreateKeyboardEvent(null, k.keyCode, false);
        if (flags) $.CGEventSetFlags(up, flags);
        $.CGEventPost($.kCGHIDEventTap, up);
      }
      return "ok";
    }`
    await runJxa(script, { keys: keyDescs }, ctx)
  }
  return {
    platform: 'darwin',
    getScreenBounds,
    async takeScreenshot(ctx) {
      await requireTcc('screenRecording', ctx)
      const bounds = await getScreenBounds(ctx)
      const data = await captureTempPng(async filePath => {
        await execMac(ctx, '/usr/sbin/screencapture', ['-x', '-m', '-t', 'png', filePath], 10_000)
        // Best-effort downscale for token-efficient multimodal transport without altering logical bounds
        if (existsSync('/usr/bin/sips')) {
          await execMac(ctx, '/usr/bin/sips', ['-Z', String(MACOS_DOWNSCALE_MAX_DIM), filePath], 10_000).catch(() => {})
        }
      })
      return { data, mimeType: 'image/png', bounds }
    },
    async readScreen({ appName = null, maxElements = 150 } = {}, ctx) {
      await requireTcc('accessibility', ctx)
      const script = `function run(argv) {
        const args = JSON.parse(argv[0]);
        const se = Application("System Events");
        let proc = null;
        if (args.appName) {
          const matches = se.applicationProcesses.whose({ name: args.appName })();
          proc = matches.length > 0 ? matches[0] : null;
        } else {
          const front = se.applicationProcesses.whose({ frontmost: true })();
          proc = front.length > 0 ? front[0] : null;
        }
        if (!proc) return JSON.stringify({ appName: args.appName || "", windowTitle: "", elements: [], text: "" });
        const appTitle = proc.name();
        const wins = proc.windows();
        const winTitle = wins.length > 0 ? (wins[0].title() || wins[0].name() || "") : "";
        const elements = [];
        const lines = [];
        const limit = args.maxElements || 150;

        function walk(el, depth) {
          if (elements.length >= limit || depth > 5) return;
          let role = "", name = "", desc = "", val = "";
          try { role = String(el.role() || ""); } catch {}
          try { name = String(el.name() || el.title() || ""); } catch {}
          try { desc = String(el.description() || ""); } catch {}
          try {
            const rawVal = el.value();
            if (rawVal !== null && rawVal !== undefined && typeof rawVal !== "object") val = String(rawVal);
          } catch {}
          if (role || name || val) {
            elements.push({ depth, role, name, description: desc, value: val });
            const indent = "  ".repeat(depth);
            const parts = [role || "AXElement"];
            if (name) parts.push(JSON.stringify(name));
            if (val && val !== name) parts.push("value=" + JSON.stringify(val.slice(0, 120)));
            lines.push(indent + parts.join(" "));
          }
          let children = [];
          try { children = el.uiElements(); } catch {}
          for (let i = 0; i < children.length && elements.length < limit; i++) {
            walk(children[i], depth + 1);
          }
        }
        if (wins.length > 0) walk(wins[0], 0);
        return JSON.stringify({ appName: appTitle, windowTitle: winTitle, elements, text: lines.join("\\n") });
      }`
      const out = await runJxa(script, { appName, maxElements }, ctx, 15_000)
      return JSON.parse(out || '{}')
    },
    async openApp(appName, ctx) {
      if (typeof appName !== 'string' || !appName.trim() || appName.trim().startsWith('-')) {
        throw new ComputerError('invalid_arguments', 'Invalid app_name.', 'Provide an application name or bundle identifier.')
      }
      const trimmed = appName.trim()
      const isBundleId = /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+){2,}$/.test(trimmed)
      await execMac(ctx, '/usr/bin/open', [isBundleId ? '-b' : '-a', trimmed], 10_000)
      return { opened: trimmed, by: isBundleId ? 'bundle_id' : 'app_name' }
    },
    async click(point, { button = 'left', clicks = 1 } = {}, ctx) {
      await requireTcc('accessibility', ctx)
      const script = `function run(argv) {
        ObjC.import("CoreGraphics");
        const args = JSON.parse(argv[0]);
        const pt = $.CGPointMake(args.x, args.y);
        const downType = args.button === "right" ? $.kCGEventRightMouseDown : args.button === "middle" ? $.kCGEventOtherMouseDown : $.kCGEventLeftMouseDown;
        const upType = args.button === "right" ? $.kCGEventRightMouseUp : args.button === "middle" ? $.kCGEventOtherMouseUp : $.kCGEventLeftMouseUp;
        const cgBtn = args.button === "right" ? $.kCGMouseButtonRight : args.button === "middle" ? $.kCGMouseButtonCenter : $.kCGMouseButtonLeft;

        const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, cgBtn);
        $.CGEventPost($.kCGHIDEventTap, move);
        delay(0.02);

        for (let c = 1; c <= args.clicks; c++) {
          const down = $.CGEventCreateMouseEvent(null, downType, pt, cgBtn);
          $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, c);
          $.CGEventPost($.kCGHIDEventTap, down);
          delay(0.015);
          const up = $.CGEventCreateMouseEvent(null, upType, pt, cgBtn);
          $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, c);
          $.CGEventPost($.kCGHIDEventTap, up);
          if (c < args.clicks) delay(0.03);
        }
        return "ok";
      }`
      await runJxa(script, { x: point.x, y: point.y, button, clicks }, ctx)
    },
    async move(point, ctx) {
      await requireTcc('accessibility', ctx)
      const script = `function run(argv) {
        ObjC.import("CoreGraphics");
        const args = JSON.parse(argv[0]);
        const pt = $.CGPointMake(args.x, args.y);
        const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft);
        $.CGEventPost($.kCGHIDEventTap, move);
        return "ok";
      }`
      await runJxa(script, { x: point.x, y: point.y }, ctx)
    },
    async drag(start, end, ctx) {
      await requireTcc('accessibility', ctx)
      const script = `function run(argv) {
        ObjC.import("CoreGraphics");
        const args = JSON.parse(argv[0]);
        const steps = 10;
        const startPt = $.CGPointMake(args.start.x, args.start.y);
        const endPt = $.CGPointMake(args.end.x, args.end.y);

        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, startPt, $.kCGMouseButtonLeft));
        delay(0.02);
        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, startPt, $.kCGMouseButtonLeft));
        delay(0.02);

        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const x = args.start.x + (args.end.x - args.start.x) * t;
          const y = args.start.y + (args.end.y - args.start.y) * t;
          $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDragged, $.CGPointMake(x, y), $.kCGMouseButtonLeft));
          delay(0.015);
        }

        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, endPt, $.kCGMouseButtonLeft));
        return "ok";
      }`
      await runJxa(script, { start, end }, ctx)
    },
    async scroll(point, { direction = 'down', clicks = 3 } = {}, ctx) {
      await requireTcc('accessibility', ctx)
      const script = `function run(argv) {
        ObjC.import("CoreGraphics");
        const args = JSON.parse(argv[0]);
        const pt = $.CGPointMake(args.x, args.y);
        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft));
        delay(0.015);
        const dy = args.direction === "up" ? args.clicks : args.direction === "down" ? -args.clicks : 0;
        const dx = args.direction === "left" ? args.clicks : args.direction === "right" ? -args.clicks : 0;
        const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, dy, dx);
        $.CGEventPost($.kCGHIDEventTap, ev);
        return "ok";
      }`
      await runJxa(script, { x: point.x, y: point.y, direction, clicks }, ctx)
    },
    async typeText(text, { pressEnter = false } = {}, ctx) {
      await requireTcc('accessibility', ctx)
      const keystrokes = []
      let needsClipboardFallback = false
      for (const ch of text) {
        if (ch >= 'A' && ch <= 'Z') {
          keystrokes.push({ keyCode: DARWIN_CHAR_KEYCODES[ch.toLowerCase()], shift: true })
        } else if (Object.hasOwn(DARWIN_CHAR_KEYCODES, ch)) {
          keystrokes.push({ keyCode: DARWIN_CHAR_KEYCODES[ch], shift: false })
        } else if (Object.hasOwn(DARWIN_SHIFTED_SYMBOLS, ch)) {
          keystrokes.push({ keyCode: DARWIN_SHIFTED_SYMBOLS[ch], shift: true })
        } else {
          needsClipboardFallback = true
          break
        }
      }
      if (needsClipboardFallback) {
        // Clipboard-paste fallback for non-ASCII / Unicode / multiline text, restoring prior clipboard
        const previous = await clipboardGet(ctx).catch(() => null)
        try {
          await clipboardSet(text, ctx)
          await postKeyCombo([resolveKeySym('Command', 'darwin'), resolveKeySym('v', 'darwin')], ctx)
          await sleep(80, ctx?.signal)
        } finally {
          if (previous !== null) await clipboardSet(previous, ctx).catch(() => {})
        }
      } else if (keystrokes.length > 0) {
        const script = `function run(argv) {
          ObjC.import("CoreGraphics");
          const args = JSON.parse(argv[0]);
          for (const k of args.keystrokes) {
            const down = $.CGEventCreateKeyboardEvent(null, k.keyCode, true);
            if (k.shift) $.CGEventSetFlags(down, $.kCGEventFlagMaskShift);
            $.CGEventPost($.kCGHIDEventTap, down);
            const up = $.CGEventCreateKeyboardEvent(null, k.keyCode, false);
            if (k.shift) $.CGEventSetFlags(up, $.kCGEventFlagMaskShift);
            $.CGEventPost($.kCGHIDEventTap, up);
            delay(0.008);
          }
          return "ok";
        }`
        await runJxa(script, { keystrokes }, ctx)
      }
      if (pressEnter) await postKeyCombo([resolveKeySym('Return', 'darwin')], ctx)
    },
    async pressKey(keyDesc, ctx) {
      await postKeyCombo([keyDesc], ctx)
    },
    async hotkey(keyDescs, ctx) {
      await postKeyCombo(keyDescs, ctx)
    },
    clipboardGet,
    clipboardSet,
    async runAppleScript(script, ctx) {
      const { stdout } = await execMac(ctx, '/usr/bin/osascript', ['-'], 20_000, { input: String(script) })
      return { output: stdout.trim() }
    },
  }
}
const DPI_PREAMBLE = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GwbWin32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
}
"@
try { [GwbWin32]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch { [GwbWin32]::SetProcessDPIAware() | Out-Null }
$stdinText = [Console]::In.ReadToEnd()
$payload = if ($stdinText) { $stdinText | ConvertFrom-Json } else { $null }
`
const PS_SCRIPT_CACHE = new Map()
function psCommand(body) {
  const cached = PS_SCRIPT_CACHE.get(body)
  if (cached) return cached
  const encoded = Buffer.from(DPI_PREAMBLE + '\n' + body, 'utf16le').toString('base64')
  PS_SCRIPT_CACHE.set(body, encoded)
  return encoded
}
function createWindowsDriver() {
  async function runPs(body, payload, ctx, timeoutMs = 15_000) {
    const env = getChildEnv(ctx)
    const psExe = findPowerShell(env) || 'powershell.exe'
    const { stdout } = await execBinary(
      psExe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', psCommand(body)],
      { env, input: JSON.stringify(payload ?? {}), signal: ctx?.signal, timeoutMs }
    )
    return stdout.trim()
  }
  async function getScreenBounds(ctx) {
    const out = await runPs(`
Add-Type -AssemblyName System.Windows.Forms
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
@{ x = $b.X; y = $b.Y; width = $b.Width; height = $b.Height } | ConvertTo-Json -Compress
`, {}, ctx)
    return JSON.parse(out)
  }
  return {
    platform: 'win32',
    getScreenBounds,
    async takeScreenshot(ctx) {
      const bounds = await getScreenBounds(ctx)
      const data = await captureTempPng(filePath => runPs(`
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap($payload.width, $payload.height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($payload.x, $payload.y, 0, 0, $bmp.Size)
$bmp.Save($payload.filePath, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
`, { ...bounds, filePath }, ctx))
      return { data, mimeType: 'image/png', bounds }
    },
    async readScreen({ maxElements = 150 } = {}, ctx) {
      const out = await runPs(`
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::FocusedElement
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
while ($root -ne $null -and $root.Current.ControlType -ne [System.Windows.Automation.ControlType]::Window) {
  $p = $walker.GetParent($root)
  if ($p -eq $null -or $p -eq [System.Windows.Automation.AutomationElement]::RootElement) { break }
  $root = $p
}
$elements = New-Object System.Collections.ArrayList
$lines = New-Object System.Collections.ArrayList
function Walk($el, $depth) {
  if ($el -eq $null -or $elements.Count -ge $payload.maxElements -or $depth -gt 5) { return }
  $role = $el.Current.ControlType.ProgrammaticName
  $name = $el.Current.Name
  [void]$elements.Add(@{ depth = $depth; role = $role; name = $name })
  [void]$lines.Add(("  " * $depth) + $role + $(if ($name) { " " + ($name | ConvertTo-Json -Compress) } else { "" }))
  $child = $walker.GetFirstChild($el)
  while ($child -ne $null -and $elements.Count -lt $payload.maxElements) {
    Walk $child ($depth + 1)
    $child = $walker.GetNextSibling($child)
  }
}
Walk $root 0
@{ appName = ""; windowTitle = $(if ($root) { $root.Current.Name } else { "" }); elements = $elements; text = ($lines -join "\`n") } | ConvertTo-Json -Depth 4 -Compress
`, { maxElements }, ctx)
      return JSON.parse(out || '{}')
    },
    async openApp(appName, ctx) {
      await runPs('Start-Process -FilePath $payload.appName', { appName }, ctx)
      return { opened: appName }
    },
    async click(point, { button = 'left', clicks = 1 } = {}, ctx) {
      await runPs(`
$w = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(0) - 1)
$h = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(1) - 1)
$ax = [int][Math]::Round(($payload.x * 65535.0) / $w)
$ay = [int][Math]::Round(($payload.y * 65535.0) / $h)
$downFlag = if ($payload.button -eq "right") { 0x0008 } elseif ($payload.button -eq "middle") { 0x0020 } else { 0x0002 }
$upFlag = if ($payload.button -eq "right") { 0x0010 } elseif ($payload.button -eq "middle") { 0x0040 } else { 0x0004 }
$move = New-Object GwbWin32+INPUT; $move.type = 0; $move.u.mi.dx = $ax; $move.u.mi.dy = $ay; $move.u.mi.dwFlags = 0x8001
[GwbWin32]::SendInput(1, @($move), [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])) | Out-Null
for ($i = 0; $i -lt $payload.clicks; $i++) {
  $d = New-Object GwbWin32+INPUT; $d.type = 0; $d.u.mi.dwFlags = $downFlag
  $u = New-Object GwbWin32+INPUT; $u.type = 0; $u.u.mi.dwFlags = $upFlag
  [GwbWin32]::SendInput(2, @($d, $u), [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])) | Out-Null
  Start-Sleep -Milliseconds 25
}
`, { x: point.x, y: point.y, button, clicks }, ctx)
    },
    async move(point, ctx) {
      await runPs(`
$w = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(0) - 1)
$h = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(1) - 1)
$ax = [int][Math]::Round(($payload.x * 65535.0) / $w)
$ay = [int][Math]::Round(($payload.y * 65535.0) / $h)
$move = New-Object GwbWin32+INPUT; $move.type = 0; $move.u.mi.dx = $ax; $move.u.mi.dy = $ay; $move.u.mi.dwFlags = 0x8001
[GwbWin32]::SendInput(1, @($move), [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])) | Out-Null
`, { x: point.x, y: point.y }, ctx)
    },
    async drag(start, end, ctx) {
      await runPs(`
$w = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(0) - 1)
$h = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(1) - 1)
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
function AbsPt($px, $py) { return @([int][Math]::Round(($px * 65535.0) / $w), [int][Math]::Round(($py * 65535.0) / $h)) }
$sp = AbsPt $payload.start.x $payload.start.y
$m0 = New-Object GwbWin32+INPUT; $m0.type = 0; $m0.u.mi.dx = $sp[0]; $m0.u.mi.dy = $sp[1]; $m0.u.mi.dwFlags = 0x8001
$dn = New-Object GwbWin32+INPUT; $dn.type = 0; $dn.u.mi.dwFlags = 0x0002
[GwbWin32]::SendInput(2, @($m0, $dn), $sz) | Out-Null
for ($i = 1; $i -le 10; $i++) {
  $t = $i / 10.0
  $pt = AbsPt ($payload.start.x + ($payload.end.x - $payload.start.x) * $t) ($payload.start.y + ($payload.end.y - $payload.start.y) * $t)
  $mv = New-Object GwbWin32+INPUT; $mv.type = 0; $mv.u.mi.dx = $pt[0]; $mv.u.mi.dy = $pt[1]; $mv.u.mi.dwFlags = 0x8001
  [GwbWin32]::SendInput(1, @($mv), $sz) | Out-Null
  Start-Sleep -Milliseconds 15
}
$up = New-Object GwbWin32+INPUT; $up.type = 0; $up.u.mi.dwFlags = 0x0004
[GwbWin32]::SendInput(1, @($up), $sz) | Out-Null
`, { start, end }, ctx)
    },
    async scroll(point, { direction = 'down', clicks = 3 } = {}, ctx) {
      await runPs(`
$w = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(0) - 1)
$h = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(1) - 1)
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
$mv = New-Object GwbWin32+INPUT; $mv.type = 0; $mv.u.mi.dx = [int][Math]::Round(($payload.x * 65535.0) / $w); $mv.u.mi.dy = [int][Math]::Round(($payload.y * 65535.0) / $h); $mv.u.mi.dwFlags = 0x8001
$wh = New-Object GwbWin32+INPUT; $wh.type = 0
$delta = [int](120 * $payload.clicks)
if ($payload.direction -eq "up") { $wh.u.mi.dwFlags = 0x0800; $wh.u.mi.mouseData = [uint32]$delta }
elseif ($payload.direction -eq "down") { $wh.u.mi.dwFlags = 0x0800; $wh.u.mi.mouseData = [uint32][BitConverter]::ToUInt32([BitConverter]::GetBytes(-$delta), 0) }
elseif ($payload.direction -eq "right") { $wh.u.mi.dwFlags = 0x1000; $wh.u.mi.mouseData = [uint32]$delta }
else { $wh.u.mi.dwFlags = 0x1000; $wh.u.mi.mouseData = [uint32][BitConverter]::ToUInt32([BitConverter]::GetBytes(-$delta), 0) }
[GwbWin32]::SendInput(2, @($mv, $wh), $sz) | Out-Null
`, { x: point.x, y: point.y, direction, clicks }, ctx)
    },
    async typeText(text, { pressEnter = false } = {}, ctx) {
      await runPs(`
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
foreach ($ch in $payload.text.ToCharArray()) {
  $d = New-Object GwbWin32+INPUT; $d.type = 1; $d.u.ki.wScan = [uint16]$ch; $d.u.ki.dwFlags = 0x0004
  $u = New-Object GwbWin32+INPUT; $u.type = 1; $u.u.ki.wScan = [uint16]$ch; $u.u.ki.dwFlags = 0x0006
  [GwbWin32]::SendInput(2, @($d, $u), $sz) | Out-Null
}
if ($payload.pressEnter) {
  $d = New-Object GwbWin32+INPUT; $d.type = 1; $d.u.ki.wVk = 0x0D; $d.u.ki.dwFlags = 0
  $u = New-Object GwbWin32+INPUT; $u.type = 1; $u.u.ki.wVk = 0x0D; $u.u.ki.dwFlags = 2
  [GwbWin32]::SendInput(2, @($d, $u), $sz) | Out-Null
}
`, { text, pressEnter }, ctx)
    },
    async pressKey(keyDesc, ctx) {
      await runPs(`
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
$d = New-Object GwbWin32+INPUT; $d.type = 1; $d.u.ki.wVk = [uint16]$payload.vk; $d.u.ki.dwFlags = 0
$u = New-Object GwbWin32+INPUT; $u.type = 1; $u.u.ki.wVk = [uint16]$payload.vk; $u.u.ki.dwFlags = 2
[GwbWin32]::SendInput(2, @($d, $u), $sz) | Out-Null
`, { vk: keyDesc.vk }, ctx)
    },
    async hotkey(keyDescs, ctx) {
      await runPs(`
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
$inputs = New-Object System.Collections.ArrayList
foreach ($vk in $payload.vks) {
  $d = New-Object GwbWin32+INPUT; $d.type = 1; $d.u.ki.wVk = [uint16]$vk; $d.u.ki.dwFlags = 0
  [void]$inputs.Add($d)
}
for ($i = $payload.vks.Count - 1; $i -ge 0; $i--) {
  $u = New-Object GwbWin32+INPUT; $u.type = 1; $u.u.ki.wVk = [uint16]$payload.vks[$i]; $u.u.ki.dwFlags = 2
  [void]$inputs.Add($u)
}
[GwbWin32]::SendInput($inputs.Count, $inputs.ToArray([type][GwbWin32+INPUT]), $sz) | Out-Null
`, { vks: keyDescs.map(k => k.vk) }, ctx)
    },
    clipboardGet(ctx) {
      return runPs('Get-Clipboard -Raw', {}, ctx)
    },
    async clipboardSet(text, ctx) {
      await runPs('Set-Clipboard -Value $payload.text', { text }, ctx)
    },
  }
}
function createLinuxDriver() {
  const isWayland = isWaylandEnv
  const run = (env, ctx, command, args, extra = {}) => execBinary(command, args, { env, signal: ctx?.signal, ...extra })
  async function getScreenBounds(ctx) {
    const env = getChildEnv(ctx)
    if (hasLinuxTool('xrandr', env)) {
      try {
        const { stdout } = await run(env, ctx, 'xrandr', ['--current'], { timeoutMs: 5000 })
        const primary = /connected primary (\d+)x(\d+)\+(-?\d+)\+(-?\d+)/.exec(stdout)
          || /connected (\d+)x(\d+)\+(-?\d+)\+(-?\d+)/.exec(stdout)
        if (primary) return { width: Number(primary[1]), height: Number(primary[2]), x: Number(primary[3]), y: Number(primary[4]) }
      } catch {}
    }
    if (hasLinuxTool('xdpyinfo', env)) {
      try {
        const { stdout } = await run(env, ctx, 'xdpyinfo', [], { timeoutMs: 5000 })
        const match = /dimensions:\s+(\d+)x(\d+)\s+pixels/.exec(stdout)
        if (match) return { x: 0, y: 0, width: Number(match[1]), height: Number(match[2]) }
      } catch {}
    }
    return { x: 0, y: 0, width: 1920, height: 1080 }
  }
  return {
    platform: 'linux',
    getScreenBounds,
    async takeScreenshot(ctx) {
      const env = getChildEnv(ctx)
      const bounds = await getScreenBounds(ctx)
      const data = await captureTempPng(async filePath => {
        if (isWayland(env)) {
          if (!hasLinuxTool('grim', env)) {
            throw new ComputerError('missing_dependency', 'Wayland screenshot tool "grim" is not installed.')
          }
          await run(env, ctx, 'grim', [filePath])
        } else if (hasLinuxTool('scrot', env)) {
          await run(env, ctx, 'scrot', [filePath])
        } else if (hasLinuxTool('gnome-screenshot', env)) {
          await run(env, ctx, 'gnome-screenshot', ['-f', filePath])
        } else if (hasLinuxTool('import', env)) {
          await run(env, ctx, 'import', ['-window', 'root', filePath])
        } else {
          throw new ComputerError('missing_dependency', 'No Linux screenshot tool found (expected grim, scrot, gnome-screenshot, or import).')
        }
      })
      return { data, mimeType: 'image/png', bounds }
    },
    async readScreen(_opts, ctx) {
      const env = getChildEnv(ctx)
      if (!isWayland(env) && hasLinuxTool('xdotool', env)) {
        const { stdout: title } = await run(env, ctx, 'xdotool', ['getactivewindow', 'getwindowname']).catch(() => ({ stdout: '' }))
        return { appName: '', windowTitle: title.trim(), elements: [], text: title.trim() }
      }
      return { appName: '', windowTitle: '', elements: [], text: '' }
    },
    async openApp(appName, ctx) {
      const env = getChildEnv(ctx)
      if (appName.endsWith('.desktop') && hasLinuxTool('gtk-launch', env)) {
        await run(env, ctx, 'gtk-launch', [appName])
      } else if (hasLinuxTool('xdg-open', env)) {
        await run(env, ctx, 'xdg-open', [appName])
      } else {
        throw new ComputerError('missing_dependency', 'Neither gtk-launch nor xdg-open is available.')
      }
      return { opened: appName }
    },
    async click(point, { button = 'left', clicks = 1 } = {}, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        if (!hasLinuxTool('ydotool', env)) {
          throw new ComputerError('missing_dependency', 'Wayland input requires "ydotool".')
        }
        const btnCode = button === 'right' ? '0xC1' : button === 'middle' ? '0xC2' : '0xC0'
        await run(env, ctx, 'ydotool', ['mousemove', '--absolute', '-x', String(point.x), '-y', String(point.y)])
        await run(env, ctx, 'ydotool', ['click', '--repeat', String(clicks), btnCode])
        return
      }
      const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1'
      await run(env, ctx, 'xdotool', ['mousemove', '--sync', String(point.x), String(point.y), 'click', '--repeat', String(clicks), btnNum])
    },
    async move(point, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        await run(env, ctx, 'ydotool', ['mousemove', '--absolute', '-x', String(point.x), '-y', String(point.y)])
      } else {
        await run(env, ctx, 'xdotool', ['mousemove', '--sync', String(point.x), String(point.y)])
      }
    },
    async drag(start, end, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        await run(env, ctx, 'ydotool', ['mousemove', '--absolute', '-x', String(start.x), '-y', String(start.y)])
        await run(env, ctx, 'ydotool', ['click', '0x40'])
        await run(env, ctx, 'ydotool', ['mousemove', '--absolute', '-x', String(end.x), '-y', String(end.y)])
        await run(env, ctx, 'ydotool', ['click', '0x80'])
      } else {
        await run(env, ctx, 'xdotool', [
          'mousemove', '--sync', String(start.x), String(start.y), 'mousedown', '1',
          'mousemove', '--sync', String(end.x), String(end.y), 'mouseup', '1',
        ])
      }
    },
    async scroll(point, { direction = 'down', clicks = 3 } = {}, ctx) {
      const env = getChildEnv(ctx)
      const x11Btn = direction === 'up' ? '4' : direction === 'down' ? '5' : direction === 'left' ? '6' : '7'
      if (isWayland(env)) {
        await run(env, ctx, 'ydotool', ['mousemove', '--absolute', '-x', String(point.x), '-y', String(point.y)])
        const dy = direction === 'up' ? String(clicks) : direction === 'down' ? String(-clicks) : '0'
        const dx = direction === 'right' ? String(clicks) : direction === 'left' ? String(-clicks) : '0'
        await run(env, ctx, 'ydotool', ['mousemove', '--wheel', '-x', dx, '-y', dy])
      } else {
        await run(env, ctx, 'xdotool', ['mousemove', '--sync', String(point.x), String(point.y), 'click', '--repeat', String(clicks), x11Btn])
      }
    },
    async typeText(text, { pressEnter = false } = {}, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        if (hasLinuxTool('wtype', env)) {
          await run(env, ctx, 'wtype', ['--', text])
          if (pressEnter) await run(env, ctx, 'wtype', ['-k', 'Return'])
        } else {
          await run(env, ctx, 'ydotool', ['type', '--', text])
          if (pressEnter) await run(env, ctx, 'ydotool', ['key', '28:1', '28:0'])
        }
      } else {
        await run(env, ctx, 'xdotool', ['type', '--clearmodifiers', '--', text])
        if (pressEnter) await run(env, ctx, 'xdotool', ['key', '--clearmodifiers', 'Return'])
      }
    },
    async pressKey(keyDesc, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        if (hasLinuxTool('wtype', env)) {
          await run(env, ctx, 'wtype', ['-k', keyDesc.keysym])
        } else if (keyDesc.linuxKeyCode !== undefined) {
          await run(env, ctx, 'ydotool', ['key', `${keyDesc.linuxKeyCode}:1`, `${keyDesc.linuxKeyCode}:0`])
        }
      } else {
        await run(env, ctx, 'xdotool', ['key', '--clearmodifiers', keyDesc.keysym])
      }
    },
    async hotkey(keyDescs, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        const seq = [
          ...keyDescs.map(k => `${k.linuxKeyCode}:1`),
          ...[...keyDescs].reverse().map(k => `${k.linuxKeyCode}:0`),
        ]
        await run(env, ctx, 'ydotool', ['key', ...seq])
      } else {
        await run(env, ctx, 'xdotool', ['key', '--clearmodifiers', keyDescs.map(k => k.keysym).join('+')])
      }
    },
    async clipboardGet(ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        const { stdout } = await run(env, ctx, 'wl-paste', ['--no-newline'])
        return stdout
      }
      if (hasLinuxTool('xclip', env)) {
        const { stdout } = await run(env, ctx, 'xclip', ['-selection', 'clipboard', '-o'])
        return stdout
      }
      const { stdout } = await run(env, ctx, 'xsel', ['--clipboard', '--output'])
      return stdout
    },
    async clipboardSet(text, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        await run(env, ctx, 'wl-copy', [], { input: String(text) })
        return
      }
      if (hasLinuxTool('xclip', env)) {
        await run(env, ctx, 'xclip', ['-selection', 'clipboard', '-i'], { input: String(text) })
        return
      }
      await run(env, ctx, 'xsel', ['--clipboard', '--input'], { input: String(text) })
    },
  }
}
function createDefaultDriver(platform) {
  if (platform === 'darwin') return createMacOSDriver()
  if (platform === 'win32') return createWindowsDriver()
  return createLinuxDriver()
}
// --- Tool Factory ---
function toolErrorResult(err) {
  if (err instanceof ComputerError) return errResult(err.code, err.message, err.hint, err.extra)
  if (err instanceof RangeError) {
    return errResult('invalid_coordinates', err.message, 'Use normalized integer coordinates between 0 and 999.')
  }
  if (err?.message?.startsWith('Invalid tool arguments:')) {
    return errResult('invalid_arguments', err.message, 'Check the tool schema and provide valid arguments.')
  }
  return errResult(err?.code || 'computer_error', err?.message || String(err), err?.hint || '')
}
function cloneSchema(value) {
  if (Array.isArray(value)) return value.map(cloneSchema)
  if (value && typeof value === 'object') {
    const out = {}
    for (const k in value) out[k] = cloneSchema(value[k])
    return out
  }
  return value
}
function bindTool(meta, run, suite) {
  const parameters = cloneSchema(meta.parameters)
  return {
    ...meta,
    parameters,
    execute(args = {}, ctx = {}) {
      try {
        const safeArgs = args ?? {}
        validateToolArguments(parameters, safeArgs)
        return run(suite, safeArgs, ctx ?? {}).catch(toolErrorResult)
      } catch (err) {
        return Promise.resolve(toolErrorResult(err))
      }
    },
  }
}
const schema = (properties, required) => ({
  type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false,
})
const coord = () => ({ type: 'number', minimum: 0, maximum: 999 })
const keyName = () => ({ type: 'string', minLength: 1 })
const toolDef = (name, description, gate, readOnly, destructive, parameters, describeCall, run) => ({
  meta: { name, category: 'computer', description, parameters, readOnly, destructive, gate, describeCall },
  run,
})
const TOOL_DEFS = [
  toolDef('computer_take_screenshot',
    'Capture a PNG screenshot of the primary display and return it along with logical screen bounds.',
    'computer_read', true, false, schema({ save_path: { type: 'string' } }),
    args => `Capture desktop screenshot${args?.save_path ? ' -> ' + args.save_path : ''}`,
    async ({ drv, platform }, args, ctx) => {
      let resolvedPath = null
      if (args.save_path) {
        resolvedPath = resolveSavePath(args.save_path, ctx)
        if (typeof ctx?.policy?.authorize === 'function') {
          await ctx.policy.authorize({
            tool: 'computer_take_screenshot',
            category: 'computer',
            gate: 'fs_write',
            readOnly: false,
            destructive: true,
            summary: `Save desktop screenshot to ${args.save_path}`,
            details: { save_path: args.save_path },
          }, { signal: ctx?.signal })
        }
      }
      const shot = await drv.takeScreenshot(ctx)
      const buffer = Buffer.isBuffer(shot.data) ? shot.data : Buffer.from(shot.data)
      if (resolvedPath) {
        await mkdir(dirname(resolvedPath), { recursive: true })
        await writeFile(resolvedPath, buffer)
      }
      return okJson(
        { ok: true, platform, bounds: shot.bounds, bytes: buffer.length, ...(resolvedPath ? { save_path: resolvedPath } : {}) },
        [{
          type: 'image', mimeType: shot.mimeType || 'image/png', data: buffer,
          ...(resolvedPath ? { path: resolvedPath } : {}),
          label: `Desktop screenshot (${shot.bounds?.width || '?'}x${shot.bounds?.height || '?'})`,
        }]
      )
    }),
  toolDef('computer_read_screen',
    'Read the active or target application accessibility UI element tree.',
    'computer_read', true, false, schema({ app_name: { type: 'string' }, max_elements: { type: 'integer', minimum: 1, maximum: 500 } }),
    args => `Read accessibility tree${args?.app_name ? ' for ' + args.app_name : ''}`,
    async ({ drv, platform }, args, ctx) => {
      const screen = await drv.readScreen({ appName: args.app_name || null, maxElements: args.max_elements ?? 150 }, ctx)
      return okJson({
        ok: true, platform, app_name: screen.appName || '', window_title: screen.windowTitle || '',
        element_count: Array.isArray(screen.elements) ? screen.elements.length : 0, text: screen.text || '',
      })
    }),
  toolDef('computer_open_app',
    'Launch or focus a desktop application by name (or macOS bundle identifier).',
    'computer_act', false, false, schema({ app_name: keyName() }, ['app_name']),
    args => `Open application ${args?.app_name || ''}`,
    async ({ drv, platform }, args, ctx) => {
      const res = await drv.openApp(args.app_name, ctx)
      return okJson({ ok: true, platform, ...res })
    }),
  toolDef('computer_click',
    'Click at normalized 0..999 screen coordinates with left, right, or middle button (1, 2, or 3 clicks).',
    'computer_act', false, false, schema({
      x: coord(), y: coord(),
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      clicks: { type: 'integer', enum: [1, 2, 3] },
    }, ['x', 'y']),
    args => `Click (${args?.x}, ${args?.y}) [${args?.button || 'left'} x${args?.clicks || 1}]`,
    async ({ drv, platform }, args, ctx) => {
      const bounds = await drv.getScreenBounds(ctx)
      const point = mapNormalizedPoint(args.x, args.y, bounds)
      const button = args.button || 'left'
      const clicks = args.clicks || 1
      await drv.click(point, { button, clicks }, ctx)
      return okJson({ ok: true, platform, normalized: { x: args.x, y: args.y }, point, bounds, button, clicks })
    }),
  toolDef('computer_move',
    'Move the mouse cursor to normalized 0..999 screen coordinates.',
    'computer_act', false, false, schema({ x: coord(), y: coord() }, ['x', 'y']),
    args => `Move cursor to (${args?.x}, ${args?.y})`,
    async ({ drv, platform }, args, ctx) => {
      const bounds = await drv.getScreenBounds(ctx)
      const point = mapNormalizedPoint(args.x, args.y, bounds)
      await drv.move(point, ctx)
      return okJson({ ok: true, platform, normalized: { x: args.x, y: args.y }, point, bounds })
    }),
  toolDef('computer_drag',
    'Drag the mouse from (start_x, start_y) to (end_x, end_y) in normalized 0..999 coordinates.',
    'computer_act', false, false, schema({ start_x: coord(), start_y: coord(), end_x: coord(), end_y: coord() }, ['start_x', 'start_y', 'end_x', 'end_y']),
    args => `Drag (${args?.start_x}, ${args?.start_y}) -> (${args?.end_x}, ${args?.end_y})`,
    async ({ drv, platform }, args, ctx) => {
      const bounds = await drv.getScreenBounds(ctx)
      const start = mapNormalizedPoint(args.start_x, args.start_y, bounds)
      const end = mapNormalizedPoint(args.end_x, args.end_y, bounds)
      await drv.drag(start, end, ctx)
      return okJson({ ok: true, platform, start, end, bounds })
    }),
  toolDef('computer_scroll',
    'Scroll at normalized 0..999 screen coordinates in the specified direction.',
    'computer_act', false, false, schema({
      x: coord(), y: coord(),
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      clicks: { type: 'integer', minimum: 1, maximum: 50 },
    }, ['x', 'y', 'direction']),
    args => `Scroll ${args?.direction || 'down'} at (${args?.x}, ${args?.y})`,
    async ({ drv, platform }, args, ctx) => {
      const bounds = await drv.getScreenBounds(ctx)
      const point = mapNormalizedPoint(args.x, args.y, bounds)
      const clicks = args.clicks ?? 3
      await drv.scroll(point, { direction: args.direction, clicks }, ctx)
      return okJson({ ok: true, platform, point, direction: args.direction, clicks })
    }),
  toolDef('computer_type',
    'Type text into the focused window (supports Unicode/non-ASCII text), optionally pressing Enter.',
    'computer_act', false, false, schema({ text: { type: 'string' }, press_enter: { type: 'boolean' } }, ['text']),
    args => `Type text (${args?.text?.length || 0} chars)`,
    async ({ drv, platform }, args, ctx) => {
      const pressEnter = Boolean(args.press_enter)
      await drv.typeText(args.text, { pressEnter }, ctx)
      return okJson({ ok: true, platform, length: args.text.length, non_ascii: NON_ASCII_RE.test(args.text), press_enter: pressEnter })
    }),
  toolDef('computer_press_key',
    'Press a single key specified as an X KeySym (e.g. Return, BackSpace, Escape, Tab, F5, a).',
    'computer_act', false, false, schema({ key: keyName() }, ['key']),
    args => `Press key ${args?.key || ''}`,
    async ({ drv, platform }, args, ctx) => {
      let keyDesc
      try {
        keyDesc = resolveKeySym(args.key, platform)
      } catch (err) {
        throw new ComputerError('invalid_key', err.message, 'Use a valid X KeySym such as Return, Tab, Escape, Up, F1, or a single ASCII character.')
      }
      await drv.pressKey(keyDesc, ctx)
      return okJson({ ok: true, platform, key: keyDesc })
    }),
  toolDef('computer_hotkey',
    'Press a simultaneous key combination (e.g. ["Command", "c"] or ["Ctrl", "Shift", "t"]).',
    'computer_act', false, false, schema({ keys: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'string', minLength: 1 } } }, ['keys']),
    args => `Press hotkey ${(args?.keys || []).join('+')}`,
    async ({ drv, platform }, args, ctx) => {
      let keyDescs
      try {
        keyDescs = args.keys.map(k => resolveKeySym(k, platform))
      } catch (err) {
        throw new ComputerError('invalid_key', err.message, 'Use valid X KeySym names in keys array.')
      }
      await drv.hotkey(keyDescs, ctx)
      return okJson({ ok: true, platform, keys: keyDescs.map(k => k.canonical), descriptors: keyDescs })
    }),
  toolDef('computer_wait',
    'Wait for a specified number of seconds (capped at 30 seconds).',
    'computer_read', true, false, schema({ seconds: { type: 'number', minimum: 0 } }, ['seconds']),
    args => `Wait ${Math.min(args?.seconds ?? 0, MAX_WAIT_SECONDS)}s`,
    async (_suite, args, ctx) => {
      const clamped = Math.min(Math.max(0, args.seconds), MAX_WAIT_SECONDS)
      if (clamped > 0) await sleep(Math.round(clamped * 1000), ctx?.signal)
      return okJson({ ok: true, waited_seconds: clamped, capped: args.seconds > MAX_WAIT_SECONDS })
    }),
  toolDef('computer_clipboard',
    'Get or set the desktop clipboard text.',
    'computer_act', false, false, schema({ action: { type: 'string', enum: ['get', 'set'] }, text: { type: 'string' } }, ['action']),
    args => `Clipboard ${args?.action || ''}`,
    async ({ drv }, args, ctx) => {
      if (args.action === 'get') {
        const text = await drv.clipboardGet(ctx)
        return okJson({ ok: true, action: 'get', text: String(text ?? '') })
      }
      if (typeof args.text !== 'string') throw new ComputerError('invalid_arguments', 'text is required when action is "set".')
      await drv.clipboardSet(args.text, ctx)
      return okJson({ ok: true, action: 'set', length: args.text.length })
    }),
  toolDef('computer_applescript',
    'Execute an AppleScript snippet on macOS (disabled unless allowAppleScript: true).',
    'computer_applescript', false, true, schema({ script: keyName() }, ['script']),
    () => 'Execute AppleScript',
    async ({ drv, platform, allowAppleScript }, args, ctx) => {
      if (!allowAppleScript) {
        throw new ComputerError('applescript_disabled', 'computer_applescript is disabled by default for security.',
          'Enable allowAppleScript: true in createComputerTools() to permit AppleScript execution.')
      }
      if (platform !== 'darwin') {
        throw new ComputerError('unsupported_platform', `computer_applescript is only supported on macOS (current platform: ${platform}).`)
      }
      if (typeof drv.runAppleScript !== 'function') {
        throw new ComputerError('unsupported_driver', 'Active computer driver does not support AppleScript execution.')
      }
      const res = await drv.runAppleScript(args.script, ctx)
      return okJson({ ok: true, platform, output: res?.output ?? '' })
    }),
  toolDef('computer_request_user',
    'Pause automation and hand control to the user for sign-in, password entry, 2FA, CAPTCHA, payment/legal confirmation, or other sensitive actions.',
    'computer_handoff', false, false, schema({
      kind: { type: 'string', enum: ['sign_in', 'password_field', 'two_factor', 'captcha', 'payment_or_legal', 'other'] },
      message: keyName(),
    }, ['kind', 'message']),
    args => `Request user takeover (${args?.kind || 'other'})`,
    async ({ onTakeControl }, args, ctx) => {
      if (typeof onTakeControl === 'function') {
        const handoff = await onTakeControl({ kind: args.kind, message: args.message, callId: ctx?.callId ?? null })
        return okJson({
          ok: true, status: handoff?.status || 'RESUMED', action_required: args.kind,
          message: args.message, handoff: handoff ?? null,
        })
      }
      return okJson({
        ok: true, status: 'PAUSED', action_required: args.kind, message: args.message,
        hint: 'Human action is required before automation can continue. Do not attempt to bypass authentication or CAPTCHAs.',
      })
    }),
]
export function createComputerTools({
  allowAppleScript = false, onTakeControl = null, driver = null, platform = process.platform,
} = {}) {
  const activePlatform = driver?.platform || platform
  const drv = driver || createDefaultDriver(activePlatform)
  const suite = { drv, platform: activePlatform, allowAppleScript, onTakeControl }
  const tools = TOOL_DEFS.map(({ meta, run }) => bindTool(meta, run, suite))
  async function probe(opts = {}) {
    const base = await probeComputerCapabilities({ platform: activePlatform, ...opts })
    return { ...base, allowAppleScript: Boolean(allowAppleScript), toolCount: tools.length }
  }
  return { tools, probe }
}
