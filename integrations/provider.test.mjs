import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, ServerResponse } from 'node:http'
import test from 'node:test'
import { createThoughtSplitter, openProvider, relayStream } from './provider.mjs'

// Scripted failures must never use the developer's backup endpoint or recording directory.
delete process.env.GEMINI_WEB_FALLBACK
delete process.env.GEMINI_WEB_RECORD
delete process.env.GEMINI_WEB_IDLE_TIMEOUT_MS

const request = {
  model: 'fixture', reasoning_effort: 'high', messages: [{ role: 'user', content: 'Read' }],
  tools: [{ type: 'function', function: { name: 'read' } }],
}
const call = { index: 0, id: 'one', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }
const event = (delta, finish_reason = null) => 'data: ' +
  JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\r\n\r\n'
const done = 'data: [DONE]\n\n'
const tool = (...calls) => event({ tool_calls: calls })
const end = event({}, 'tool_calls')

test('invalid or incomplete streams never release tool instructions', async () => {
  for (const [data, reason] of [
    [tool(call) + end, /Missing stream terminator/],
    [tool(call) + done, /Incomplete response/],
    [tool(call) + event({}, 'length') + done, /Incomplete response/],
    [tool({ ...call, function: { name: 'write', arguments: '{}' } }) + end + done, /Invalid tool call/],
    [tool({ ...call, function: { name: 'read', arguments: '{"path":' } }) + end + done, SyntaxError],
    [tool(call, { ...call, index: 1 }) + end + done, /Invalid tool call/],
    [tool({ ...call, index: 1 }) + end + done, /Invalid index/],
    [tool(call) + tool({ index: 0, id: 'other' }) + end + done, /Inconsistent tool call/],
    [tool(call) + 'data: {"model":"other","choices":[]}\n\n' + end + done, /mismatched model/],
  ]) {
    const seen = []
    await assert.rejects(relayStream(new Response(data).body, request, d => seen.push(d)), reason)
    assert.deepEqual(seen, [])
  }
})

test('multiple tool IDs and fragmented JSON survive the stream', async () => {
  const first = tool({ ...call, function: { name: 'read', arguments: '{"path":' } })
  const second = tool({ index: 0, function: { arguments: '"file"}' } }, { ...call, id: 'two', index: 1 })
  const seen = []
  await relayStream(new Response(first + second + end + done).body, request, d => seen.push(d))
  assert.deepEqual(seen, [first, second, end, done].map(frame => frame.replace(/^data: /, '').trimEnd()))
})

test('stream activity including keepalives refreshes the idle timeout', async () => {
  const chunks = [': keepalive\n\n', event({ content: 'ok' }, 'stop'), done]
  let refreshes = 0
  const seen = []
  await relayStream(chunks.map(chunk => Buffer.from(chunk)), request, data => seen.push(data), {
    refresh() { refreshes++ },
  })
  assert.equal(refreshes, chunks.length)
  assert.equal(seen.length, 2)
})

async function localGateway(t, respond, options) {
  const upstream = createServer(respond)
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const gateway = await openProvider('http://127.0.0.1:' + upstream.address().port, 'test-key',
    [{ id: 'fixture', efforts: ['high'] }], options)
  t.after(gateway.close)
  const headers = { authorization: 'Bearer ' + gateway.token }
  const send = body => fetch(gateway.base + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) })
  return { gateway, headers, send }
}

test('an unfinished response stays active after the upstream reply is complete', { timeout: 5000 }, async t => {
  const reply = { choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] }
  const { gateway, headers, send } = await localGateway(t, (req, res) => res.end(JSON.stringify(reply)))
  const status = () => fetch(gateway.base + '/diagnostics', { headers }).then(r => r.json())

  // Delay only the downstream finish. OS socket buffers can absorb even multi-megabyte replies.
  const end = ServerResponse.prototype.end
  let finish
  t.mock.method(ServerResponse.prototype, 'end', function (...args) {
    if (this.req.headers.authorization !== headers.authorization || this.req.method !== 'POST') {
      return end.apply(this, args)
    }
    finish = () => end.apply(this, args)
    this.flushHeaders()
    return this
  })

  const response = await send(request)
  assert.equal(response.status, 200)
  assert.equal((await status()).active, 1)
  finish()
  assert.deepEqual(await response.json(), reply)
  assert.equal((await status()).active, 0)
})

test('local gateway enforces its catalog, per-run authorization and reply metadata', async t => {
  let count = 0
  const { gateway, headers, send } = await localGateway(t, (req, res) => {
    count++
    assert.equal(req.headers.authorization, 'Bearer test-key')
    res.end(JSON.stringify({ model: 'fixture', reasoning_effort: count === 1 ? 'high' : 'low',
      choices: [{ message: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' }] }))
  })
  assert.equal((await fetch(gateway.base + '/models')).status, 401)
  const catalog = await (await fetch(gateway.base + '/models', { headers })).json()
  assert.deepEqual(catalog.data[0].thinking_levels, ['high'])
  assert.equal((await send({ ...request, reasoning_effort: 'low' })).status, 400)
  assert.equal(count, 0)
  const reply = await (await send(request)).json()
  assert.deepEqual(reply.choices[0].message.tool_calls, [call])
  assert.equal((await send(request)).status, 502)
})

const overflow = { error: { type: 'invalid_request_error', code: 'context_length_exceeded',
  message: 'Your input exceeds the context window of this model.' } }

test('a ping reaches the client before a pending tool finishes', { timeout: 5000 }, async t => {
  let upstream
  const { send } = await localGateway(t, (req, res) => {
    upstream = res
    res.write(tool(call) + ': private detail\n\n: ping\n\n')
  })
  const response = await send({ ...request, stream: true })
  upstream.end(end + done)
  assert.equal(await response.text(), ': ping\n\n' + (tool(call) + end + done).replaceAll('\r', ''))
})

test('only explicit context errors trigger compaction, without echoing upstream details', async t => {
  const cases = [
    [400, 'context_length_exceeded', overflow],
    [413, 'context_window_exceeded', overflow],
    [422, 'context_length_exceeded', overflow],
    [400, 'invalid_request', { error: { message: 'Model endpoint returned HTTP 400' } }],
    [429, 'context_length_exceeded', { error: { message: 'Model endpoint returned HTTP 429' } }],
  ]
  let index = 0
  const { send } = await localGateway(t, (req, res) => {
    const [status, code] = cases[index++]
    res.writeHead(status).end(JSON.stringify({ error: { code, message: 'context_length_exceeded: private input' } }))
  })
  for (const [status, , expected] of cases) {
    const response = await send(request)
    assert.equal(response.status, status)
    assert.deepEqual(await response.json(), expected)
  }
})

test('unverified deliveries fail without exposing upstream text or retrying the task', async t => {
  const error = { code: 'unverified_delivery', message: 'private filename' }
  let attempts = 0
  const { send, gateway, headers } = await localGateway(t, (req, res) => {
    attempts++
    if (req.url === '/responses') {
      const failure = { type: 'response.failed', response: { status: 'failed', error } }
      return res.end('data: {"type":"response.created"}\n\ndata: ' + JSON.stringify(failure) + '\n\n')
    }
    res.writeHead(422).end(JSON.stringify({ error }))
  })
  const response = await send(request)
  assert.equal(response.status, 422)
  const detail = (await response.json()).error
  assert.equal(detail.code, 'unverified_delivery')
  assert.doesNotMatch(detail.message, /private/)
  const stream = await fetch(gateway.base + '/responses', { method: 'POST', headers,
    body: JSON.stringify({ model: 'fixture', input: 'Save the file', stream: true }) })
  const body = await stream.text()
  assert.match(body, /response.failed.*unverified_delivery/)
  assert.doesNotMatch(body, /private|response.completed/)
  assert.equal(attempts, 2)
})

test('context errors discard pending tools before and after the first streamed event', async t => {
  const error = JSON.stringify({ error: { code: 'context_window_exceeded', message: 'private input' } })
  let body = error
  const { send } = await localGateway(t, (req, res) => res.end(body))
  assert.deepEqual(await (await send(request)).json(), overflow)
  const stream = { ...request, stream: true }
  body = tool(call) + 'data: ' + error + '\n\n' + done
  const early = await send(stream)
  assert.equal(early.status, 400)
  assert.deepEqual(await early.json(), overflow)
  const role = event({ role: 'assistant' })
  body = role + body
  const late = await send(stream)
  assert.equal(late.status, 200)
  assert.equal(await late.text(), role.replaceAll('\r', '') + 'data: ' + JSON.stringify(overflow) + '\n\n')
})

test('history, tool IDs and usage survive a round trip without rewriting', { timeout: 5000 }, async t => {
  const usage = 'data: {"choices":[],"usage":{"prompt_tokens":42000,"completion_tokens":25,"total_tokens":42025}}\n\n'
  const reply = event({ content: 'ok' }, 'stop').replaceAll('\r', '') + usage + done
  let received = ''
  const { send } = await localGateway(t, async (req, res) => {
    req.setEncoding('utf8')
    for await (const chunk of req) received += chunk
    res.write(reply) // The gateway should finish at [DONE] even if the connection stays open.
  })
  const body = { ...request, stream: true, stream_options: { include_usage: true }, messages: [
    ...request.messages, { role: 'assistant', tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: '結果'.repeat(50000) },
  ] }
  assert.equal(await (await send(body)).text(), reply)
  assert.equal(received, JSON.stringify(body))
})

test('rate limits preserve the cooldown without leaking upstream details or pending calls', async t => {
  let streaming = false
  const { send } = await localGateway(t, (req, res) => {
    if (!streaming) return res.writeHead(429, { 'Retry-After': '6050' }).end('private')
    res.end(': ping\n\n' + tool(call) + 'data: {"error":{"code":"rate_limit_exceeded","message":"private. Please try again in 6050s."}}\n\n')
  })
  const response = await send(request)
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '6050')
  const expected = { error: { code: 'rate_limit_exceeded', message: 'Model endpoint returned HTTP 429. Please try again in 6050s.' } }
  assert.deepEqual(await response.json(), expected)
  streaming = true
  assert.equal(await (await send({ ...request, stream: true })).text(), ': ping\n\ndata: ' + JSON.stringify(expected) + '\n\n')
})

test('Responses only releases validated final calls and rejects truncated streams', async t => {
  const item = { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'read', arguments: '{}' }
  const reply = { model: 'fixture', status: 'completed', output: [item] }
  const frame = event => 'data: ' + JSON.stringify(event) + '\n\n'
  let body = frame({ type: 'response.output_item.done', item: { ...item, name: 'write' } })
  const { gateway, headers } = await localGateway(t, (req, res) => {
    assert.equal(req.url, '/responses')
    res.end(body)
  })
  const send = (stream = true) => fetch(gateway.base + '/responses', { method: 'POST', headers,
    body: JSON.stringify({ model: 'fixture', input: 'Read', stream, tools: [{ type: 'function', name: 'read' }] }) })
  assert.equal((await send()).status, 502)
  body += frame({ type: 'response.completed', response: reply })
  const events = (await (await send()).text()).split('\n').filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5)))
  assert.deepEqual(events.filter(e => e.type === 'response.output_item.done').map(e => e.item), [item])
  assert.deepEqual(events.at(-1).response, reply)
  body = JSON.stringify(reply)
  assert.deepEqual(await (await send(false)).json(), reply)
  for (const invalid of [{ status: 'incomplete' }, { name: 'write' }, { arguments: '[]' }, { call_id: '' }]) {
    body = frame({ type: 'response.completed', response: { ...reply, output: [{ ...item, ...invalid }] } })
    assert.equal((await send()).status, 502)
  }
})

test('DSH waits once before replaying the same request, never after output', { timeout: 6000 }, async t => {
  const attempts = []
  const limited = 'data: {"error":{"code":"rate_limit_exceeded","message":"private. Please try again in 1s."}}\n\n'
  const { gateway, headers, send } = await localGateway(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    attempts.push(body)
    if (attempts.length === 1) return res.end(event({ role: 'assistant', content: '' }) + limited)
    if (attempts.length === 2) return res.end(event({ content: 'resumed' }, 'stop') + done)
    res.end(event({ content: 'partial' }) + limited)
  })
  headers['X-GWB-Wait'] = '7200'
  const status = () => fetch(gateway.base + '/diagnostics', { headers }).then(r => r.json())
  assert.equal((await fetch(gateway.base + '/diagnostics')).status, 401)
  const start = Date.now()
  const response = await send({ ...request, stream: true })
  const info = await status()
  assert.equal(info.active, 1)
  assert.equal(info.waiting, 1)
  assert.equal(info.lastIssue.reason, 'cooldown')
  assert.doesNotMatch(JSON.stringify(info), /private|Read|test-key/)
  assert.equal(await response.text(), ': ping\n\n' + event({ content: 'resumed' }, 'stop').replaceAll('\r', '') + done)
  assert.ok(Date.now() - start >= 990)
  assert.equal((await status()).active, 0)
  assert.equal((await status()).waiting, 0)
  assert.equal(attempts[0], attempts[1])
  const partial = await (await send({ ...request, stream: true })).text()
  assert.match(partial, /partial.*rate_limit_exceeded/s)
  assert.equal(attempts.length, 3)
})

test('cooldown respects the wait budget and cancels on disconnect', { timeout: 5000 }, async t => {
  const { gateway, headers, send } = await localGateway(t, (req, res) => {
    res.writeHead(429, { 'Retry-After': '6050' }).end()
  })
  headers['X-GWB-Wait'] = '60'
  assert.equal((await send({ ...request, stream: true })).status, 429)
  headers['X-GWB-Wait'] = '7200'
  const response = await send({ ...request, stream: true })
  assert.equal(response.status, 200)
  await response.body.cancel()
  for (let i = 0; i < 20; i++) {
    const status = await fetch(gateway.base + '/diagnostics', { headers })
    if ((await status.json()).waiting === 0) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail('disconnected request is still waiting')
})

test('Responses honors required and forbidden web searches', async t => {
  const { gateway, headers } = await localGateway(t, (req, res) => {
    res.end(JSON.stringify({ status: 'completed', output: [{ type: 'web_search_call', status: 'completed' }] }))
  })
  const send = tool_choice => fetch(gateway.base + '/responses', { method: 'POST', headers,
    body: JSON.stringify({ model: 'fixture', input: 'Query', tools: [{ type: 'web_search' }], tool_choice }) })
  assert.equal((await send('none')).status, 502)
  assert.equal((await send('required')).status, 200)
})

test('a failed cooldown retry ends with a sanitized SSE error', { timeout: 5000 }, async t => {
  let count = 0
  const { headers, send } = await localGateway(t, (req, res) => {
    if (++count === 1) return res.writeHead(429, { 'Retry-After': '1' }).end()
    res.writeHead(503, { 'Retry-After': '5' }).end('private')
  })
  headers['X-GWB-Wait'] = '10'
  const text = await (await send({ ...request, stream: true })).text()
  assert.equal(count, 2)
  assert.match(text, /503.*Retry after 5 seconds/)
  assert.doesNotMatch(text, /private|\[DONE\]/)
})

test('invalid completions include HTTP 502 for client auto-retry without leaking details', async t => {
  const { send } = await localGateway(t, (req, res) => {
    res.end(event({ role: 'assistant', reasoning_content: 'thinking...' }) + 'data: {"error":{"message":"private parser error"}}\n\n')
  })
  const text = await (await send({ ...request, stream: true })).text()
  assert.match(text, /HTTP 502/)
  assert.doesNotMatch(text, /private parser error/)
})

test('older inline images in history are pruned to the newest attachment budget', async t => {
  let received = ''
  const { send } = await localGateway(t, async (req, res) => {
    req.setEncoding('utf8')
    for await (const chunk of req) received += chunk
    res.end(event({ content: 'ok' }, 'stop') + done)
  })
  const img = tag => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.from(tag).toString('base64') } })
  const messages = [1, 2, 3, 4, 5].map(n => ({
    role: 'user',
    content: [{ type: 'text', text: 'turn ' + n }, img('img-' + n)],
  }))
  const response = await send({ ...request, stream: true, messages })
  assert.equal(response.status, 200)
  const forwarded = JSON.parse(received)
  const keptImages = forwarded.messages.flatMap(m => m.content.filter(p => p.type === 'file'))
  assert.equal(keptImages.length, 3)
  assert.equal(forwarded.messages[0].content.some(p => p.type === 'file'), false)
  assert.equal(forwarded.messages[1].content.some(p => p.type === 'file'), false)
  assert.equal(forwarded.messages[2].content.some(p => p.type === 'file'), true)
  assert.equal(forwarded.messages[4].content.some(p => p.type === 'file'), true)
})

test('attachment 502 errors retry once without inline images and succeed', async t => {
  const seen = []
  const { send } = await localGateway(t, async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    seen.push(body)
    if (seen.length === 1) {
      return res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        error: { message: '处理附件时官网没有返回数据，状态码 8' },
      }))
    }
    res.end(event({ content: 'recovered' }, 'stop') + done)
 }, { uploadPacing: { patience: 0 } })
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'check' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]
  const text = await (await send({ ...request, stream: true, messages })).text()
  assert.equal(seen.length, 2)
  assert.equal(seen[0].messages[0].content.some(p => p.type === 'file'), true)
  assert.equal(seen[1].messages[0].content.some(p => p.type === 'file'), false)
  assert.match(text, /recovered/)
})

test('attachment 502 inside SSE after keepalive ping still falls back without inline images', async t => {
  const seen = []
  const { send } = await localGateway(t, async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    seen.push(body)
    if (seen.length === 1) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(': ping\n\n')
      await new Promise(resolve => setTimeout(resolve, 20))
      return res.end('data: ' + JSON.stringify({ error: { message: '处理附件时官网没有返回数据，状态码 8' } }) + '\n\n')
    }
    res.end(event({ content: 'recovered-after-ping' }, 'stop') + done)
 }, { uploadPacing: { patience: 0 } })
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'check' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]
  const text = await (await send({ ...request, stream: true, messages })).text()
  assert.equal(seen.length, 2)
  assert.equal(seen[0].messages[0].content.some(p => p.type === 'file'), true)
  assert.equal(seen[1].messages[0].content.some(p => p.type === 'file'), false)
  assert.match(text, /recovered-after-ping/)
})

test('attachment 502 after an empty role chunk still falls back and sends the role once', async t => {
  const seen = []
  const { send } = await localGateway(t, async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    seen.push(JSON.parse(raw))
    // Web2API opens the stream with an empty role once a request has waited about ten seconds.
    res.write(event({ role: 'assistant', content: '' }))
    if (seen.length === 1) {
      return res.end('data: ' + JSON.stringify({ error: { message: '处理附件时官网没有返回数据，状态码 8' } }) + '\n\n')
    }
    res.end(event({ content: 'recovered-after-role' }, 'stop') + done)
 }, { uploadPacing: { patience: 0 } })
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'check' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]
  const text = await (await send({ ...request, stream: true, messages })).text()
  assert.equal(seen.length, 2)
  assert.equal(seen[1].messages[0].content.some(p => p.type === 'file'), false)
  assert.match(text, /recovered-after-role/)
  assert.doesNotMatch(text, /"error"/)
  assert.equal(text.match(/"role":"assistant"/g).length, 1)
})

test('attachment 502 after visible output is not retried', async t => {
  let calls = 0
  const { send } = await localGateway(t, async (req, res) => {
    calls++
    await req.resume()
    res.write(event({ content: 'partial' }))
    res.end('data: ' + JSON.stringify({ error: { message: '处理附件时官网没有返回数据，状态码 8' } }) + '\n\n')
  })
  const messages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]
  const text = await (await send({ ...request, stream: true, messages })).text()
  assert.equal(calls, 1)
  assert.match(text, /partial/)
  assert.match(text, /HTTP 502/)
})

const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
const rejection = JSON.stringify({ error: { message: '处理附件时官网没有返回数据，状态码 8' } })
const countImages = body => body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.type === 'file').length

// Rejects the first uploads, then answers. Records when each request arrived and how many images it carried.
async function limitedGateway(t, rejections, uploadPacing) {
  const seen = []
  const local = await localGateway(t, async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const images = countImages(JSON.parse(raw))
    seen.push({ images, at: performance.now() })
    if (images && rejections-- > 0) return res.writeHead(502, { 'Content-Type': 'application/json' }).end(rejection)
    res.end(event({ content: 'answered' }, 'stop') + done)
  }, { uploadPacing })
  const ask = async messages => (await local.send({ ...request, stream: true, messages })).text()
  return { ...local, seen, ask }
}

test('a rejected upload waits for the next slot and keeps the image', { timeout: 5000 }, async t => {
  const { seen, ask } = await limitedGateway(t, 1, { interval: 120 })
  const text = await ask([{ role: 'user', content: [image] }])
  assert.deepEqual(seen.map(s => s.images), [1, 1])
  assert.ok(seen[1].at - seen[0].at >= 110)
  assert.match(text, /answered/)
  assert.doesNotMatch(text, /"error"/)
})

test('an image is dropped after a second rejection', { timeout: 5000 }, async t => {
  const { seen, ask } = await limitedGateway(t, Infinity, { interval: 30 })
  assert.match(await ask([{ role: 'user', content: [image] }]), /answered/)
  assert.deepEqual(seen.map(s => s.images), [1, 1, 0])
})

test('while uploads are limited only unseen images are sent, spaced across requests', { timeout: 5000 }, async t => {
  const { seen, ask } = await limitedGateway(t, 1, { interval: 120 })
  const history = [{ role: 'user', content: [image] }, { role: 'assistant', content: 'seen' }]
  // The rejected request has nothing new, so it continues at once without images.
  await ask([...history, { role: 'user', content: 'next' }])
  assert.deepEqual(seen.map(s => s.images), [1, 0])
  assert.ok(seen[1].at - seen[0].at < 100)
  await Promise.all([1, 2].map(() => ask([...history, { role: 'user', content: [image] }])))
  assert.deepEqual(seen.slice(2).map(s => s.images), [1, 1])
  assert.ok(seen[2].at - seen[0].at >= 110)
  assert.ok(seen[3].at - seen[2].at >= 100)
})

test('while uploads are limited an uploaded image is reused without waiting', { timeout: 5000 }, async t => {
  const { seen, ask } = await limitedGateway(t, 1, { interval: 200 })
  const other = { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }
  const history = [{ role: 'user', content: [image] }, { role: 'assistant', content: 'seen' }]
  await ask(history.slice(0, 1))
  const start = performance.now()
  await ask([...history, { role: 'user', content: 'next' }])
  assert.ok(performance.now() - start < 100)
  await ask([...history, { role: 'user', content: [other] }])
  assert.deepEqual(seen.map(s => s.images), [1, 1, 1, 2])
  assert.ok(seen[3].at - seen[1].at >= 150)
})

test('images are sent normally again after the limited window', { timeout: 5000 }, async t => {
  const { seen, ask } = await limitedGateway(t, 1, { interval: 10, window: 60 })
  const history = [{ role: 'user', content: [image] }, { role: 'assistant', content: 'seen' }, { role: 'user', content: 'next' }]
  await ask(history)
  await new Promise(resolve => setTimeout(resolve, 80))
  await ask(history)
  assert.deepEqual(seen.map(s => s.images), [1, 0, 1])
})

test('disconnecting while waiting for an upload slot stops the wait', { timeout: 5000 }, async t => {
  const { gateway, headers, seen, send } = await limitedGateway(t, 1, { interval: 60000 })
  const response = await send({ ...request, stream: true, messages: [{ role: 'user', content: [image] }] })
  await response.body.cancel()
  for (let i = 0; i < 40; i++) {
    const status = await (await fetch(gateway.base + '/diagnostics', { headers })).json()
    if (status.waiting === 0 && status.active === 0) return assert.equal(seen.length, 1)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail('disconnected request is still waiting')
})

function splitText(chunks, finish = 'stop') {
  const split = createThoughtSplitter()
  const seen = { reasoning: '', content: '', finish: [] }
  for (const [delta, reason] of [...chunks.map(content => [{ content }, null]), [{}, finish]]) {
    for (const part of split({ choices: [{ index: 0, delta, finish_reason: reason }] })) {
      const [choice] = part.choices
      seen.reasoning += choice.delta.reasoning_content ?? ''
      seen.content += choice.delta.content ?? ''
      if (choice.finish_reason) seen.finish.push(choice.finish_reason)
    }
  }
  return seen
}

test('a leading think block moves to reasoning regardless of chunk boundaries', () => {
  const text = '\n<think>\n原因は a < b の比較です。</thi 次に直します。</think>\n\n直しました。<think>x</think>'
  const expected = { reasoning: '原因は a < b の比較です。</thi 次に直します。', content: '直しました。<think>x</think>', finish: ['stop'] }
  for (const size of [1, 2, 3, 5, 9, 1000]) {
    assert.deepEqual(splitText(text.match(new RegExp(`[^]{1,${size}}`, 'gu'))), expected, 'chunk size ' + size)
  }
})

test('replies without a complete think block keep their full text', () => {
  assert.deepEqual(splitText(['<', 'b>bold']), { reasoning: '', content: '<b>bold', finish: ['stop'] })
  assert.deepEqual(splitText(['<thi']), { reasoning: '', content: '<thi', finish: ['stop'] })
  assert.equal(splitText(['<think>only ', 'this']).content, 'only this')
  assert.equal(splitText(['<think>only this</think>\n']).content, 'only this')
  assert.equal(splitText([]).content, '')
})

test('native reasoning headings never precede or interrupt the requested thinking', () => {
  const split = createThoughtSplitter()
  const deltas = [{ role: 'assistant', content: '' }, { reasoning_content: 'Checking files\n\n' }, { content: '<think>読み' },
    { reasoning_content: 'Planning\n\n', content: 'ます。</think>答え' }, { reasoning_content: 'Done\n\n' }, { content: 'です' }]
  const out = deltas.flatMap(delta => split({ choices: [{ index: 0, delta, finish_reason: null }] })).map(part => part.choices[0].delta)
  assert.equal(out[0].role, 'assistant')
  assert.equal(out.map(d => d.reasoning_content ?? '').join(''), '読みます。')
  assert.equal(out.map(d => d.content ?? '').join(''), '答えです')
})

test('visible thinking is opt-in, needs a thinking level and survives tool calls', async t => {
  const seen = []
  const { headers, send } = await localGateway(t, async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    seen.push(JSON.parse(raw))
    res.end(event({ role: 'assistant', content: '' }) + event({ reasoning_content: 'heading\n\n' }) +
      event({ content: '<think>読みます。</think>' }) + tool(call) + end + done)
  })
  const body = { ...request, stream: true, messages: [{ role: 'system', content: 'rules' }, ...request.messages] }
  assert.match(await (await send(body)).text(), /<think>/)
  assert.deepEqual(seen[0].messages, body.messages)

  headers['X-GWB-Thoughts'] = 'ja'
  const text = await (await send(body)).text()
  assert.match(seen[1].messages[0].content, /^rules\n\n[^]*in Japanese/)
  assert.deepEqual(seen[1].messages.slice(1), body.messages.slice(1))
  assert.doesNotMatch(text, /think>/)
  const deltas = text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)).choices[0].delta)
  assert.equal(deltas.map(d => d.reasoning_content ?? '').join(''), '読みます。')
  assert.equal(deltas.flatMap(d => d.tool_calls ?? [])[0].id, 'one')

  const { reasoning_effort, ...plain } = body
  await (await send(plain)).text()
  assert.deepEqual(seen[2].messages, body.messages)
})

test('gateway header defaults apply only when the client sends none', async t => {
  const seen = []
  const { headers, send } = await localGateway(t, async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    seen.push(JSON.parse(raw).messages.length)
    res.end(event({ content: '<think>考え</think>答え' }, 'stop') + done)
  }, { defaultHeaders: { 'X-GWB-Thoughts': 'ja' } })
  assert.doesNotMatch(await (await send({ ...request, stream: true })).text(), /think>/)
  headers['X-GWB-Thoughts'] = 'off-now'
  assert.match(await (await send({ ...request, stream: true })).text(), /<think>/)
  assert.deepEqual(seen, [2, 1])
})

test('malformed non-string arguments reach clients that ask for them as written', async t => {
  const parameters = { type: 'object', required: ['path', 'edits'], properties: {
    path: { type: 'string' }, limit: { type: 'number' }, mode: { enum: [1, 2] },
    edits: { type: 'array', items: { type: 'object' } } } }
  const tools = [{ type: 'function', function: { name: 'edit', parameters } }]
  let args
  let declared
  const { headers, send } = await localGateway(t, async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    declared = JSON.parse(raw).tools[0].function.parameters.properties
    const text = JSON.stringify(args)
    const part = { index: 0, id: 'one', type: 'function', function: { name: 'edit', arguments: text.slice(0, 9) } }
    res.end(tool(part) + tool({ index: 0, function: { arguments: text.slice(9) } }) + end + done)
  })
  const reply = async value => {
    args = value
    const text = await (await send({ ...request, tools, stream: true })).text()
    return text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))
      .flatMap(chunk => chunk.choices?.[0]?.delta?.tool_calls ?? []).map(part => part.function.arguments).join('')
  }
  const broken = '[{"oldText":"a\\d","newText":"b"}]'
  assert.equal(await reply({ edits: broken, path: 'a' }), '')
  assert.deepEqual(declared, parameters.properties)

  headers['X-GWB-Raw-Arguments'] = '1'
  assert.equal(await reply({ edits: broken, path: 'a' }), '{"path":"a","edits":' + broken + '}')
  assert.deepEqual([declared.path.type, declared.limit.type, declared.mode, declared.edits.type],
    ['string', ['number', 'string'], { enum: [1, 2] }, ['array', 'string']])
  // A client must not repair this one: \b would become a backspace.
  assert.equal(await reply({ edits: '[{"oldText":"\\bfoo\\d"}]', path: 'a' }), '{"path":"a","edits":[{"oldText":"\\bfoo\\d"}]')
  // Valid calls are unchanged, and other mismatches still fail.
  assert.equal(await reply({ path: 'a', edits: [{ oldText: 'a' }] }), '{"path":"a","edits":[{"oldText":"a"}]}')
  assert.equal(await reply({ path: 1, edits: [] }), '')
})

test('a replayed inline image keeps its file name so the upstream upload cache can match it', async t => {
  const seen = []
  const { gateway, headers, send } = await localGateway(t, async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    seen.push(JSON.parse(raw))
    res.end(req.url.endsWith('/responses') ? '' : event({ content: 'ok' }, 'stop') + done)
  })
  const image = data => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } })
  const remote = { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'look' }, image('AAAA'), image('BBBB'), remote] }]
  await (await send({ ...request, stream: true, messages })).text()
  await (await send({ ...request, stream: true, messages: [...messages, { role: 'user', content: 'again' }] })).text()
  const [first, second, last] = seen[0].messages[0].content.slice(1)
  assert.equal(first.type, 'file')
  assert.match(first.file.filename, /^[0-9a-f]{16}\.png$/)
  assert.equal(first.file.file_data, 'data:image/png;base64,AAAA')
  assert.notEqual(first.file.filename, second.file.filename)
  assert.deepEqual(last, remote)
  assert.deepEqual(seen[1].messages[0], seen[0].messages[0])

  await (await fetch(gateway.base + '/responses', { method: 'POST', headers, body: JSON.stringify({ model: 'fixture', reasoning: { effort: 'high' },
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;charset=utf-8;base64,AAAA' }] }] }) })).text()
  assert.deepEqual(seen[2].input[0].content[0],
    { type: 'input_file', filename: first.file.filename, file_data: 'data:image/png;charset=utf-8;base64,AAAA' })
})

test('stale inline images older than recent message window are pruned automatically', async t => {
  let received = ''
  const { send } = await localGateway(t, async (req, res) => {
    req.setEncoding('utf8')
    for await (const chunk of req) received += chunk
    res.end(event({ content: 'ok' }, 'stop') + done)
  })
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'old' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    ...Array.from({ length: 8 }, (_, i) => ({ role: 'user', content: 'turn ' + i })),
  ]
  const response = await send({ ...request, stream: true, messages })
  assert.equal(response.status, 200)
  const forwarded = JSON.parse(received)
  assert.equal(forwarded.messages[0].content.some(p => p.type === 'file'), false)
})

test('Responses API prunes old input_image parts and falls back on attachment 502', async t => {
  const seen = []
  const { gateway, headers } = await localGateway(t, async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    seen.push(JSON.parse(raw))
    if (seen.length === 1) {
      return res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        error: { message: '处理附件时官网没有返回数据，状态码 8' },
      }))
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      id: 'resp_1', model: 'fixture', status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok-responses' }] }],
    }))
  })
  const input = [
    { role: 'user', content: [{ type: 'input_text', text: 'old' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
    ...Array.from({ length: 8 }, (_, i) => ({ role: 'user', content: [{ type: 'input_text', text: 'turn ' + i }] })),
    { role: 'user', content: [{ type: 'input_text', text: 'now' }, { type: 'input_image', image_url: 'data:image/png;base64,BBBB' }] },
  ]
  const response = await fetch(gateway.base + '/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'fixture', input }),
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.output[0].content[0].text, 'ok-responses')
  assert.equal(seen.length, 2)
  assert.equal(seen[0].input[0].content.some(p => p.type === 'input_file'), false)
  assert.equal(seen[0].input[0].content.some(p => p.type === 'input_text' && p.text.includes('omitted')), true)
  assert.equal(seen[0].input[9].content.some(p => p.type === 'input_file'), true)
  assert.equal(seen[1].input[9].content.some(p => p.type === 'input_file'), false)
})

test('repeated attachment 502 errors without inline media do not trip the circuit breaker', async t => {
  let calls = 0
  const { send } = await localGateway(t, async (req, res) => {
    req.resume()
    calls++
    if (calls <= 4) {
      return res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        error: { message: '处理附件时官网没有返回数据，状态码 8' },
      }))
    }
    res.end(event({ content: 'still-open' }, 'stop') + done)
  })
  for (let i = 0; i < 4; i++) {
    const res = await send({ ...request, stream: true })
    assert.equal(res.status, 502)
  }
  const ok = await send({ ...request, stream: true })
  assert.equal(ok.status, 200)
  assert.match(await ok.text(), /still-open/)
})
