import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createFreecodeShim } from '../lib/shim.mjs'
import { KNOWN_MODELS, buildModelCatalog, createRelayConfigReader } from '../lib/relay-config.mjs'
import {
  RELAY_KEY,
  callMessages,
  deferred,
  jsonResponse,
  makeConfigDir,
  okMessage,
  silentLogger,
  startMockRelay,
  waitFor,
} from './helpers.mjs'

const FAKE_NATIVE_SESSIONS = [
  { sessionId: 'ses_freecode_chat_' + 'a'.repeat(32), createdAt: '1798700001000' },
  { sessionId: 'ses_freecode_chat_' + 'b'.repeat(32), createdAt: '1798700002000' },
  { sessionId: 'ses_freecode_chat_' + 'c'.repeat(32), createdAt: '1798700003000' },
]

function makeShim(relay, opts = {}) {
  const file = makeConfigDir(relay.origin, opts.config || {})
  process.env.FREECODE_OPENCODE_CONFIG = file
  const reader = createRelayConfigReader({ ttlMs: 0 })
  return createFreecodeShim({
    getRelayConfig: (o) => reader.read(o),
    getCatalog: () => buildModelCatalog(reader.read(), { extraModels: KNOWN_MODELS.map((m) => m.id) }),
    getEmberAutoFallback: () => opts.emberAutoFallback !== false,
    logger: silentLogger,
    maxTransientAttempts: opts.maxTransientAttempts ?? 3,
    maxConcurrent: opts.maxConcurrent ?? 1,
    renewMs: opts.renewMs,
    maxRateLimitRetries: opts.maxRateLimitRetries,
    maxRateLimitWaitMs: opts.maxRateLimitWaitMs,
    rateLimitBufferMs: opts.rateLimitBufferMs,
    getNativeSessions: async () => opts.nativeSessions ?? FAKE_NATIVE_SESSIONS,
    sessionPoolTtlMs: 0,
  })
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('非流式：清洗请求体、补齐 FreeCode 会话头、不发 Origin', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage('free', 'OK')))
  const shim = makeShim(relay)
  await shim.start()
  try {
    const res = await callMessages(shim, {
      model: 'free',
      max_tokens: 999999,
      stream: false,
      system: [
        { type: 'text', text: '你是助手' },
        { type: 'text', text: '   ' },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '你好' },
            { type: 'text', text: '   ' },
            { type: 'thinking', thinking: 'no signature' },
            { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
          ],
        },
        { role: 'user', content: [{ type: 'text', text: '再来' }] },
        { role: 'assistant', content: [{ type: 'text', text: '嗯' }, { type: 'thinking', thinking: 'no sig' }] },
      ],
      thinking: { type: 'enabled', budget_tokens: 1024 },
      metadata: { user_id: 'x' },
      tools: [
        { name: 'get_time', description: 'time', input_schema: { properties: { tz: { type: 'string' } } } },
        { name: '' },
      ],
      tool_choice: { type: 'auto' },
      temperature: 0.5,
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).content[0].text, 'OK')
    assert.equal(relay.requests.length, 1)

    const r = relay.requests[0]
    assert.equal(r.url, '/v1/messages')
    assert.equal(r.headers.origin, undefined)
    assert.equal(r.headers['x-api-key'], RELAY_KEY)
    assert.equal(r.headers.authorization, `Bearer ${RELAY_KEY}`)
    assert.equal(r.headers['user-agent'], 'opencode/latest/2.5.1/desktop')
    assert.match(r.headers['x-freecode-conversation'], /^ses_freecode_chat_[0-9a-f]{32}$/)
    assert.equal(r.headers['x-freecode-engine-session'], r.headers['x-freecode-conversation'])
    assert.match(r.headers['x-freecode-account-turn'], UUID_V4)
    assert.match(r.headers['x-freecode-conversation-created-at'], /^\d+$/)
    assert.equal(r.headers['x-freecode-ember-turn-id'], undefined)

    const b = r.body
    assert.equal(b.model, 'free')
    assert.equal(b.max_tokens, 32768) // 被 free 的模型上限截断
    assert.equal(b.stream, false)
    assert.equal(b.system, '你是助手')
    assert.equal(b.thinking, undefined)
    assert.equal(b.metadata, undefined)
    assert.equal(b.temperature, 0.5)
    assert.deepEqual(b.tool_choice, { type: 'auto' })
    assert.equal(b.tools.length, 1)
    assert.deepEqual(b.tools[0].input_schema, { properties: { tz: { type: 'string' } }, type: 'object' })
    // 相邻两条 user 合并成一条；空 text 与无签名 thinking 被剥掉
    assert.equal(b.messages.length, 2)
    assert.equal(b.messages[0].role, 'user')
    assert.deepEqual(b.messages[0].content, [
      { type: 'text', text: '你好' },
      { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
      { type: 'text', text: '再来' },
    ])
    assert.equal(b.messages[1].role, 'assistant')
    assert.deepEqual(b.messages[1].content, [{ type: 'text', text: '嗯' }])

    assert.equal(shim.stats().requests, 1)
    assert.equal(shim.stats().lastStatus, 200)
    assert.equal(shim.stats().lastModel, 'free')
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('流式：SSE 原样透传，统计首字延迟', async () => {
  const events = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s","type":"message","role":"assistant","model":"free","content":[],"stop_reason":null,"usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]
  const relay = await startMockRelay(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const e of events) {
      res.write(e)
      await new Promise((r) => setTimeout(r, 10))
    }
    res.end()
  })
  const shim = makeShim(relay)
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 1024, stream: true, messages: [{ role: 'user', content: '你好' }] })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/event-stream/)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let text = ''
    let chunks = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks++
      text += decoder.decode(value, { stream: true })
    }
    assert.equal(text, events.join(''))
    assert.ok(chunks >= 2, `应分块收到，实际 ${chunks} 块`)
    assert.equal(shim.stats().lastStatus, 200)
    assert.equal(shim.stats().lastModel, 'free')
    assert.ok(shim.stats().lastFirstTokenMs >= 0)
    assert.equal(shim.stats().lastError, '')
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('鉴权与辅助端点：错误 key 401 且不打上游；/health、/models、/count_tokens 正常', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage()))
  const shim = makeShim(relay)
  await shim.start()
  try {
    const bad = await callMessages(shim, { model: 'free', messages: [{ role: 'user', content: 'hi' }] }, { token: 'wrong' })
    assert.equal(bad.status, 401)
    assert.equal((await bad.json()).error.type, 'authentication_error')
    assert.equal(relay.requests.length, 0)

    const health = await fetch(`${shim.baseUrl()}/health`, { headers: { authorization: `Bearer ${shim.token()}` } })
    assert.equal(health.status, 200)
    const hj = await health.json()
    assert.equal(hj.ok, true)
    assert.equal(hj.service, 'magpie-freecode-relay')

    const models = await fetch(`${shim.baseUrl()}/v1/models`, { headers: { 'x-api-key': shim.token() } })
    assert.equal(models.status, 200)
    const mj = await models.json()
    const ids = mj.data.map((m) => m.id)
    for (const id of ['free', 'muse-ember']) assert.ok(ids.includes(id), id)

    const count = await fetch(`${shim.baseUrl()}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'x-api-key': shim.token(), 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'free', messages: [{ role: 'user', content: 'hello world' }] }),
    })
    assert.equal(count.status, 200)
    assert.ok((await count.json()).input_tokens >= 1)

    const missing = await fetch(`${shim.baseUrl()}/v1/whatever`, { headers: { 'x-api-key': shim.token() } })
    assert.equal(missing.status, 404)
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('瞬态 503 自动重试：每次重试都换新的 account-turn，最终成功', async () => {
  let calls = 0
  const relay = await startMockRelay((req, res) => {
    calls++
    if (calls === 1) return jsonResponse(res, 503, { error: { message: 'upstream hiccup' } })
    return jsonResponse(res, 200, okMessage('free', 'retry ok'))
  })
  const shim = makeShim(relay)
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).content[0].text, 'retry ok')
    assert.equal(relay.requests.length, 2)
    assert.notEqual(relay.requests[0].headers['x-freecode-account-turn'], relay.requests[1].headers['x-freecode-account-turn'])
    assert.match(relay.requests[1].headers['x-freecode-account-turn'], UUID_V4)
    // 同一会话：conversation / engine-session 保持不变
    assert.equal(relay.requests[0].headers['x-freecode-conversation'], relay.requests[1].headers['x-freecode-conversation'])
    assert.equal(relay.requests[0].headers['x-freecode-engine-session'], relay.requests[1].headers['x-freecode-engine-session'])
    assert.equal(shim.stats().lastStatus, 200)
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('持续 5xx：重试耗尽后返回 Anthropic 错误体', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 502, { type: 'error', error: { type: 'api_error', message: 'bad gateway' } }))
  const shim = makeShim(relay, { maxTransientAttempts: 2 })
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 502)
    const j = await res.json()
    assert.equal(j.type, 'error')
    assert.match(j.error.message, /bad gateway/)
    assert.equal(relay.requests.length, 2)
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('muse-ember 区域受限：自动回退 free（带 ember turn id），并缓存 10 分钟', async () => {
  const relay = await startMockRelay((req, res) => {
    if (req.body.model === 'muse-ember') {
      return jsonResponse(res, 403, { type: 'error', error: { code: 'model_gateway_region_blocked', message: 'This model is not available in your region' } })
    }
    return jsonResponse(res, 200, okMessage('free', 'fallback ok'))
  })
  const shim = makeShim(relay)
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'muse-ember', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).content[0].text, 'fallback ok')
    assert.equal(relay.requests.length, 2)
    assert.equal(relay.requests[0].body.model, 'muse-ember')
    assert.match(relay.requests[0].headers['x-freecode-ember-turn-id'], /^msg_[0-9a-f]{32}$/)
    assert.equal(relay.requests[0].body.max_tokens, 64) // 不超过 muse-ember 上限时保持原值
    assert.equal(relay.requests[1].body.model, 'free')
    assert.equal(relay.requests[1].headers['x-freecode-ember-turn-id'], undefined)
    assert.notEqual(relay.requests[0].headers['x-freecode-account-turn'], relay.requests[1].headers['x-freecode-account-turn'])
    assert.equal(shim.stats().lastFallback, 'free')

    // 缓存期内再请求 muse-ember：直接发 free，不再先撞一次 403
    const again = await callMessages(shim, { model: 'muse-ember', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi again' }] })
    assert.equal(again.status, 200)
    assert.equal(relay.requests.length, 3)
    assert.equal(relay.requests[2].body.model, 'free')
    assert.equal(relay.requests[2].headers['x-freecode-ember-turn-id'], undefined)
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('muse-ember 关闭自动回退：403 原样报错，不重试', async () => {
  const relay = await startMockRelay((req, res) =>
    jsonResponse(res, 403, { type: 'error', error: { code: 'model_gateway_region_blocked', message: 'This model is not available in your region' } }),
  )
  const shim = makeShim(relay, { emberAutoFallback: false })
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'muse-ember', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 403)
    const j = await res.json()
    assert.equal(j.type, 'error')
    assert.match(j.error.message, /region/)
    assert.equal(relay.requests.length, 1)
    assert.equal(relay.requests[0].body.model, 'muse-ember')
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('并发闸门：maxConcurrent=1 时上游同时最多 1 路，其余排队', async () => {
  const gates = []
  let active = 0
  let maxActive = 0
  const relay = await startMockRelay(async (req, res) => {
    active++
    maxActive = Math.max(maxActive, active)
    res.on('close', () => {
      active--
    })
    const gate = deferred()
    gates.push(gate)
    await gate.promise
    if (res.destroyed || res.writableEnded) return
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
    res.end()
  })
  const shim = makeShim(relay, { maxConcurrent: 1 })
  await shim.start()
  try {
    const reqs = [1, 2, 3].map((i) =>
      callMessages(shim, { model: 'free', max_tokens: 64, stream: true, messages: [{ role: 'user', content: `msg ${i}` }] }),
    )
    // 只有第 1 路到达上游
    await waitFor(() => gates.length === 1, { label: 'first request reaches relay' })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(gates.length, 1)
    assert.equal(shim.stats().inflight, 1)
    assert.equal(shim.stats().queued, 2)

    gates[0].resolve()
    await waitFor(() => gates.length === 2, { label: 'second request reaches relay' })
    assert.equal(shim.stats().inflight, 1)
    assert.equal(shim.stats().queued, 1)

    gates[1].resolve()
    await waitFor(() => gates.length === 3, { label: 'third request reaches relay' })
    gates[2].resolve()

    const responses = await Promise.all(reqs)
    for (const r of responses) {
      assert.equal(r.status, 200)
      await r.text()
    }
    assert.equal(maxActive, 1)
    assert.equal(shim.stats().inflight, 0)
    assert.equal(shim.stats().queued, 0)
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('并发闸门：后台非流式请求占槽时被主对话（流式）抢占，返回 503 明确提示', async () => {
  const gates = []
  const seen = []
  const relay = await startMockRelay(async (req, res) => {
    const idx = seen.length
    seen.push({ stream: req.body.stream, model: req.body.model })
    const gate = deferred()
    gates.push(gate)
    await gate.promise
    if (res.destroyed || res.writableEnded) return
    if (req.body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
      res.end()
    } else {
      jsonResponse(res, 200, okMessage('free', 'bg'))
    }
  })
  const shim = makeShim(relay, { maxConcurrent: 1 })
  await shim.start()
  try {
    // 后台请求：非流式（比如连接测试 / 标题生成）
    const bgPromise = callMessages(shim, { model: 'free', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'bg' }] })
    await waitFor(() => seen.length === 1, { label: 'bg reaches relay' })
    assert.equal(seen[0].stream, false)

    // 主对话（流式）到达 → 抢占后台槽位
    const mainPromise = callMessages(shim, { model: 'free', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'main' }] })
    await waitFor(() => seen.length === 2, { label: 'main reaches relay after preempting bg' })
    assert.equal(seen[1].stream, true)
    assert.equal(shim.stats().preemptedTitles, 1)

    gates[1].resolve()
    const mainRes = await mainPromise
    assert.equal(mainRes.status, 200)
    assert.match(await mainRes.text(), /message_stop/)

    gates[0].resolve()
    const bgRes = await bgPromise
    assert.equal(bgRes.status, 503)
    const bgJson = await bgRes.json()
    assert.equal(bgJson.error.type, 'overloaded_error')
    assert.match(bgJson.error.message, /抢占/)
    assert.equal(shim.stats().inflight, 0)
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('配置缺失（FreeCode 没启动）：503 + 明确中文提示', async () => {
  process.env.FREECODE_OPENCODE_CONFIG = 'C:\\nonexistent-dir\\opencode.json'
  const reader = createRelayConfigReader({ ttlMs: 0 })
  const shim = createFreecodeShim({
    getRelayConfig: (o) => reader.read(o),
    getCatalog: () => [],
    logger: silentLogger,
  })
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.status, 503)
    const j = await res.json()
    assert.equal(j.type, 'error')
    assert.match(j.error.message, /FreeCode/)
  } finally {
    await shim.close()
  }
})

test('客户端断开：中止上游请求并释放槽位', async () => {
  let upstreamClosed = false
  const relay = await startMockRelay(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message_start\ndata: {"type":"message_start"}\n\n')
    res.on('close', () => {
      upstreamClosed = true
    })
    // 一直挂着，直到被中止
  })
  const shim = makeShim(relay)
  await shim.start()
  try {
    const ac = new AbortController()
    const res = await fetch(`${shim.baseUrl()}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': shim.token() },
      body: JSON.stringify({ model: 'free', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'long' }] }),
      signal: ac.signal,
    })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    await reader.read()
    ac.abort()
    try {
      await reader.read()
    } catch {
      /* 客户端中止 */
    }
    await waitFor(() => upstreamClosed, { label: 'upstream aborted' })
    await waitFor(() => shim.stats().inflight === 0, { label: 'slot released' })
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('引擎对齐：主请求头齐全，使用官方已登记会话 ID，同一会话 ID/created-at 稳定，turn 每次更新', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage('free', 'ok')))
  const shim = makeShim(relay)
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: false, system: 'sys', messages: [{ role: 'user', content: '你好' }] })
    assert.equal(res.status, 200)
    await res.json()
    const r = relay.requests[0]
    const sid = r.headers['x-freecode-conversation']
    assert.match(sid, /^ses_freecode_chat_[0-9a-f]{32}$/)
    assert.equal(sid, FAKE_NATIVE_SESSIONS[0].sessionId)
    assert.equal(r.headers['x-freecode-conversation-created-at'], FAKE_NATIVE_SESSIONS[0].createdAt)
    assert.equal(r.headers['x-freecode-engine-session'], sid)
    assert.match(r.headers['x-freecode-conversation-created-at'], /^\d{13}$/)
    assert.equal(r.headers['x-freecode-engine-prompt'], undefined)
    assert.match(r.headers['x-freecode-account-turn'], UUID_V4)
    assert.equal(r.headers['x-freecode-utility-model-request'], undefined)
    assert.equal(r.headers['x-freecode-subagent'], undefined)
    assert.equal(r.headers['x-freecode-ember-turn-id'], undefined)
    assert.equal(r.headers['user-agent'], 'opencode/latest/2.5.1/desktop')
    assert.equal(r.headers.origin, undefined)

    const res2 = await callMessages(shim, {
      model: 'free',
      max_tokens: 64,
      stream: false,
      messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '嗨' },
        { role: 'user', content: '继续' },
      ],
    })
    assert.equal(res2.status, 200)
    await res2.json()
    const r2 = relay.requests[1]
    assert.equal(r2.headers['x-freecode-conversation'], sid)
    assert.equal(r2.headers['x-freecode-conversation-created-at'], r.headers['x-freecode-conversation-created-at'])
    assert.notEqual(r2.headers['x-freecode-account-turn'], r.headers['x-freecode-account-turn'])
    assert.equal(r2.headers['x-freecode-engine-prompt'], undefined)
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('引擎对齐：标题生成走 utility 通道（只带 utility 头，不带账户轮次头）', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage('free', '标题')))
  const shim = makeShim(relay)
  await shim.start()
  try {
    const res = await callMessages(shim, {
      model: 'free',
      max_tokens: 64,
      stream: false,
      system: [{ type: 'text', text: 'Create a concise title for an AI coding-assistant session.' }],
      messages: [{ role: 'user', content: '帮我起个标题' }],
    })
    assert.equal(res.status, 200)
    await res.json()
    const r = relay.requests[0]
    assert.equal(r.headers['x-freecode-utility-model-request'], '1')
    assert.equal(r.headers['x-freecode-engine-session'], undefined)
    assert.equal(r.headers['x-freecode-account-turn'], undefined)
    assert.equal(r.headers['x-freecode-engine-prompt'], undefined)
    assert.match(r.headers['x-freecode-conversation'], /^ses_freecode_chat_[0-9a-f]{32}$/)
    assert.match(r.headers['x-freecode-conversation-created-at'], /^\d{13}$/)
    assert.equal(relay.turns.length, 0)
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('云端把会话记坏（403）：换新会话 ID、剥掉旧 thinking 签名重试一次，且后续同一会话都保持剥签名', async () => {
  let firstConv = null
  const relay = await startMockRelay((req, res) => {
    const conv = req.headers['x-freecode-conversation']
    if (firstConv === null) {
      firstConv = conv
      return jsonResponse(res, 403, {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Free Code hit an unexpected error. Try again in a moment. [invalid_request_error]' },
      })
    }
    // 模拟真实云端：带着绑定旧会话的签名 thinking 发到新会话 → 也是 403
    const hasThinking = req.body.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking'))
    if (hasThinking) {
      return jsonResponse(res, 403, {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Free Code hit an unexpected error. Try again in a moment. [invalid_request_error]' },
      })
    }
    return jsonResponse(res, 200, okMessage('free', 'rotated ok'))
  })
  const shim = makeShim(relay)
  await shim.start()
  try {
    const history = [
      { role: 'user', content: '坏会话' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '想想', signature: 'sig-bound-to-old-conv' },
          { type: 'redacted_thinking', data: 'opaque-old-data' },
          { type: 'text', text: '先看看' },
        ],
      },
      { role: 'user', content: '继续' },
    ]
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: false, messages: history })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).content[0].text, 'rotated ok')
    assert.equal(relay.requests.length, 2)
    const a = relay.requests[0]
    const b = relay.requests[1]
    assert.match(a.headers['x-freecode-conversation'], /^ses_freecode_chat_[0-9a-f]{32}$/)
    assert.equal(a.headers['x-freecode-engine-session'], a.headers['x-freecode-conversation'])
    assert.ok(a.body.messages[1].content.some((x) => x.type === 'thinking' || x.type === 'redacted_thinking'), '首次请求按原样带签名 thinking')
    assert.match(b.headers['x-freecode-conversation'], /^ses_freecode_chat_[0-9a-f]{32}$/)
    assert.notEqual(b.headers['x-freecode-conversation'], a.headers['x-freecode-conversation'])
    assert.equal(b.headers['x-freecode-engine-session'], b.headers['x-freecode-conversation'])
    assert.equal(b.headers['x-freecode-conversation'], FAKE_NATIVE_SESSIONS[1].sessionId)
    assert.notEqual(b.headers['x-freecode-account-turn'], a.headers['x-freecode-account-turn'])
    const bBlocks = b.body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    assert.equal(bBlocks.some((x) => x.type === 'thinking' || x.type === 'redacted_thinking'), false, '换新会话后不携带任何旧签名')
    assert.equal(bBlocks.some((x) => x.type === 'text' && x.text === '想想'), false)
    assert.ok(bBlocks.some((x) => x.type === 'text' && x.text === '先看看'))

    // 后续同一逻辑会话，客户端仍回放旧的带签名历史 → 直接用新会话 ID + 剥签名，不再触发 403
    const res2 = await callMessages(shim, { model: 'free', max_tokens: 64, stream: false, messages: history })
    assert.equal(res2.status, 200)
    await res2.json()
    assert.equal(relay.requests.length, 3)
    const c = relay.requests[2]
    assert.equal(c.headers['x-freecode-conversation'], b.headers['x-freecode-conversation'])
    assert.equal(c.headers['x-freecode-conversation-created-at'], b.headers['x-freecode-conversation-created-at'])
    const cBlocks = c.body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    assert.equal(cBlocks.some((x) => x.type === 'thinking' || x.type === 'redacted_thinking'), false)
    await waitFor(
      () =>
        relay.turns.some((t) => t.body.action === 'release' && t.body.turn === a.headers['x-freecode-account-turn']) &&
        relay.turns.some((t) => t.body.action === 'release' && t.body.turn === b.headers['x-freecode-account-turn']),
      { label: 'both turns released' },
    )
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('账户轮次续期：长回答期间按 renewMs 续期，结束时 release 同一个 turn', async () => {
  const relay = await startMockRelay(async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_x"}}\n\n')
    await new Promise((r) => setTimeout(r, 350))
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
    res.end()
  })
  const shim = makeShim(relay, { renewMs: 60 })
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: true, messages: [{ role: 'user', content: '长回答' }] })
    assert.equal(res.status, 200)
    await res.text()
    const turn = relay.requests[0].headers['x-freecode-account-turn']
    const renews = relay.turns.filter((t) => t.body.action === 'renew' && t.body.turn === turn)
    assert.ok(renews.length >= 2, `expected >=2 renews, got ${renews.length}`)
    assert.ok(renews.every((t) => t.method === 'POST' && t.url === '/account-turn'))
    assert.ok(renews.every((t) => t.headers['x-api-key'] === RELAY_KEY), 'renew 必须带 relay 鉴权头')
    await waitFor(() => relay.turns.some((t) => t.body.action === 'release' && t.body.turn === turn), { label: 'release posted' })
    assert.ok(relay.turns.every((t) => t.headers['x-api-key'] === RELAY_KEY), 'release 必须带 relay 鉴权头')
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('自动拉起：配置缺失时先调 ensureRelay，拿到新配置后同一轮请求成功', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage('free', 'started')))
  process.env.FREECODE_OPENCODE_CONFIG = join(tmpdir(), `magpie-freecode-missing-${Date.now()}`, 'opencode.json')
  const reader = createRelayConfigReader({ ttlMs: 0 })
  let calls = 0
  const shim = createFreecodeShim({
    getRelayConfig: (o) => reader.read(o),
    getCatalog: () => buildModelCatalog(reader.read(), { extraModels: KNOWN_MODELS.map((m) => m.id) }),
    getEmberAutoFallback: () => true,
    logger: silentLogger,
    ensureRelay: async () => {
      calls++
      await new Promise((r) => setTimeout(r, 20))
      process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(relay.origin)
      return true
    },
  })
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: false, messages: [{ role: 'user', content: '拉起' }] })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).content[0].text, 'started')
    assert.equal(calls, 1)
    assert.equal(relay.requests.length, 1)
    assert.equal(relay.requests[0].headers['x-api-key'], RELAY_KEY)
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('自动拉起：relay 端口失效（ECONNREFUSED）时调 ensureRelay，换新端口后同一轮请求成功', async () => {
  const dead = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage()))
  const deadOrigin = dead.origin
  await dead.close()
  process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(deadOrigin)
  const live = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage('free', 'restarted')))
  const reader = createRelayConfigReader({ ttlMs: 0 })
  let calls = 0
  const shim = createFreecodeShim({
    getRelayConfig: (o) => reader.read(o),
    getCatalog: () => buildModelCatalog(reader.read(), { extraModels: KNOWN_MODELS.map((m) => m.id) }),
    getEmberAutoFallback: () => true,
    logger: silentLogger,
    ensureRelay: async () => {
      calls++
      process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(live.origin)
      return true
    },
  })
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: false, messages: [{ role: 'user', content: '重开' }] })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).content[0].text, 'restarted')
    assert.equal(calls, 1)
    assert.equal(live.requests.length, 1)
    assert.equal(live.requests[0].headers['x-api-key'], RELAY_KEY)
  } finally {
    await shim.close()
    await live.close()
  }
})

test('限速 429（rate_limit_error）：流式请求先发 SSE ping 保活，按 retry-after/文案等待后自动重试成功，不换会话', async () => {
  const relay = await startMockRelay((req, res) => {
    if (relay.requests.length === 1) {
      return jsonResponse(
        res,
        429,
        { type: 'error', error: { type: 'rate_limit_error', message: 'You are sending requests faster than Free Code allows. Try again in 0.05 seconds.' } },
        { 'retry-after': '0.05' },
      )
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_rl","role":"assistant","content":[]}}\n\n')
    res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n')
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"限速后成功"}}\n\n')
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
    res.end()
  })
  const shim = makeShim(relay, { rateLimitBufferMs: 10, maxRateLimitRetries: 2 })
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: true, messages: [{ role: 'user', content: '工具后第二次请求' }] })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-freecode-relay-wait'), 'rate-limit')
    const text = await res.text()
    assert.match(text, /event: ping\ndata: \{"type":"ping"\}/, '等待期间要有 SSE ping 保活')
    assert.ok(text.indexOf('event: ping') < text.indexOf('event: message_start'))
    assert.match(text, /限速后成功/)
    assert.equal(relay.requests.length, 2)
    const [a, b] = relay.requests
    assert.equal(b.headers['x-freecode-conversation'], a.headers['x-freecode-conversation'], '限速重试保持同一会话')
    assert.equal(b.headers['x-freecode-account-turn'] !== a.headers['x-freecode-account-turn'], true, '重试换新 turn')
    assert.ok(b.at - a.at >= 45, `按 retry-after 等待过（实际间隔 ${b.at - a.at}ms）`)
    assert.equal(a.body.messages[0].content[0].text, '工具后第二次请求')
    await waitFor(() => relay.turns.some((t) => t.body.action === 'release' && t.body.turn === a.headers['x-freecode-account-turn']), {
      label: 'first turn released with auth',
    })
    assert.ok(relay.turns.every((t) => t.headers['x-api-key'] === RELAY_KEY), '每次 renew/release 都要带 x-api-key')
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('限速 429 重试次数耗尽：等待后仍 429，则原样返回 rate_limit_error 与 retry-after', async () => {
  const relay = await startMockRelay((req, res) => {
    jsonResponse(
      res,
      429,
      { type: 'error', error: { type: 'rate_limit_error', message: 'You are sending requests faster than Free Code allows. Try again in 0.01 seconds.' } },
      { 'retry-after': '0.01' },
    )
  })
  const shim = makeShim(relay, { rateLimitBufferMs: 5, maxRateLimitRetries: 1 })
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: false, messages: [{ role: 'user', content: '一直限速' }] })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get('retry-after'), '0.01')
    const body = await res.json()
    assert.equal(body.error.type, 'rate_limit_error')
    assert.match(body.error.message, /sending requests faster/)
    assert.equal(relay.requests.length, 2, '首次 + 1 次重试')
  } finally {
    await shim.close()
    await relay.close()
  }
})

test('限速等待超过 maxRateLimitWaitMs：不傻等，立刻返回 429 让客户端决定', async () => {
  const relay = await startMockRelay((req, res) => {
    jsonResponse(
      res,
      429,
      { type: 'error', error: { type: 'rate_limit_error', message: 'You are sending requests faster than Free Code allows. Try again in 120 seconds.' } },
      { 'retry-after': '120' },
    )
  })
  const shim = makeShim(relay, { maxRateLimitRetries: 4, maxRateLimitWaitMs: 90_000 })
  await shim.start()
  try {
    const res = await callMessages(shim, { model: 'free', max_tokens: 64, stream: true, messages: [{ role: 'user', content: '太久' }] })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get('x-freecode-relay-wait'), null)
    const body = await res.json()
    assert.equal(body.error.type, 'rate_limit_error')
    assert.equal(relay.requests.length, 1)
  } finally {
    await shim.close()
    await relay.close()
  }
})
