import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { createAgentSession, runAgentLoop } from './agent-loop.mjs'
import { POLICY_MODES } from './agent-policy.mjs'
import {
  ALL_SUITES, createAgentRuntime, createTerminalApprover, createTerminalTakeControl,
  parseMcpSpec, probeCapabilities, resolveSuites,
} from './agent-runtime.mjs'
import { catalog, localDefault, localURL } from './catalog.mjs'
import { serveMcp } from './mcp-server.mjs'
import { openProvider } from './provider.mjs'
import { loadCustomTools, scaffoldToolManifest, trustWorkspaceTools } from './tools-plugin.mjs'

const agentUsage = `Agent & Tool Platform commands:
  node integrations/gemini-web.mjs agent [options] [-- PROMPT...]
    --model ID              Gemini Web model ID (default: gemini-auto)
    --thinking LEVEL        Thinking level (off|minimal|low|medium|high|max)
    --tools SUITES          Tool suites: default, all, none, or workspace,plugins,blender,mcp,browser,computer
    --policy MODE           Permission policy: interactive (default), workspace-write, read-only, full-auto
    -y, --yes               Shortcut for --policy full-auto
    --sandbox MODE          OS kernel sandbox: off (default), auto, strict (macOS Seatbelt / Linux bwrap)
    --sandbox-network MODE  Sandbox outbound network: allow (default), loopback, deny
    --workspace DIR         Workspace root directory (default: current directory)
    --extra-root DIR        Additional allowed directory root (repeatable)
    --mcp SPEC              Connect MCP server: name=https://host/mcp, name="cmd args...", or JSON (repeatable)
    --allow-dynamic-mcp     Allow the model to request runtime mcp_connect (with policy approval)
    --max-steps N           Maximum iterative agent turns (default: 25)
    --headed                Launch visible browser window instead of headless Chrome
    --cdp-url URL           Attach Browser Use to an existing loopback CDP endpoint
    --allow-script          Enable gated browser_evaluate_script tool
    --allow-applescript     Enable gated computer_applescript tool on macOS
    --system TEXT           Custom system prompt override
    -p, --prompt TEXT       Run a single non-interactive agent task and exit
    --json                  Emit structured JSON result on stdout (single-shot mode)

  node integrations/gemini-web.mjs mcp-serve [options]
    Exposes Bridge local tools (Blender, Browser, Computer Use, Workspace, Plugins) over stdio MCP.
    Supports: --tools, --policy (default: full-auto), --sandbox, --sandbox-network, --workspace,
              --extra-root, --mcp, --headed, --cdp-url, --allow-script, --allow-applescript

  node integrations/gemini-web.mjs tools [list|check|trust|add] [options]
    list                    List active tools, categories, and permission gates (default)
    check / --check         Probe Blender, Chrome/CDP, Computer Use, OS Sandbox, and plugin manifests
    trust                   Approve <workspace>/.gwb/tools/*.json manifests in trust.json
    add                     Create a user tool manifest (--name, --command, --description, [--arg ...])

  node integrations/gemini-web.mjs auth [status|login|cookie|verify] [options]
    status                  Check Gemini Web backend account session, guest mode, and Vision upload readiness
    login                   Open the local backend sign-in console and auto-refresh Bridge models when ready
    cookie                  Update or import Google cookies safely via --file PATH or --stdin (never argv)
    verify                  Re-verify registered account(s) and hot-refresh the installed Bridge gateway`

const booleanOption = short => ({ type: 'boolean', ...(short && { short }) })
const stringOption = extra => ({ type: 'string', ...extra })
const helpOption = { help: booleanOption('h') }
const commonOptions = {
  ...helpOption, tools: stringOption(), workspace: stringOption(), mcp: stringOption({ multiple: true }),
  'allow-script': booleanOption(), 'allow-applescript': booleanOption(),
}
const runtimeOptions = {
  ...commonOptions, 'extra-root': stringOption({ multiple: true }),
  policy: stringOption(), sandbox: stringOption(), 'sandbox-network': stringOption(),
}
const browserOptions = { headed: booleanOption(), 'cdp-url': stringOption() }
const toolsCommandOptions = {
  ...commonOptions, check: booleanOption(), json: booleanOption(), name: stringOption(),
  command: stringOption(), description: stringOption(), arg: stringOption({ multiple: true }),
  'read-only': booleanOption(), dir: stringOption(),
}
const mcpServeOptions = { ...runtimeOptions, ...browserOptions }
const agentOptions = {
  ...runtimeOptions, ...browserOptions, model: stringOption(), thinking: stringOption(),
  yes: booleanOption('y'), 'allow-dynamic-mcp': booleanOption(), 'max-steps': stringOption(),
  system: stringOption(), prompt: stringOption({ short: 'p' }), json: booleanOption(),
}
const authOptions = {
  ...helpOption, json: booleanOption(), account: stringOption(), file: stringOption(),
  stdin: booleanOption(), wait: booleanOption(), 'no-wait': booleanOption(), timeout: stringOption(),
}

const emitJson = value => console.log(JSON.stringify(value, null, 2))
const parseMcpServers = specs => (specs ? specs.map(parseMcpSpec) : null)
const readJson = res => res.json().catch(() => ({}))

function splitDashArgs(args) {
  const sep = args.indexOf('--')
  return sep < 0 ? { flags: args, rest: [] } : { flags: args.slice(0, sep), rest: args.slice(sep + 1) }
}

function parseSubcommand(args, allowed, fallback) {
  const hasSub = args[0] && !args[0].startsWith('-')
  const sub = hasSub ? args[0] : fallback
  if (!allowed.includes(sub)) throw new Error(agentUsage)
  return { sub, flagArgs: hasSub ? args.slice(1) : args }
}

async function readPipedStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8').trim()
}

function buildRuntimeOptions(values, policyMode, mcpServers) {
  return {
    root: resolve(values.workspace ?? process.cwd()),
    extraRoots: (values['extra-root'] ?? []).map(root => resolve(root)),
    suites: values.tools ?? 'default',
    policyMode,
    sandbox: values.sandbox ?? null,
    sandboxNetwork: values['sandbox-network'] ?? null,
    mcpServers,
    headless: !values.headed,
    cdpUrl: values['cdp-url'] ?? null,
    allowBrowserScript: Boolean(values['allow-script']),
    allowAppleScript: Boolean(values['allow-applescript']),
  }
}

async function handleToolsCommand(args) {
  let { sub, flagArgs } = parseSubcommand(args, ['list', 'check', 'trust', 'add'], 'list')

  // Allow `--arg -s` or `--arg --version` without Node parseArgs rejecting dash-prefixed values.
  const normalizedFlags = []
  for (let i = 0; i < flagArgs.length; i++) {
    if (flagArgs[i] === '--arg' && i + 1 < flagArgs.length) normalizedFlags.push('--arg=' + flagArgs[++i])
    else normalizedFlags.push(flagArgs[i])
  }

  const { values } = parseArgs({ args: normalizedFlags, options: toolsCommandOptions })
  if (values.help) {
    console.log(agentUsage)
    return
  }
  if (values.check) sub = 'check'
  const root = resolve(values.workspace ?? process.cwd())

  if (sub === 'trust') {
    const report = await trustWorkspaceTools({ root })
    if (values.json) return emitJson(report)
    if (!report.trusted.length && !report.rejected.length) {
      console.log(`No workspace tool manifests found in ${root}/.gwb/tools`)
      return
    }
    for (const item of report.trusted) console.log(`Trusted: ${item.file} (sha256: ${item.manifestHash.slice(0, 16)}...)`)
    for (const item of report.rejected) console.error(`Rejected: ${item.file} — ${item.reason}`)
    if (report.rejected.length) process.exitCode = 1
    return
  }

  if (sub === 'add') {
    if (!values.name || !values.command || !values.description) {
      throw new Error('tools add requires --name, --command, and --description.\n\n' + agentUsage)
    }
    const templates = values.arg ?? []
    const paramNames = new Set(templates.flatMap(template =>
      [...template.matchAll(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)(\.\.\.)?\}\}/g)].map(match => match[1])))
    const created = await scaffoldToolManifest({
      name: values.name, description: values.description, command: values.command, args: templates,
      parameters: {
        type: 'object',
        properties: Object.fromEntries([...paramNames].map(param => [param, { type: 'string' }])),
        ...(paramNames.size ? { required: [...paramNames] } : {}),
        additionalProperties: false,
      },
      ...(values.dir && { dir: resolve(values.dir) }),
    })
    if (values['read-only']) {
      const raw = JSON.parse(readFileSync(created.file, 'utf8'))
      raw.readOnly = true
      writeFileSync(created.file, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 })
    }
    if (values.json) emitJson(created)
    else console.log(`Created custom tool manifest: ${created.file}`)
    return
  }

  if (sub === 'check') {
    const caps = await probeCapabilities({ root, fast: false })
    const custom = await loadCustomTools({ root })
    const report = {
      ...caps,
      plugins: { ...caps.plugins, loaded: custom.tools.map(tool => tool.name), skipped: custom.skipped, warnings: custom.warnings },
    }
    if (values.json) return emitJson(report)
    console.log(`Platform:       ${report.platform} (Node ${report.node})`)
    console.log(`Workspace:      ${report.workspace.root}`)
    const sandbox = report.sandbox
    console.log(`OS Sandbox:     ${sandbox?.available ? `Ready (${sandbox.backend}: ${sandbox.binaryPath})` : 'Unavailable (no kernel sandbox binary detected)'}`)
    console.log(`Blender:        ${report.blender.available ? `Ready (${report.blender.version || report.blender.command})` : 'Not found (install Blender 3.6+ or set BLENDER_PATH)'}`)
    console.log(`Browser (CDP):  ${report.browser.available ? `Ready (${report.browser.binaryPath})` : 'No Chromium/Chrome binary detected'}`)
    const computer = report.computer
    console.log(`Computer Use:   ${computer.available ? 'Ready' : `Unavailable (${computer.reason || 'missing permissions or display'})`}`)
    if (Array.isArray(computer.missingPermissions) && computer.missingPermissions.length) {
      console.log(`  Permissions:  Missing ${computer.missingPermissions.join(', ')}`)
    }
    console.log(`Custom Plugins: ${report.plugins.loaded.length} loaded, ${report.plugins.skipped.length} skipped`)
    for (const warning of report.plugins.warnings) console.log(`  Warning:      ${warning}`)
    console.log(`Configured MCP: ${report.mcp.configuredServers} server(s) in ~/.gemini-web-bridge/agent.json`)
    return
  }

  // sub === 'list'
  const runtime = await createAgentRuntime({
    root,
    suites: values.tools ?? 'all',
    policyMode: 'read-only',
    mcpServers: parseMcpServers(values.mcp) ?? [],
    allowBrowserScript: Boolean(values['allow-script']),
    allowAppleScript: Boolean(values['allow-applescript']),
  })
  try {
    const tools = runtime.registry.list()
    if (values.json) return emitJson({ suites: runtime.suites, count: tools.length, tools, warnings: runtime.warnings })
    console.log(`Available Tools (${tools.length} across suites: ${runtime.suites.join(', ')})`)
    console.log('Category\tName\tMode\tGate')
    for (const tool of tools) {
      console.log(`${tool.category}\t${tool.name}\t${tool.readOnly ? 'read-only' : 'mutating'}\t${tool.gate}`)
    }
    for (const warning of runtime.warnings) console.error('Warning: ' + warning)
  } finally {
    await runtime.close()
  }
}

async function handleMcpServe(args) {
  // Keep stdout exclusively for MCP JSON-RPC frames.
  const stdout = process.stdout
  console.log = (...items) => console.error(...items)

  const { values } = parseArgs({ args, options: mcpServeOptions })
  if (values.help) {
    process.stderr.write(agentUsage + '\n')
    return
  }

  // MCP host clients provide their own confirmation UX; default to full-auto within workspace confinement.
  const policyMode = values.policy ?? 'full-auto'
  if (!POLICY_MODES.includes(policyMode) || policyMode === 'interactive') {
    throw new Error('mcp-serve requires a non-interactive --policy: full-auto (default), workspace-write, or read-only')
  }

  const controller = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort())

  const runtime = await createAgentRuntime({
    ...buildRuntimeOptions(values, policyMode, parseMcpServers(values.mcp)),
    signal: controller.signal,
  })
  try {
    await serveMcp({
      tools: runtime.registry,
      executeTool: (call, opts) => runtime.registry.execute(call, opts),
      input: process.stdin,
      output: stdout,
      signal: controller.signal,
    })
  } finally {
    await runtime.close().catch(() => {})
  }
}

async function handleAgentCommand(args) {
  const { flags, rest } = splitDashArgs(args)
  const { values, positionals } = parseArgs({ args: flags, allowPositionals: true, options: agentOptions })
  if (values.help) {
    console.log(agentUsage)
    return
  }

  const maxSteps = values['max-steps'] == null ? 25 : Number(values['max-steps'])
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 200) {
    throw new Error('--max-steps must be an integer between 1 and 200')
  }
  const policyMode = values.yes ? 'full-auto' : (values.policy ?? (process.stdin.isTTY ? 'interactive' : 'workspace-write'))
  if (!POLICY_MODES.includes(policyMode)) {
    throw new Error(`Invalid --policy "${policyMode}". Expected: ${POLICY_MODES.join(', ')}`)
  }
  resolveSuites(values.tools ?? 'default')

  const { GEMINI_WEB_BASE_URL: base, GEMINI_WEB_API_KEY: key } = process.env
  if (key && !base) throw new Error('Set GEMINI_WEB_BASE_URL explicitly when using GEMINI_WEB_API_KEY.')
  const upstreamUrl = localURL(base ?? localDefault)
  const { models, unavailable, chatIds } = await catalog(upstreamUrl, key)
  const chatModels = models.filter(model => chatIds.has(model.id))
  const pool = chatModels.length ? chatModels : models
  if (!pool.length) throw new Error('No text models available. Check access in your local model service.')

  const requestedId = values.model ?? (pool.some(model => model.id === 'gemini-auto') ? 'gemini-auto' : pool[0].id)
  if (unavailable.has(requestedId)) {
    throw new Error(`${requestedId}: no available account in the local model service.`)
  }
  const selected = models.find(model => model.id === requestedId)
  if (!selected) {
    throw new Error(`Unknown model "${requestedId}". Run node integrations/gemini-web.mjs setup to view available IDs.`)
  }
  if (values.thinking !== undefined && !selected.efforts.includes(values.thinking)) {
    throw new Error('Unsupported thinking level. Available: ' + (selected.efforts.join(', ') || 'none'))
  }

  const promptArg = values.prompt ?? ([...positionals, ...rest].join(' ').trim() || await readPipedStdin())
  const singleShot = Boolean(promptArg) || !process.stdin.isTTY
  if (singleShot && !promptArg) {
    throw new Error('Provide a prompt via --prompt "..." (or positional text) when running non-interactively.')
  }

  const mcpServers = parseMcpServers(values.mcp)
  const gateway = await openProvider(upstreamUrl, key, models, {
    effort: values.thinking,
    allowUnvalidatedToolCalls: true,
  })
  let runtime
  try {
    runtime = await createAgentRuntime({
      ...buildRuntimeOptions(values, policyMode, mcpServers),
      approve: process.stdin.isTTY ? createTerminalApprover() : null,
      onTakeControl: process.stdin.isTTY ? createTerminalTakeControl() : null,
      allowDynamicMcp: Boolean(values['allow-dynamic-mcp']),
      systemPrompt: values.system ?? '',
    })

    for (const warning of runtime.warnings) process.stderr.write(`[agent warning] ${warning}\n`)

    const baseLoopOptions = {
      endpoint: gateway.base,
      token: gateway.token,
      model: selected.id,
      modelInfo: selected,
      thinking: values.thinking,
      systemPrompt: runtime.systemPrompt,
      registry: runtime.registry,
    }
    const logStream = process.stderr
    let printedText = false
    function makeEventPrinter(quietText = false) {
      return event => {
        if (event.type === 'text_delta' && !quietText) {
          printedText = true
          process.stdout.write(event.delta)
        } else if (event.type === 'tool_call') {
          if (printedText) {
            process.stdout.write('\n')
            printedText = false
          }
          logStream.write(`[step ${event.step}] -> ${event.call.function.name}\n`)
        } else if (event.type === 'tool_result') {
          const mediaCount = event.result.content.filter(content => content.type === 'image' || content.type === 'file').length
          const badge = event.result.isError ? 'error' : 'ok'
          const mediaNote = mediaCount ? ` (+${mediaCount} attachment${mediaCount > 1 ? 's' : ''})` : ''
          logStream.write(`[step ${event.step}] <- ${event.call.function.name} [${badge}]${mediaNote}\n`)
        } else if (event.type === 'compaction') {
          logStream.write(`[step ${event.step}] compacted conversation history (${event.reason})\n`)
        } else if (event.type === 'retry') {
          logStream.write(`[step ${event.step}] retrying (${event.reason}, wait ${event.delaySeconds}s)\n`)
        }
      }
    }

    if (singleShot) {
      const controller = new AbortController()
      const onSignal = () => controller.abort()
      process.once('SIGINT', onSignal)
      process.once('SIGTERM', onSignal)
      try {
        const outcome = await runAgentLoop({
          ...baseLoopOptions,
          messages: [{ role: 'user', content: promptArg }],
          maxSteps,
          onEvent: makeEventPrinter(Boolean(values.json)),
          signal: controller.signal,
        })
        if (values.json) {
          process.stdout.write(JSON.stringify({
            status: outcome.status,
            model: selected.id,
            thinking: values.thinking ?? null,
            text: outcome.text,
            reasoning: outcome.reasoning || undefined,
            steps: outcome.steps,
            toolCalls: outcome.toolCalls,
            usage: outcome.usage,
          }, null, 2) + '\n')
        } else if (printedText) {
          process.stdout.write('\n')
        } else if (outcome.text) {
          process.stdout.write(outcome.text + '\n')
        }
        if (outcome.status === 'stalled' || outcome.status === 'max_steps_exceeded') process.exitCode = 1
      } finally {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
      }
      return
    }

    // Interactive REPL mode
    const session = createAgentSession({ ...baseLoopOptions, maxSteps })

    const toolCount = runtime.registry.list().length
    logStream.write(
      `Gemini Web Agent (${selected.id}${values.thinking ? ' · ' + values.thinking : ''}) — ${toolCount} tools (${runtime.suites.join(', ')}) — policy: ${policyMode}\n` +
      'Commands: /tools, /status, /clear, /quit\n',
    )

    for (;;) {
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      let line
      try {
        line = await rl.question('\nagent> ')
      } catch {
        break
      } finally {
        rl.close()
      }
      const trimmed = line.trim()
      if (!trimmed) continue
      if (trimmed === '/quit' || trimmed === '/exit') break
      if (trimmed === '/clear') {
        session.clear()
        logStream.write('Cleared conversation history.\n')
        continue
      }
      if (trimmed === '/tools') {
        for (const tool of runtime.registry.list()) {
          logStream.write(`  [${tool.category}] ${tool.name} (${tool.readOnly ? 'read-only' : tool.gate})\n`)
        }
        continue
      }
      if (trimmed === '/status') {
        logStream.write(`  Model: ${selected.id}, Policy: ${policyMode}, Messages: ${session.messages.length}, Tools: ${runtime.registry.list().length}\n`)
        continue
      }
      if (trimmed === '/help') {
        logStream.write('  /tools   List active tools\n  /status  Show session status\n  /clear   Reset conversation\n  /quit    Exit agent\n')
        continue
      }

      const turnAbort = new AbortController()
      const onInterrupt = () => turnAbort.abort()
      process.once('SIGINT', onInterrupt)
      printedText = false
      try {
        const outcome = await session.send(trimmed, {
          onEvent: makeEventPrinter(false),
          signal: turnAbort.signal,
        })
        if (printedText) process.stdout.write('\n')
        else if (outcome.text) process.stdout.write(outcome.text + '\n')
      } catch (error) {
        if (turnAbort.signal.aborted) logStream.write('\n[Turn cancelled]\n')
        else logStream.write(`\n[Error] ${error.message}\n`)
      } finally {
        process.off('SIGINT', onInterrupt)
      }
    }
  } finally {
    await runtime?.close().catch(() => {})
    gateway.close()
  }
}

function resolveBackendUrls() {
  const bridgeConfigFile = join(homedir(), '.gemini-web-bridge', 'config.json')
  let bridgeConfig = null
  try {
    if (existsSync(bridgeConfigFile)) bridgeConfig = JSON.parse(readFileSync(bridgeConfigFile, 'utf8'))
  } catch {}
  const { GEMINI_WEB_BASE_URL: envBase, GEMINI_WEB_API_KEY: envKey } = process.env
  if (envKey && !envBase) throw new Error('Set GEMINI_WEB_BASE_URL explicitly when using GEMINI_WEB_API_KEY.')
  const v1Url = localURL(envBase ?? bridgeConfig?.url ?? localDefault)
  const origin = new URL('/', v1Url).origin
  const parsed = new URL(origin)
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  return { v1Url, origin, isLoopback, isSecure: isLoopback || parsed.protocol === 'https:', envKey, bridgeConfig }
}

async function hotRefreshInstalledBridge(bridgeConfig) {
  const port = bridgeConfig?.port
  const token = bridgeConfig?.token
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token) return null
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return null
    const data = await res.json()
    return Array.isArray(data?.models) ? data.models : null
  } catch {
    return null
  }
}

function backendFetch(origin, path, { timeout = 4000, method = 'GET', body } = {}) {
  const hasBody = body !== undefined
  return fetch(origin + path, {
    method,
    headers: { Origin: origin, ...(hasBody && { 'Content-Type': 'application/json' }) },
    ...(hasBody && { body: JSON.stringify(body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  })
}

async function fetchBackendAuthSnapshot({ origin, v1Url, isLoopback, envKey }) {
  let readyz = null
  try {
    const res = await fetch(`${origin}/readyz`, { redirect: 'error', signal: AbortSignal.timeout(4000) })
    if (res.ok) readyz = await res.json()
  } catch {}

  let accounts = []
  let adminLocked = false
  if (isLoopback) {
    try {
      const res = await backendFetch(origin, '/api/accounts')
      if (res.status === 401 || res.status === 403) {
        adminLocked = true
      } else if (res.ok) {
        const data = await res.json()
        if (Array.isArray(data?.accounts)) {
          accounts = data.accounts.map(account => ({
            id: account.account_id,
            email: account.email || null,
            state: account.state || 'unknown',
            tier: account.tier || null,
            enabled: account.enabled !== false,
            source: account.source || null,
            modelCount: Array.isArray(account.models) ? account.models.length : 0,
            lastError: account.last_error || null,
          }))
        }
      }
    } catch {}
  }

  let models = []
  try {
    const cat = await catalog(v1Url, envKey)
    models = cat.models.map(model => model.id)
  } catch {}

  const totalAccounts = Number.isInteger(readyz?.accounts) ? readyz.accounts : accounts.length
  const availableAccounts = Number.isInteger(readyz?.available)
    ? readyz.available
    : accounts.filter(account => account.state === 'available' || account.state === 'ready').length
  const sessionMode = availableAccounts > 0 ? 'authenticated' : totalAccounts > 0 ? 'auth_required' : 'guest'

  return {
    backendOrigin: origin,
    version: readyz?.version ?? null,
    online: Boolean(readyz || models.length),
    sessionMode,
    visionUploadsReady: sessionMode === 'authenticated',
    totalAccounts,
    availableAccounts,
    adminLocked,
    accounts,
    models,
  }
}

function openBrowserUrl(url) {
  const platform = process.platform
  const [command, args] = platform === 'win32'
    ? ['cmd.exe', ['/d', '/s', '/c', 'start', '', url]]
    : platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  spawn(command, args, {
    stdio: 'ignore',
    detached: true,
    ...(platform === 'win32' && { windowsHide: true }),
  }).unref()
}

async function handleAuthCommand(args) {
  const { sub, flagArgs } = parseSubcommand(args, ['status', 'login', 'cookie', 'verify'], 'status')
  const { values, positionals } = parseArgs({ args: flagArgs, allowPositionals: true, options: authOptions })
  if (values.help) {
    console.log(agentUsage)
    return
  }
  if (positionals.length > 0 && sub === 'cookie') {
    throw new Error('Refusing cookie value on command-line arguments (exposes secrets in process list). Pass --file PATH or pipe via --stdin.')
  }

  const ctx = resolveBackendUrls()

  if (sub === 'status') {
    const snap = await fetchBackendAuthSnapshot(ctx)
    if (values.json) return emitJson(snap)
    console.log(`Backend:        ${snap.backendOrigin} (${snap.online ? (snap.version || 'online') : 'offline'})`)
    console.log(`Session Mode:   ${snap.sessionMode} (${snap.availableAccounts}/${snap.totalAccounts} account(s) active)`)
    console.log(`Vision Uploads: ${snap.visionUploadsReady ? 'Ready (native inline image & PDF inspection active)' : 'Guest Fallback (inline media auto-downgraded to text metadata until signed in)'}`)
    for (const account of snap.accounts) {
      const detail = [account.email, account.tier && `tier=${account.tier}`, `state=${account.state}`, account.lastError && `error="${account.lastError}"`]
        .filter(Boolean).join(', ')
      console.log(`Account:        ${account.id} (${detail})`)
    }
    console.log(`Active Models:  ${snap.models.length ? snap.models.join(', ') : 'none'}`)
    return
  }

  if (!ctx.isSecure) {
    throw new Error(`Refusing account management over unencrypted non-loopback endpoint: ${ctx.origin}`)
  }

  if (sub === 'verify') {
    const before = await fetchBackendAuthSnapshot(ctx)
    const targets = values.account ? [values.account] : before.accounts.map(account => account.id)
    if (!targets.length) {
      throw new Error('No registered accounts found on the backend. Run "auth login" or "auth cookie" to import an account.')
    }
    const results = []
    for (const id of targets) {
      const res = await backendFetch(ctx.origin, `/api/accounts/${encodeURIComponent(id)}/verify`, {
        method: 'POST',
        timeout: 15_000,
      })
      const body = await readJson(res)
      results.push({ id, ok: res.ok, status: res.status, state: body?.account?.state ?? null, error: body?.error?.message ?? null })
    }
    const refreshedModels = await hotRefreshInstalledBridge(ctx.bridgeConfig)
    const after = await fetchBackendAuthSnapshot(ctx)
    if (values.json) {
      emitJson({ ok: after.availableAccounts > 0, results, refreshedModels, snapshot: after })
    } else {
      for (const result of results) {
        console.log(`Verify ${result.id}: ${result.ok ? `OK (${result.state})` : `Failed (${result.error || 'HTTP ' + result.status})`}`)
      }
      if (refreshedModels) console.log(`Bridge gateway hot-refreshed (${refreshedModels.length} models).`)
    }
    if (after.availableAccounts === 0) process.exitCode = 1
    return
  }

  if (sub === 'cookie') {
    let rawCookies = ''
    if (values.file) {
      rawCookies = readFileSync(resolve(values.file), 'utf8').trim()
    } else if (values.stdin || !process.stdin.isTTY) {
      rawCookies = await readPipedStdin()
    } else {
      throw new Error('Provide cookies via --file PATH or piped --stdin (never pass cookies as CLI arguments).')
    }
    if (!rawCookies) throw new Error('Cookie input is empty.')

    const before = await fetchBackendAuthSnapshot(ctx)
    const targetId = values.account ?? (before.accounts.length === 1 ? before.accounts[0].id : null)
    let updatedInPlace = false

    if (targetId) {
      const res = await backendFetch(ctx.origin, `/api/accounts/${encodeURIComponent(targetId)}/cookie`, {
        method: 'POST',
        body: { cookies: rawCookies },
        timeout: 25_000,
      })
      if (res.ok) {
        updatedInPlace = true
      } else if (values.account) {
        const errBody = await readJson(res)
        throw new Error(errBody?.error?.message || `Failed to update cookie for ${targetId} (HTTP ${res.status})`)
      }
    }

    if (!updatedInPlace) {
      const discRes = await backendFetch(ctx.origin, '/api/accounts/import/cookie/discover', {
        method: 'POST',
        body: { cookies: rawCookies },
        timeout: 25_000,
      })
      const discBody = await readJson(discRes)
      if (!discRes.ok || !Array.isArray(discBody?.accounts) || !discBody.accounts.length) {
        throw new Error(discBody?.error?.message || 'Could not discover any signed-in Google account from the provided cookies.')
      }
      const impRes = await backendFetch(ctx.origin, '/api/accounts/import/cookie', {
        method: 'POST',
        body: {
          cookies: rawCookies,
          accounts: discBody.accounts.map(account => ({ email: account.email, auth_user: account.auth_user ?? 0 })),
        },
        timeout: 25_000,
      })
      if (!impRes.ok) {
        const impErr = await readJson(impRes)
        throw new Error(impErr?.error?.message || `Cookie import failed (HTTP ${impRes.status})`)
      }
      for (let i = 0; i < 20; i++) {
        const snap = await fetchBackendAuthSnapshot(ctx)
        if (snap.availableAccounts > 0) break
        await delay(750)
      }
    }

    const refreshedModels = await hotRefreshInstalledBridge(ctx.bridgeConfig)
    const after = await fetchBackendAuthSnapshot(ctx)
    if (after.availableAccounts === 0) {
      throw new Error('Cookies were submitted, but no account reached available state. Check the cookies include __Secure-1PSID and SAPISID for an active Gemini session.')
    }
    if (values.json) {
      emitJson({ ok: true, updatedInPlace, refreshedModels, snapshot: after })
    } else {
      console.log(`Authenticated session ready (${after.availableAccounts}/${after.totalAccounts} account(s) active; ${after.models.length} models unlocked).`)
      if (refreshedModels) console.log(`Installed Bridge gateway hot-refreshed: ${refreshedModels.join(', ')}`)
    }
    return
  }

  // sub === 'login'
  const consoleUrl = `${ctx.origin}/`
  const waitForReady = values['no-wait'] ? false : (values.wait ?? Boolean(process.stdin.isTTY))
  const timeoutSec = values.timeout == null ? 300 : Number(values.timeout)
  if (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    throw new Error('--timeout must be between 1 and 3600 seconds')
  }
  openBrowserUrl(consoleUrl)
  if (!values.json) console.log(`Opened Gemini Web backend console: ${consoleUrl}`)
  if (!waitForReady) {
    if (values.json) emitJson({ opened: consoleUrl, waited: false })
    return
  }
  if (!values.json) console.log(`Waiting up to ${timeoutSec}s for an authenticated Google account session...`)
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    const snap = await fetchBackendAuthSnapshot(ctx)
    if (snap.availableAccounts > 0) {
      const refreshedModels = await hotRefreshInstalledBridge(ctx.bridgeConfig)
      if (values.json) {
        emitJson({ ok: true, opened: consoleUrl, refreshedModels, snapshot: snap })
      } else {
        console.log(`Sign-in detected! Active models (${snap.models.length}): ${snap.models.join(', ')}`)
        if (refreshedModels) console.log('Installed Bridge gateway hot-refreshed.')
      }
      return
    }
    await delay(2000)
  }
  throw new Error(`Timed out after ${timeoutSec}s waiting for an active account at ${consoleUrl}`)
}

const HANDLERS = new Map([
  ['tools', handleToolsCommand],
  ['auth', handleAuthCommand],
  ['mcp-serve', handleMcpServe],
  ['agent', handleAgentCommand],
])

export async function runAgentCli(subcommand, args) {
  const handler = HANDLERS.get(subcommand)
  if (!handler) throw new Error(`Unknown subcommand: ${subcommand}\n\n${agentUsage}`)
  return handler(args)
}

export { ALL_SUITES }
