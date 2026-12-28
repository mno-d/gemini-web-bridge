import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { json as readJSON, text as readText } from 'node:stream/consumers'

import { runAgentLoop } from './agent-loop.mjs'
import { createMonitor } from './monitor.mjs'
import { createBreaker, createUploadPacer, EndpointError, settings, Unavailable } from './resilience.mjs'
import { validateToolArguments } from './schema.mjs'
import { maxBytes, readSSE, streamEnd, streamWriter, writeSSE } from './stream.mjs'

// Clients use the code or message to trigger their own compaction. Never echo the upstream prompt.
const contextError = {
  type: 'invalid_request_error', code: 'context_length_exceeded',
  message: 'Your input exceeds the context window of this model.',
}
const deliveryError = {
  code: 'unverified_delivery',
  message: 'Client tool results did not confirm the reported files. Check the output paths before retrying.',
}

class MissingResponse extends Error {}
class ContextOverflow extends Error {}
class UnverifiedDelivery extends Error {}
class OutputLimit extends Error {}
class TruncatedStream extends Error {}
class AttachmentError extends EndpointError {}
class RateLimit extends Error {
  constructor(retry) {
    super('Model endpoint returned HTTP 429.' + (retry ? ` Please try again in ${retry}s.` : ''))
    this.retry = retry
  }
}

function isContextError(error) {
  return ['context_length_exceeded', 'context_window_exceeded'].includes(error?.code)
}

function isAttachmentErrorText(text) {
  return typeof text === 'string' && /附件|attachment|状态码\s*8/i.test(text)
}

function inlineMediaLimits() {
  const rawCount = process.env.GEMINI_WEB_MAX_HISTORY_IMAGES
  const rawBytes = process.env.GEMINI_WEB_MAX_HISTORY_IMAGE_BYTES
  const rawAge = process.env.GEMINI_WEB_MAX_HISTORY_IMAGE_AGE_MESSAGES
  const maxImages = rawCount != null && /^\d+$/.test(rawCount) ? Number(rawCount) : 3
  const maxMediaBytes = rawBytes != null && /^[1-9]\d*$/.test(rawBytes) ? Number(rawBytes) : 3 * 1024 * 1024
  const maxAgeMessages = rawAge != null && /^\d+$/.test(rawAge) ? Number(rawAge) : 8
  return { maxImages, maxMediaBytes, maxAgeMessages }
}

function isInlineMediaPart(part) {
  return part?.type === 'image_url' || part?.type === 'input_image' || part?.type === 'file' || part?.type === 'input_file'
}

function mediaNames(items) {
  return items.flatMap(item => Array.isArray(item?.content) ? item.content.filter(isInlineMediaPart) : [])
    .map(part => part.file?.filename ?? part.filename)
}

function estimateInlineMediaBytes(part) {
  const raw = part?.type === 'file' || part?.type === 'input_file'
    ? (part.file?.file_data ?? part.file_data ?? '')
    : (typeof part?.image_url === 'string' ? part.image_url : part?.image_url?.url ?? '')
  if (typeof raw !== 'string' || !raw) return 0
  if (raw.startsWith('data:')) {
    const comma = raw.indexOf(',')
    return comma >= 0 ? Math.floor((raw.length - comma - 1) * 0.75) : raw.length
  }
  return Buffer.byteLength(raw)
}

function pruneInlineMedia(messages, { maxImages = Infinity, maxMediaBytes = Infinity, maxAgeMessages = Infinity, keep: wanted, responses = false, reason }) {
  if (!Array.isArray(messages)) return { changed: false, messages, kept: 0, omitted: 0 }
  const minMessageIndex = Number.isFinite(maxAgeMessages) ? Math.max(0, messages.length - maxAgeMessages) : 0
  const locations = []
  for (let m = 0; m < messages.length; m++) {
    const content = messages[m]?.content
    if (!Array.isArray(content)) continue
    for (let p = 0; p < content.length; p++) {
      if (isInlineMediaPart(content[p])) {
        locations.push({ m, p, bytes: estimateInlineMediaBytes(content[p]) })
      }
    }
  }
  if (!locations.length) return { changed: false, messages, kept: 0, omitted: 0 }
  const keep = new Set()
  let kept = 0
  let keptBytes = 0
  for (let i = locations.length - 1; i >= 0; i--) {
    const loc = locations[i]
    if (loc.m < minMessageIndex || (wanted && !wanted(messages[loc.m].content[loc.p], loc.m))) continue
    if (kept < maxImages && (kept === 0 || keptBytes + loc.bytes <= maxMediaBytes)) {
      keep.add(`${loc.m}:${loc.p}`)
      kept++
      keptBytes += loc.bytes
    }
  }
  const omitted = locations.length - kept
  if (!omitted) return { changed: false, messages, kept, omitted: 0 }
  const nextMessages = messages.map((msg, m) => {
    if (!Array.isArray(msg?.content)) return msg
    let removedHere = 0
    const nextContent = []
    for (let p = 0; p < msg.content.length; p++) {
      const part = msg.content[p]
      if (isInlineMediaPart(part) && !keep.has(`${m}:${p}`)) {
        removedHere++
      } else {
        nextContent.push(part)
      }
    }
    if (!removedHere) return msg
    const textType = responses ? (msg?.role === 'assistant' ? 'output_text' : 'input_text') : 'text'
    nextContent.push({ type: textType, text: `[${removedHere} ${reason}]` })
    return { ...msg, content: nextContent }
  })
  return { changed: true, messages: nextMessages, kept, omitted }
}

// Web2API reuses an upload if the bytes and the file name match, but gives each unnamed image a new name.
function nameInlineImages(items, responses) {
  let named = false
  for (const item of items) {
    if (!Array.isArray(item?.content)) continue
    item.content = item.content.map(part => {
      if (part?.type !== 'image_url' && part?.type !== 'input_image') return part
      const data = part.image_url?.url ?? part.image_url
      const extension = /^data:image\/([a-z0-9]+)[^,]*;base64,/i.exec(data)?.[1]
      if (!extension) return part
      named = true
      const hash = createHash('sha256').update(data.slice(data.indexOf(',') + 1)).digest('hex')
      const file = { filename: hash.slice(0, 16) + '.' + extension, file_data: data }
      return responses ? { type: 'input_file', ...file } : { type: 'file', file }
    })
  }
  return named
}

// Agents replay every earlier image on each turn. Only those after the last reply are new to the model.
// Images that Web2API can reuse always stay.
function omitMedia(completion, { seenOnly = false, reusable, reason }) {
  const parsed = JSON.parse(completion.body)
  const field = completion.responses ? 'input' : 'messages'
  const items = parsed[field]
  if (!Array.isArray(items)) return
  const lastReply = items.findLastIndex(item => item?.role === 'assistant' || item?.type?.endsWith('_call'))
  const pruned = pruneInlineMedia(items, {
    keep: (part, index) => (seenOnly && index > lastReply) || reusable(part.file?.filename ?? part.filename),
    responses: completion.responses,
    reason,
  })
  completion.media = mediaNames(pruned.messages)
  if (!pruned.changed) return
  parsed[field] = pruned.messages
  completion.body = JSON.stringify(parsed)
}

function reasoningLevel(request) {
  return typeof request.reasoning === 'string' ? request.reasoning : request.reasoning?.effort
}

async function* responseChunks(body, limit, timer) {
  let size = 0
  for await (const chunk of body) {
    timer?.refresh()
    size += chunk.length
    if (size > limit) throw new Error('Response too large')
    yield chunk
  }
}

function checkMetadata(reply, request) {
  if (reply.error?.code === deliveryError.code) throw new UnverifiedDelivery()
  if (reply.error?.code === 'rate_limit_exceeded') {
    throw new RateLimit(/Please try again in ([1-9]\d{0,8})s\.$/.exec(reply.error.message)?.[1])
  }
  if (isContextError(reply.error)) throw new ContextOverflow(contextError.message)
  if (reply.error && isAttachmentErrorText(reply.error.message)) {
    throw new AttachmentError('HTTP 502', 502, 'Model endpoint returned HTTP 502')
  }
  const effort = request.reasoning_effort ?? reasoningLevel(request) ?? request.extra_body?.google?.thinking_config?.thinking_level
  if (reply.error || (reply.model != null && reply.model !== request.model) ||
      (effort != null && ((reply.thinking_level != null && reply.thinking_level !== effort) ||
        (reply.reasoning?.effort != null && reply.reasoning.effort !== effort) ||
        (reply.reasoning_effort != null && reply.reasoning_effort !== effort)))) {
    throw new Error('Model error or mismatched model metadata')
  }
}

function validateArguments(value, schema) {
  const args = typeof value === 'string' && JSON.parse(value)
  if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Invalid tool arguments')
  validateToolArguments(schema, args)
}

function validateCalls(calls, finish, request) {
  if (finish === 'length' && calls.length) throw new OutputLimit('Incomplete response')
  if (!['stop', 'length', 'content_filter', 'tool_calls'].includes(finish) ||
      (finish === 'tool_calls') !== (calls.length > 0)) throw new Error('Incomplete response')
  if (request.relaxToolValidation) {
    // Internal Agent Loop requests let ToolRegistry.execute() report unknown names or schema errors back to the model.
    const seen = new Set()
    for (const call of calls) {
      if (typeof call.id !== 'string' || !call.id.trim() || seen.has(call.id) || call.type !== 'function' ||
          typeof call.function?.name !== 'string' || !call.function.name) throw new Error('Invalid tool call')
      seen.add(call.id)
    }
    return
  }
  const required = request.tool_choice?.function?.name ?? request.tool_choice?.custom?.name
  const requiredKind = request.tool_choice?.type
  if (!calls.length && (required || requiredKind || request.tool_choice === 'required')) {
    throw new Error('Missing tool call')
  }
  if (!calls.length) return
  const allowed = new Map()
  for (const tool of request.tools ?? []) {
    if (tool?.type === 'custom' && typeof tool.custom?.name === 'string' && tool.custom.name) {
      allowed.set('custom:' + tool.custom.name, { kind: 'custom' })
    } else if (typeof tool?.function?.name === 'string' && tool.function.name) {
      allowed.set('function:' + tool.function.name, { kind: 'function', parameters: tool.function?.parameters })
    }
  }
  const seen = new Set()
  for (const call of calls) {
    const isCustom = call.type === 'custom'
    const name = isCustom ? call.custom?.name : call.function?.name
    const entry = typeof name === 'string' ? allowed.get(call.type + ':' + name) : undefined
    if (typeof call.id !== 'string' || !call.id.trim() || seen.has(call.id) ||
        !['function', 'custom'].includes(call.type) || !entry ||
        request.tool_choice === 'none' || (requiredKind && requiredKind !== call.type) ||
        (required && required !== name)) throw new Error('Invalid tool call')
    if (isCustom) {
      if (typeof call.custom?.input !== 'string') throw new Error('Invalid custom tool input')
    } else if (!call.unparsed) {
      validateArguments(call.function.arguments, entry.parameters)
    }
    seen.add(call.id)
  }
}

function appendToolPart(calls, part) {
  if (!Number.isInteger(part.index) || part.index < 0 || part.index > calls.length) throw new Error('Invalid index')
  if (part.index === calls.length) {
    if (part.type === 'custom') {
      calls.push({ id: part.id, type: 'custom', custom: { name: part.custom?.name, input: '' } })
    } else {
      calls.push({ id: part.id, type: part.type, function: { name: part.function?.name, arguments: '' } })
    }
  }
  const call = calls[part.index]
  if ((part.id && part.id !== call.id) || (part.type && part.type !== call.type)) {
    throw new Error('Inconsistent tool call')
  }
  if (call.type === 'custom') {
    const input = part.custom?.input ?? ''
    if ((part.custom?.name && part.custom.name !== call.custom.name) || typeof input !== 'string') {
      throw new Error('Inconsistent tool call')
    }
    call.custom.input += input
  } else {
    const args = part.function?.arguments ?? ''
    if ((part.function?.name && part.function.name !== call.function.name) || typeof args !== 'string') {
      throw new Error('Inconsistent tool call')
    }
    call.function.arguments += args
  }
}

// Web2API fails the whole reply when a non-string argument is not valid JSON. If the declared type also allows a
// string, it returns such an argument as written, and valid arguments keep their type.
function takesOnlyJson(property) {
  const types = [property?.type ?? []].flat()
  return types.length > 0 && !types.includes('string') &&
    !['$ref', 'anyOf', 'oneOf', 'allOf', 'enum', 'const'].some(key => key in property)
}

function allowRawArguments(tools) {
  return tools.map(tool => {
    const parameters = tool?.type === 'function' ? tool.function?.parameters : undefined
    if (!parameters?.properties || typeof parameters.properties !== 'object') return tool
    const properties = Object.fromEntries(Object.entries(parameters.properties).map(([name, property]) =>
      [name, takesOnlyJson(property) ? { ...property, type: [property.type, 'string'].flat() } : property]))
    return { ...tool, function: { ...tool.function, parameters: { ...parameters, properties } } }
  })
}

// Put arguments that came back as written into the call unquoted. The client then sees the model's own JSON, valid or
// not, and can report the mistake to the model instead of losing the turn.
function restoreRawArguments(calls, pending, tools) {
  const restored = new Map()
  for (const [index, call] of calls.entries()) {
    const properties = call.type === 'function' &&
      tools.find(tool => tool?.type === 'function' && tool.function?.name === call.function.name)?.function.parameters?.properties
    if (!properties) continue
    const args = Object.entries(JSON.parse(call.function.arguments))
    const isRaw = ([name, value]) =>
      typeof value === 'string' && Object.hasOwn(properties, name) && takesOnlyJson(properties[name])
    const raw = args.filter(isRaw)
    if (!raw.length) continue
    const members = args.filter(arg => !isRaw(arg)).map(([name, value]) => JSON.stringify(name) + ':' + JSON.stringify(value))
    members.push(...raw.map(([name, value]) => JSON.stringify(name) + ':' + value))
    // Clients repair stray backslashes, which would turn an unescaped \b or \f into a control character in a file.
    const repairable = !raw.some(([, value]) => /\\[bf]/.test(value))
    call.function.arguments = '{' + members.join(',') + (repairable ? '}' : '')
    call.unparsed = true
    restored.set(index, call.function.arguments)
  }
  if (!restored.size) return
  for (const [position, data] of pending.entries()) {
    const chunk = JSON.parse(data)
    const parts = (chunk.choices[0]?.delta?.tool_calls ?? []).filter(part => restored.has(part.index))
    for (const part of parts) {
      part.function = { ...part.function, arguments: restored.get(part.index) }
      restored.set(part.index, '')
    }
    if (parts.length) pending[position] = JSON.stringify(chunk)
  }
}

// Gemini Web only exposes short headings of its reasoning. On request, ask the model to explain its thinking first.
function requestThoughts(messages, language) {
  const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(language)
  const text = '# Visible thinking\n' +
    `Begin every reply, including replies that call tools, with <think>...</think>. Inside, write 2 to 5 natural sentences in ${name}: ` +
    'what you learned from the latest message or tool result, what you are weighing, and what you will do next and why. Be specific. ' +
    'After </think>, continue with the normal answer or tool call. The user sees this block separately, ' +
    'so do not mention these tags or repeat its content in the answer.'
  const [first, ...rest] = messages
  if (first?.role !== 'system' && first?.role !== 'developer') return [{ role: 'system', content: text }, ...messages]
  const content = Array.isArray(first.content)
    ? [...first.content, { type: 'text', text }] : (first.content ?? '') + '\n\n' + text
  return [{ ...first, content }, ...rest]
}

// Moves a leading <think> block from content to reasoning_content, even if the tags are split across chunks.
// Gemini Web's own headings are dropped: they are mostly English and clients show the first line as the summary.
export function createThoughtSplitter() {
  const open = '<think>'
  const close = '</think>'
  let state = 'start'
  let held = ''
  let thoughts = ''
  function split(text, last) {
    const parts = []
    held += text
    if (state === 'start') {
      const lead = held.trimStart()
      if (lead.startsWith(open)) {
        state = 'thinking'
        held = lead.slice(open.length)
      } else if (last || !open.startsWith(lead)) state = 'answer'
      else return parts
    }
    if (state === 'thinking') {
      if (!thoughts) held = held.trimStart()
      const end = held.indexOf(close)
      let size = end
      if (end < 0) {
        // Keep a possible partial closing tag for the next chunk.
        let partial = last ? 0 : Math.min(close.length - 1, held.length)
        while (partial && !close.startsWith(held.slice(-partial))) partial--
        size = held.length - partial
      }
      if (size > 0) parts.push({ reasoning_content: held.slice(0, size) })
      thoughts += held.slice(0, size)
      held = held.slice(size)
      if (end >= 0) {
        state = 'gap'
        held = held.slice(close.length)
      }
    }
    if (state === 'gap') {
      held = held.trimStart()
      if (held) state = 'answer'
    }
    if (state === 'answer' && held) {
      parts.push({ content: held })
      held = ''
    }
    return parts
  }
  return chunk => {
    const choice = chunk.choices?.[0]
    if (!choice) return [chunk]
    const { reasoning_content: heading, ...visible } = choice.delta ?? {}
    const { content, ...delta } = visible
    const last = !!(choice.finish_reason || delta.tool_calls)
    if ((state === 'answer' && !held) || (typeof content !== 'string' && !last)) {
      return [heading ? { ...chunk, choices: [{ ...choice, delta: visible }] } : chunk]
    }
    const parts = split(content ?? '', last)
    // Never end with an empty answer because the closing tag or the text after it is missing.
    if ((state === 'thinking' || state === 'gap') && choice.finish_reason === 'stop') parts.push({ content: thoughts })
    if (last || Object.keys(delta).length) parts.push(delta)
    return parts.map((part, i) => ({
      ...chunk, choices: [{ ...choice, delta: part, finish_reason: i === parts.length - 1 ? choice.finish_reason : null }],
    }))
  }
}

// Hold tool calls until both the finish reason and [DONE] have been validated.
export async function relayStream(body, request, write, timer, ping, trace, splitThoughts) {
  const calls = []
  const pending = []
  let finish
  let output = false
  async function release() {
    if (request.rawArguments) restoreRawArguments(calls, pending, request.tools)
    validateCalls(calls, finish, request)
    if (output) trace?.first()
    for (const event of pending) {
      const blocked = write(event)
      if (blocked?.then) await blocked
    }
    await write('[DONE]')
    return streamEnd
  }
  const complete = await readSSE(body, timer, ping, data => {
    if (data === '[DONE]') return release()
    const chunk = JSON.parse(data)
    trace?.observe(chunk)
    checkMetadata(chunk, request)
    if (!splitThoughts) return relay(chunk, data)
    return (async () => {
      for (const part of splitThoughts(chunk)) await relay(part, JSON.stringify(part))
    })()
  }, write.flush)
  function relay(chunk, data) {
    if (!Array.isArray(chunk.choices) || chunk.choices.length > 1) throw new Error('Invalid chunk')
    const choice = chunk.choices[0]
    const delta = choice?.delta
    if (choice) {
      if (choice.index !== 0 || finish || delta?.function_call) throw new Error('Invalid choice')
      for (const part of delta?.tool_calls ?? []) appendToolPart(calls, part)
      finish = choice.finish_reason
      if (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.refusal || calls.length) output = true
    }
    if (calls.length || finish) pending.push(data)
    else {
      if (output) trace?.first()
      return write(data, delta)
    }
  }
  if (!complete) throw new TruncatedStream('Missing stream terminator')
  return finish
}

function allowedTool(item, request, kind) {
  if (typeof item.name !== 'string' || !item.name) return false
  const choice = request.tool_choice
  if (choice?.type && choice.type !== kind) return false
  if (choice?.name && choice.name !== item.name) return false
  const tools = item.namespace
    ? request.tools?.find(tool => tool.type === 'namespace' && tool.name === item.namespace)?.tools
    : request.tools
  return tools?.find(tool => tool.type === kind && tool.name === item.name)
}

function allowedNativeTool(request, kind) {
  const choice = request.tool_choice
  if (choice?.name) return false
  if (choice?.type && choice.type !== kind) return false
  return !!request.tools?.some(tool => tool?.type === kind)
}

function isNonEmptyStringArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every(entry => typeof entry === 'string')
}

function validateNativeResponsesItem(item, request) {
  if (item.type === 'local_shell_call' && allowedNativeTool(request, 'local_shell')) {
    const action = item.action
    if (!action || action.type !== 'exec' || !isNonEmptyStringArray(action.command) ||
        (action.env != null && (typeof action.env !== 'object' || Array.isArray(action.env)))) {
      throw new Error('Invalid local_shell_call payload')
    }
    return true
  }
  if (item.type === 'shell_call' && allowedNativeTool(request, 'shell')) {
    if (!item.action || !isNonEmptyStringArray(item.action.commands)) {
      throw new Error('Invalid shell_call payload')
    }
    return true
  }
  if (item.type === 'apply_patch_call' && allowedNativeTool(request, 'apply_patch')) {
    const op = item.operation
    if (!op || !['create_file', 'update_file', 'delete_file'].includes(op.type) ||
        typeof op.path !== 'string' || !op.path ||
        (op.type !== 'delete_file' && typeof op.diff !== 'string')) {
      throw new Error('Invalid apply_patch_call payload')
    }
    return true
  }
  if (item.type === 'computer_call') {
    if (allowedNativeTool(request, 'computer')) {
      if (!Array.isArray(item.actions) || !item.actions.length ||
          !item.actions.every(a => a && typeof a === 'object' && typeof a.type === 'string' && a.type)) {
        throw new Error('Invalid computer_call actions')
      }
      return true
    }
    if (allowedNativeTool(request, 'computer_use_preview')) {
      if (!item.action || typeof item.action !== 'object' || typeof item.action.type !== 'string' || !item.action.type) {
        throw new Error('Invalid computer_call action')
      }
      return true
    }
  }
  return false
}

function validateResponse(reply, request) {
  checkMetadata(reply, request)
  if (!['completed', 'incomplete'].includes(reply.status) || !Array.isArray(reply.output)) {
    throw new Error('Invalid response')
  }
  const seen = new Set()
  const seenMcp = new Set()
  let hosted = false
  for (const item of reply.output) {
    if (['message', 'reasoning'].includes(item.type)) continue
    if (request.tool_choice === 'none' || (item.status != null && item.status !== 'completed')) {
      throw new Error('Unexpected or incomplete tool call')
    }
    if (item.type === 'web_search_call' && request.tools?.some(t => t.type === 'web_search') &&
        (!request.tool_choice?.type || request.tool_choice.type === 'web_search')) {
      hosted = true
      continue
    }
    if (item.type === 'mcp_call' && allowedNativeTool(request, 'mcp')) {
      if (reply.status !== 'completed' || typeof item.id !== 'string' || !item.id.trim() ||
          seenMcp.has(item.id) || typeof item.name !== 'string' || !item.name ||
          typeof item.server_label !== 'string' || !item.server_label) {
        throw new Error('Invalid mcp_call')
      }
      seenMcp.add(item.id)
      hosted = true
      continue
    }
    if (reply.status !== 'completed' || typeof item.call_id !== 'string' ||
        !item.call_id.trim() || seen.has(item.call_id)) {
      throw new Error('Invalid tool call')
    }
    const tool = allowedTool(item, request, 'function')
    if (item.type === 'function_call' && tool) {
      validateArguments(item.arguments, tool.parameters)
    } else if (item.type === 'custom_tool_call' && allowedTool(item, request, 'custom')) {
      if (typeof item.input !== 'string') throw new Error('Invalid custom tool input')
    } else if (!validateNativeResponsesItem(item, request)) {
      throw new Error('Invalid tool call')
    }
    seen.add(item.call_id)
  }
  if (!seen.size && !hosted && (request.tool_choice === 'required' || request.tool_choice?.type)) throw new Error('Missing tool call')
}

function hasOutput(item) {
  if (item.type !== 'message' && item.type !== 'reasoning') return true
  return item.content?.some(part => part.text || part.refusal) || item.summary?.some(part => part.text)
}

function canStreamBeforeCompletion(event) {
  if (event.type === 'response.created' || event.type === 'response.in_progress') {
    return !event.response?.output?.length
  }
  if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
    return ['message', 'reasoning'].includes(event.item?.type)
  }
  return /^response\.(content_part|output_text|reasoning_summary_part|reasoning_summary_text|reasoning_text|refusal)\.(added|delta|done)$/.test(event.type)
}

async function emitValidatedTools(output, emit) {
  for (const [output_index, item] of output.entries()) {
    if (['message', 'reasoning'].includes(item.type)) continue
    if (item.type === 'web_search_call' || item.type === 'mcp_call') {
      await emit({ type: 'response.output_item.done', output_index, item })
      continue
    }
    if (!['function_call', 'custom_tool_call'].includes(item.type)) {
      await emit({ type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress' } })
      await emit({ type: 'response.output_item.done', output_index, item })
      continue
    }
    const field = item.type === 'function_call' ? 'arguments' : 'input'
    const prefix = 'response.' + item.type + '_' + field
    const ref = { output_index, item_id: item.id }
    await emit({ type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress', [field]: '' } })
    await emit({ type: prefix + '.delta', ...ref, delta: item[field] })
    await emit({ type: prefix + '.done', ...ref, name: item.name, [field]: item[field] })
    await emit({ type: 'response.output_item.done', output_index, item })
  }
}

// Only release executable items from the validated terminal snapshot, never from partial deltas.
async function relayResponses(body, completion, write, timer, trace) {
  const { request } = completion
  let sequence = 0
  const emit = event => {
    completion.sentData = true
    return write('event: ' + event.type + '\ndata: ' +
      JSON.stringify({ ...event, sequence_number: sequence++ }) + '\n\n')
  }
  async function release(event) {
    validateResponse(event.response, request)
    if (event.type !== 'response.' + event.response.status) throw new Error('Invalid status')
    if (event.response.output.some(hasOutput)) trace.first()
    await emitValidatedTools(event.response.output, emit)
    await emit(event)
    return streamEnd
  }
  const complete = await readSSE(body, timer, () => write(': ping\n\n'), data => {
    const event = JSON.parse(data)
    trace.observe(event)
    checkMetadata(event, request)
    if (event.response) checkMetadata(event.response, request)
    if (event.type === 'response.completed' || event.type === 'response.incomplete') return release(event)
    if (event.type === 'response.failed' || event.type === 'error') throw new Error('Response failed')
    if (canStreamBeforeCompletion(event)) {
      if (event.delta || event.text || event.part?.text || (event.item && hasOutput(event.item))) trace.first()
      return emit(event)
    }
  }, write.flush)
  if (!complete) throw new TruncatedStream('Missing response terminator')
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

function fail(res, status, message) {
  if (!res.headersSent) return json(res, status, { error: { message } })
  if (res.req.url === '/v1/chat/completions') {
    res.end('data: ' + JSON.stringify({ error: { status, message } }) + '\n\n')
  } else {
    res.destroy()
  }
}

async function readCompletionRequest(req, res, models, effort, refresh) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) return fail(res, 413, 'Request too large')
    chunks.push(chunk)
  }
  let body = Buffer.concat(chunks, size)
  let request
  try {
    request = JSON.parse(body)
  } catch {
    return fail(res, 400, 'Invalid JSON')
  }
  const responses = req.url === '/v1/responses'
  if (responses) {
    if (!(typeof request?.input === 'string' || Array.isArray(request?.input)) || request.background) {
      return fail(res, 400, 'Expected foreground Responses input')
    }
  } else {
    const hasMessages = Array.isArray(request?.messages) && request.messages.length > 0
    if (!hasMessages || (request.n != null && request.n !== 1)) {
      return fail(res, 400, 'Expected messages and a single completion')
    }
  }
  const reasoning = reasoningLevel(request)
  const other = responses ? request.reasoning_effort : reasoning
  const config = responses ? undefined : request.extra_body?.google?.thinking_config
  // Web2API applies the last nonempty configuration update after the top-level effort.
  const override = responses && Array.isArray(request.input)
    ? request.input.findLast(item => item?.type === 'configuration_update' && item.reasoning?.effort)?.reasoning.effort
    : config?.thinking_level
  const level = effort ?? (responses ? reasoning : request.reasoning_effort) ?? other ?? override
  const supportsRequest = model => model.id === request.model && (level == null || model.efforts.includes(level))
  let model = models.find(supportsRequest)
  if (!model && refresh && typeof request.model === 'string' && request.model.startsWith('gemini-')) {
    // A new account can change both the model IDs and the allowed thinking levels.
    await refresh(true).catch(() => {})
    model = models.find(supportsRequest)
  } else {
    void refresh?.()
  }
  if (!model || (other != null && other !== level) ||
      (override != null && override !== level) || (config?.thinking_budget != null && level != null)) {
    return fail(res, 400, 'Unknown model or unsupported thinking level')
  }
  let bodyMutated = false
  let media = []
  const mediaField = responses ? 'input' : 'messages'
  if (Array.isArray(request[mediaField])) {
    const pruned = pruneInlineMedia(request[mediaField], {
      ...inlineMediaLimits(),
      responses,
      reason: 'earlier inline image(s) omitted to stay within attachment limits',
    })
    if (pruned.changed) {
      request[mediaField] = pruned.messages
      bodyMutated = true
    }
    if (nameInlineImages(request[mediaField], responses)) bodyMutated = true
    media = mediaNames(request[mediaField])
  }
  if (effort || (responses && other != null && reasoning == null)) {
    if (responses) {
      request.reasoning = typeof request.reasoning === 'string' ? { effort: level } : { ...request.reasoning, effort: level }
    } else request.reasoning_effort = effort
    bodyMutated = true
  }
  const language = req.headers['x-gwb-thoughts']
  const thoughts = !responses && !!request.stream && level != null && level !== 'off' && /^[a-z]{2,3}$/.test(language ?? '')
  if (thoughts) {
    request.messages = requestThoughts(request.messages, language)
    bodyMutated = true
  }
  const rawArguments = !responses && !!request.stream && Array.isArray(request.tools) &&
    req.headers['x-gwb-raw-arguments'] === '1'
  if (rawArguments) body = JSON.stringify({ ...request, tools: allowRawArguments(request.tools) })
  else if (bodyMutated) body = JSON.stringify(request)
  // Replies are still checked against the declared tools.
  request.rawArguments = rawArguments
  // Preserve the resolved level for validation and metrics after dropping the input history.
  if (level != null) request.reasoning_effort = level
  const stateful = !!(request.previous_response_id || request.conversation || request.conversation_id || request.store ||
    (Array.isArray(request.input) && request.input.some(item => item?.type === 'item_reference')))
  // Keep the wire body for retries, but release duplicate prompt data.
  delete request.messages
  delete request.input
  const budget = Math.min(Number(req.headers['x-gwb-wait']) || 0, 7200)
  return { body, request, responses, model, budget, stateful, media, thoughts, sentData: false }
}

async function handleHttpError(response, completion) {
  const { status } = response
  const unavailable = [502, 503, 504].includes(status)
  let transient = unavailable
  let rawErrorText = null
  if (unavailable || [400, 404, 413, 422].includes(status)) {
    const text = await readText(responseChunks(response.body, 64 * 1024)).catch(() => null)
    rawErrorText = text
    let detail
    if (text === null) transient = false
    else if (text.trim()) {
      try {
        detail = JSON.parse(text)
        const code = detail?.error?.code ?? detail?.error?.type
        transient = (detail && typeof detail === 'object' && !Object.keys(detail).length) ||
          ['server_error', 'service_unavailable', 'bad_gateway', 'gateway_timeout'].includes(code)
      } catch {
        if (/^\s*[\[{]/.test(text) || response.headers.get('content-type')?.includes('json')) transient = false
      }
    }
    if (status === 404 && completion.responses && completion.request.previous_response_id &&
        (detail?.error?.code === 'not_found' || detail?.error?.type === 'not_found')) throw new MissingResponse()
    if (detail?.error?.code === deliveryError.code) throw new UnverifiedDelivery()
    if (status !== 404 && isContextError(detail?.error)) throw new ContextOverflow(contextError.message, { cause: status })
  } else {
    await response.body?.cancel()
  }
  const header = response.headers.get('retry-after')
  const retry = [429, 503].includes(status) && /^[1-9]\d{0,8}$/.test(header) ? header : undefined
  if (status === 429 && retry) throw new RateLimit(retry)
  const message = 'Model endpoint returned HTTP ' + status + (retry ? '. Retry after ' + retry + ' seconds.' : '')
  if (status === 502 && isAttachmentErrorText(rawErrorText)) {
    throw new AttachmentError('HTTP 502', status, message, retry)
  }
  const Failure = unavailable && transient ? Unavailable : EndpointError
  throw new Failure('HTTP ' + status, status, message, retry)
}

function relayChat(body, completion, write, timer, trace) {
  let pendingRole
  function send(data, delta) {
    // Gemini-Web2API may send an empty role before a cooldown or attachment failure. It is not output, so a retry
    // is still safe. Hold it if the client can wait out a cooldown, otherwise forward it once to open the stream.
    if (!completion.sentData && delta?.role === 'assistant' && !delta.content &&
        Object.keys(delta).every(key => key === 'role' || key === 'content')) {
      if (completion.budget > 0) {
        pendingRole = data
        return
      }
      if (completion.sentRole) return
      completion.sentRole = true
      return write('data: ' + data + '\n\n')
    }
    const role = pendingRole ? 'data: ' + pendingRole + '\n\n' : ''
    pendingRole = undefined
    completion.sentData = true
    return write(role + 'data: ' + data + '\n\n')
  }
  send.flush = write.flush
  return relayStream(body, completion.request, send, timer, () => write(': ping\n\n'), trace,
    completion.thoughts ? createThoughtSplitter() : undefined)
}

function canRetryCooldown(error, completion) {
  if (!(error instanceof RateLimit) || !error.retry) return false
  if (completion.responses || !completion.request.stream || completion.sentData) return false
  return Number(error.retry) <= completion.budget
}

export async function openProvider(url, key, models, {
  port = 0, token = randomUUID(), effort, updating, refresh, dashboard, agent, allowUnvalidatedToolCalls = false,
  uploadPacing, defaultHeaders = {},
} = {}) {
  if (agent != null) {
    if (!agent || typeof agent !== 'object' || typeof agent.token !== 'string' || !agent.token ||
        agent.token === token || agent.token === key) {
      throw new Error('Agent endpoint requires a dedicated non-empty agent token separate from inference credentials')
    }
    if (!agent.registry || typeof agent.registry.definitions !== 'function' || typeof agent.registry.execute !== 'function') {
      throw new Error('Agent endpoint requires a valid ToolRegistry')
    }
  }
  const internalSecret = agent ? randomUUID() : null
  const monitor = createMonitor()
  const { idleTimeout, fallback } = settings(key, token)
  const enter = createBreaker()
  const uploads = createUploadPacer(uploadPacing)
  const primary = { url, key }
  let lastIssue
  let active = 0
  let waiting = 0
  const report = (reason, model, retryAt) => {
    lastIssue = { at: new Date().toISOString(), reason, model, retryAt }
    console.error('[bridge]', lastIssue.at, model, reason, retryAt ?? '')
  }

  async function forward(completion, res, client, trace, endpoint) {
    const { request, body, responses } = completion
    const startedAt = performance.now()
    const attempt = new AbortController()
    const signal = AbortSignal.any([client, attempt.signal])
    const timer = setTimeout(() => attempt.abort(), idleTimeout)
    let response
    try {
      response = await fetch(endpoint.url + (responses ? '/responses' : '/chat/completions'), {
        method: 'POST', body, redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', ...(endpoint.key && { Authorization: 'Bearer ' + endpoint.key }) },
      })
      if (!response.ok) return await handleHttpError(response, completion)
      const provider = response.headers.get('x-provider-model')
      if (provider) trace.observe({ provider_model: provider }, true)

      // Even a partial first JSON object might contain output we cannot yet classify.
      completion.started = true
      if (request.stream) {
        if (!res.headersSent) res.setHeader('Content-Type', 'text/event-stream')
        const write = streamWriter(res, signal, trace)
        if (responses) {
          await relayResponses(response.body, completion, write, timer, trace)
        } else {
          const finish = await relayChat(response.body, completion, write, timer, trace)
          if (finish === 'length') report('output_limit', request.model)
        }
        // Record before the reply ends, because the client may send the next turn at once.
        if (endpoint === primary) uploads.accepted(completion.media, startedAt)
        return res.end()
      }

      const reply = await readJSON(responseChunks(response.body, maxBytes, timer))
      trace.observe(reply)
      if (responses) {
        validateResponse(reply, request)
        if (reply.output.some(hasOutput)) trace.first()
      } else {
        checkMetadata(reply, request)
        const [choice] = reply.choices
        if (reply.choices.length !== 1 || choice.message.function_call) throw new Error('Invalid choice')
        if (choice.finish_reason === 'length') report('output_limit', request.model)
        validateCalls(choice.message.tool_calls ?? [], choice.finish_reason, request)
        if (choice.message.content || choice.message.tool_calls?.length || choice.message.reasoning_content ||
            choice.message.reasoning || choice.message.refusal) trace.first()
      }
      json(res, 200, reply)
    } catch (error) {
      if (attempt.signal.aborted && res.writableNeedDrain) {
        res.destroy()
        throw error
      }
      if (attempt.signal.aborted && (!response || response.ok)) {
        throw new Unavailable('idle_timeout', 504, 'Model endpoint timed out.')
      }
      if (!response && ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code)) {
        throw new Unavailable('connection_refused', 503, 'Model endpoint unavailable. Check the local backend.')
      }
      throw error
    } finally {
      clearTimeout(timer)
      attempt.abort()
    }
  }

  async function pause(ms, reason, modelId, res, signal) {
    report(reason, modelId, new Date(Date.now() + ms).toISOString())
    if (!res.headersSent) res.setHeader('Content-Type', 'text/event-stream')
    waiting++
    try {
      for (let remaining = ms; remaining > 0; remaining -= 15000) {
        await writeSSE(res, ': ping\n\n', signal)
        await delay(Math.min(15000, remaining), undefined, { signal })
      }
    } finally {
      waiting--
    }
  }

  // Google rejects uploads once an account sends too many, then accepts about one a minute. While that lasts, send
  // only new images, one request at a time, and drop an image only when waiting did not help.
  async function forwardPaced(completion, res, signal, trace) {
    const { request } = completion
    const canWait = !!request.stream && !completion.responses
    for (let failures = 0; ; completion.started = false) {
      const { reusable } = uploads
      if (completion.media.length && uploads.limited()) {
        omitMedia(completion, { seenOnly: true, reusable, reason: 'earlier inline image(s) omitted while uploads are limited; reopen the file if needed' })
        if (!completion.media.every(reusable)) {
          const ms = failures > 1 ? undefined : uploads.reserve(canWait)
          if (ms === undefined) {
            report('attachment_fallback', request.model)
            omitMedia(completion, { reusable, reason: 'inline image(s) omitted after upstream attachment failure' })
          } else if (ms) await pause(ms, 'attachment_wait', request.model, res, signal)
        }
        if (failures) trace.retry(completion.body)
      }
      try {
        return await forward(completion, res, signal, trace, primary)
      } catch (error) {
        if (!(error instanceof AttachmentError) || !completion.media.length || completion.sentData ||
            (res.headersSent && !request.stream)) throw error
        failures++
        uploads.rejected(completion.media)
      }
    }
  }

  async function recover(completion, res, signal, trace) {
    const { request, model } = completion
    let finish
    try {
      finish = enter(model)
      try {
        await forwardPaced(completion, res, signal, trace)
      } catch (error) {
        if (!canRetryCooldown(error, completion)) throw error
        await pause(Number(error.retry) * 1000, 'cooldown', request.model, res, signal)
        trace.retry()
        await forwardPaced(completion, res, signal, trace)
      }
      finish('success')
    } catch (error) {
      const unavailable = error instanceof Unavailable
      finish?.(signal.aborted ? 'cancelled' : unavailable ? 'failure' : 'success')
      if (!unavailable || !fallback || completion.noFallback || signal.aborted || completion.started ||
          completion.stateful || res.headersSent ||
          request.tools?.some(tool => !['function', 'custom', 'namespace'].includes(tool.type))) throw error
      report(error.reason, request.model)
      const body = JSON.stringify({ ...JSON.parse(completion.body), model: fallback.model })
      trace.fallback(body)
      const next = { ...completion, body, request: { ...request, model: fallback.model } }
      await forward(next, res, signal, trace, fallback)
    }
  }

  function handleCompletionError(error, res, modelId) {
    if (error instanceof ContextOverflow || error instanceof RateLimit || error instanceof MissingResponse || error instanceof UnverifiedDelivery) {
      let detail = contextError
      if (error instanceof UnverifiedDelivery) detail = deliveryError
      if (error instanceof RateLimit) detail = { code: 'rate_limit_exceeded', message: error.message }
      if (error instanceof MissingResponse) detail = {
        type: 'invalid_request_error', code: 'previous_response_not_found', param: 'previous_response_id',
        message: 'Previous response not found. Resend the full conversation history without previous_response_id.',
      }
      report(detail.code, modelId, error.retry && new Date(Date.now() + Number(error.retry) * 1000).toISOString())
      if (!res.headersSent) {
        if (error.retry) res.setHeader('Retry-After', error.retry)
        const status = error instanceof RateLimit ? 429 : error instanceof UnverifiedDelivery ? 422 : error.cause ?? 400
        json(res, status, { error: detail })
      } else {
        const responses = res.req.url === '/v1/responses'
        const event = responses ? { type: 'response.failed', response: { status: 'failed', error: detail } } : { error: detail }
        res.end((responses ? 'event: response.failed\n' : '') + 'data: ' + JSON.stringify(event) + '\n\n')
      }
      return detail.code
    }
    if (error instanceof EndpointError) {
      report(error.reason, modelId, error.retry && new Date(Date.now() + Number(error.retry) * 1000).toISOString())
      if (error.retry && !res.headersSent) res.setHeader('Retry-After', error.retry)
      fail(res, error.status, error.message)
      return error.reason
    }
    const reason = error instanceof OutputLimit ? 'output_limit'
      : error instanceof TruncatedStream ? 'truncated_stream' : 'invalid_or_interrupted_response'
    report(reason, modelId)
    fail(res, 502, error instanceof OutputLimit ? 'Tool call exceeded the output limit. Split the operation into smaller steps.'
      : 'Model endpoint returned HTTP 502: failed or invalid completion')
    return reason
  }

  async function handleAgentRequest(req, res, gatewayBase) {
    if (!agent || req.method !== 'POST') return fail(res, 404, 'Unknown endpoint')
    if (req.headers.authorization !== 'Bearer ' + agent.token) return fail(res, 401, 'Unauthorized')
    if (updating?.()) return fail(res, 503, 'Gateway update in progress. Retry shortly.')

    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > maxBytes) return fail(res, 413, 'Request too large')
      chunks.push(chunk)
    }
    let request
    try {
      request = JSON.parse(Buffer.concat(chunks, size))
    } catch {
      return fail(res, 400, 'Invalid JSON')
    }
    if (!Array.isArray(request?.messages) || !request.messages.length || (request.n != null && request.n !== 1)) {
      return fail(res, 400, 'Expected messages and a single completion')
    }
    const reasoning = reasoningLevel(request)
    const config = request.extra_body?.google?.thinking_config
    const override = config?.thinking_level
    const level = effort ?? request.reasoning_effort ?? reasoning ?? override
    const supportsRequest = m => m.id === request.model && (level == null || m.efforts.includes(level))
    let model = models.find(supportsRequest)
    if (!model && refresh && typeof request.model === 'string' && request.model.startsWith('gemini-')) {
      await refresh(true).catch(() => {})
      model = models.find(supportsRequest)
    } else {
      void refresh?.()
    }
    if (!model || (reasoning != null && reasoning !== level) ||
        (override != null && override !== level) || (config?.thinking_budget != null && level != null)) {
      return fail(res, 400, 'Unknown model or unsupported thinking level')
    }
    const configuredMaxSteps = agent.maxSteps ?? 25
    const requestedSteps = request.max_steps == null ? configuredMaxSteps : Number(request.max_steps)
    if (!Number.isInteger(requestedSteps) || requestedSteps < 1 || requestedSteps > configuredMaxSteps) {
      return fail(res, 400, `max_steps must be an integer from 1 to ${configuredMaxSteps}`)
    }

    active++
    const abort = new AbortController()
    const onClose = () => {
      if (!res.writableFinished) abort.abort()
    }
    res.once('close', onClose)

    const id = 'chatcmpl_agent_' + randomUUID()
    const created = Math.floor(Date.now() / 1000)
    const emitEvents = req.headers['x-gwb-agent-events'] === '1'
    const stream = request.stream === true

    try {
      let writeQueue = Promise.resolve()
      function enqueueSSE(payload) {
        if (!stream || abort.signal.aborted || res.destroyed) return
        writeQueue = writeQueue.then(async () => {
          if (abort.signal.aborted || res.destroyed) return
          if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
          await writeSSE(res, payload, abort.signal)
        }).catch(() => {})
      }

      if (stream) {
        enqueueSSE('data: ' + JSON.stringify({
          id, object: 'chat.completion.chunk', created, model: model.id,
          choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
        }) + '\n\n')
      }

      // Route agent turns through an internal proxy fetch that attaches the internal no-fallback secret.
      let streamedText = false
      const outcome = await runAgentLoop({
        endpoint: gatewayBase,
        token: token + ':' + internalSecret,
        model: model.id,
        modelInfo: model,
        thinking: level ?? undefined,
        systemPrompt: agent.systemPrompt ?? '',
        messages: request.messages,
        registry: agent.registry,
        maxSteps: requestedSteps,
        waitSeconds: Math.min(Number(req.headers['x-gwb-wait']) || (agent.waitSeconds ?? 900), 7200),
        signal: abort.signal,
        onEvent(event) {
          if (!stream) return
          if (event.type === 'ping') {
            enqueueSSE(': ping\n\n')
          } else if (event.type === 'thinking_delta') {
            enqueueSSE('data: ' + JSON.stringify({
              id, object: 'chat.completion.chunk', created, model: model.id,
              choices: [{ index: 0, delta: { reasoning_content: event.delta }, finish_reason: null }],
            }) + '\n\n')
          } else if (event.type === 'text_delta') {
            streamedText = true
            enqueueSSE('data: ' + JSON.stringify({
              id, object: 'chat.completion.chunk', created, model: model.id,
              choices: [{ index: 0, delta: { content: event.delta }, finish_reason: null }],
            }) + '\n\n')
          } else if (emitEvents && ['tool_call', 'tool_result', 'compaction', 'retry'].includes(event.type)) {
            const safeEvent = event.type === 'tool_call'
              ? { type: 'tool_call', step: event.step, id: event.call.id, name: event.call.function.name }
              : event.type === 'tool_result'
                ? { type: 'tool_result', step: event.step, id: event.call.id, name: event.call.function.name, isError: event.result.isError }
                : { type: event.type, step: event.step, reason: event.reason }
            enqueueSSE('data: ' + JSON.stringify({
              id, object: 'chat.completion.chunk', created, model: model.id,
              choices: [], gwb_agent_event: safeEvent,
            }) + '\n\n')
          }
        },
      })

      await writeQueue
      if (abort.signal.aborted || res.destroyed) return

      const finishReason = outcome.status === 'output_limit' ? 'length' : 'stop'
      const usage = {
        prompt_tokens: outcome.usage.promptTokens,
        completion_tokens: outcome.usage.completionTokens,
        total_tokens: outcome.usage.totalTokens,
      }
      if (stream) {
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        if (!streamedText && outcome.text) {
          await writeSSE(res, 'data: ' + JSON.stringify({
            id, object: 'chat.completion.chunk', created, model: model.id,
            choices: [{ index: 0, delta: { content: outcome.text }, finish_reason: null }],
          }) + '\n\n', abort.signal)
        }
        await writeSSE(res, 'data: ' + JSON.stringify({
          id, object: 'chat.completion.chunk', created, model: model.id,
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          gwb_agent: { status: outcome.status, steps: outcome.steps, tool_calls: outcome.toolCalls },
        }) + '\n\n', abort.signal)
        if (request.stream_options?.include_usage) {
          await writeSSE(res, 'data: ' + JSON.stringify({
            id, object: 'chat.completion.chunk', created, model: model.id, choices: [], usage,
          }) + '\n\n', abort.signal)
        }
        await writeSSE(res, 'data: [DONE]\n\n', abort.signal)
        res.end()
      } else {
        json(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model: model.id,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: outcome.text,
              ...(outcome.reasoning && { reasoning_content: outcome.reasoning }),
            },
            finish_reason: finishReason,
          }],
          usage,
          gwb_agent: {
            status: outcome.status,
            steps: outcome.steps,
            tool_calls: outcome.toolCalls,
          },
        })
      }
    } catch (error) {
      if (!res.destroyed && !abort.signal.aborted) {
        const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 502
        let message = status === 429 ? error.message : 'Agent execution or model endpoint failed'
        if (error.code === contextError.code) message = contextError.message
        if (error.code === deliveryError.code) message = deliveryError.message
        if (!res.headersSent) json(res, status, { error: { code: error.code, message } })
        else res.end('data: ' + JSON.stringify({ error: { status, code: error.code, message } }) + '\n\n')
      }
    } finally {
      res.off('close', onClose)
      abort.abort()
      active--
    }
  }

  const server = createServer(async (req, res) => {
    if (dashboard && req.method === 'GET' && !req.url.startsWith('/v1/')) {
      return dashboard(req, res, active, waiting)
    }
    if (req.url === '/v1/agent/completions') {
      return handleAgentRequest(req, res, 'http://127.0.0.1:' + server.address().port + '/v1')
    }
    const internalAuth = internalSecret && req.headers.authorization === 'Bearer ' + token + ':' + internalSecret
    if (!internalAuth && req.headers.authorization !== 'Bearer ' + token) return fail(res, 401, 'Unauthorized')
    if (monitor.route(req, res)) return
    if (refresh && req.method === 'POST' && req.url === '/v1/models/refresh') {
      if (updating?.()) return fail(res, 503, 'Gateway update in progress. Retry shortly.')
      try {
        const next = await refresh(true)
        if (!next?.length) throw new Error('No usable model catalog')
        return json(res, 200, { models: models.map(m => m.id) })
      } catch {
        return fail(res, 503, 'Model refresh failed. Check the backend and bridge configuration.')
      }
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/models?client_version=')) return json(res, 200, { models: [] })
    if (req.method === 'GET' && req.url === '/v1/models') {
      const policy = req.headers['cache-control']
      if (policy === 'no-cache' && refresh) await refresh(true).catch(() => {})
      else if (policy !== 'only-if-cached') await refresh?.()
      const data = models.map(model => ({
        object: 'model',
        id: model.id,
        display_name: model.name,
        thinking_levels: model.efforts,
        input_modalities: model.input,
        context_window: model.contextWindow,
        max_tokens: model.maxTokens,
      }))
      return json(res, 200, { object: 'list', data })
    }
    if (req.method === 'GET' && req.url === '/v1/diagnostics') {
      return json(res, 200, { active, waiting, lastIssue })
    }
    if (req.method !== 'POST' || !['/v1/responses', '/v1/chat/completions'].includes(req.url)) {
      return fail(res, 404, 'Unknown endpoint')
    }
    if (updating?.()) return fail(res, 503, 'Gateway update in progress. Retry shortly.')
    // Sessions that are already open keep their old headers, so the gateway can supply defaults for them.
    for (const [name, value] of Object.entries(defaultHeaders)) req.headers[name.toLowerCase()] ??= value
    active++
    const abort = new AbortController()
    let completion, trace, reason
    res.once('close', () => {
      active--
      abort.abort()
      trace?.end(reason ? 'error' : res.writableFinished ? 'success' : 'cancelled', reason)
    })

    try {
      completion = await readCompletionRequest(req, res, models, effort, refresh)
      if (!completion || abort.signal.aborted) return
      if (internalAuth || allowUnvalidatedToolCalls) {
        completion.request.relaxToolValidation = true
      }
      if (internalAuth) {
        completion.noFallback = true
        completion.noRecord = !agent?.allowRecording
      }
      trace = monitor.start(completion, completion.model)
      await recover(completion, res, abort.signal, {
        observe(value, metadataOnly) {
          if (metadataOnly) return trace.observe(value, true)
          const choice = value?.choices?.[0]
          if (choice?.delta?.tool_calls?.length || choice?.finish_reason) completion.sentData = true
          trace.observe(value)
        },
        first() {
          if (!this.hasOutput) trace.first()
          this.hasOutput = true
        },
        retry: body => trace.retry(body),
        fallback: body => trace.fallback(body),
      })
    } catch (error) {
      if (!res.destroyed) reason = handleCompletionError(error, res, completion?.request.model)
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    token,
    ...(agent && { agentToken: agent.token }),
    base: 'http://127.0.0.1:' + server.address().port + '/v1',
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
