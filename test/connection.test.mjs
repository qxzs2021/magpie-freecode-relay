import test from 'node:test'
import assert from 'node:assert/strict'
import { FreecodeRelayPlugin } from '../index.mjs'
import { createConnectionChecker } from '../lib/connection-check.mjs'
import { jsonResponse, makeConfigDir, okMessage, startMockRelay } from './helpers.mjs'

function fakeInput(options = {}) {
  const logs = []
  return {
    logs,
    input: {
      magpie: {
        option: (_p, key) => options[key],
      },
      client: { app: { log: (e) => logs.push(e) } },
    },
  }
}

function mockRelayHandler(model = 'free') {
  return (req, res) => {
    if (req.url?.startsWith('/model-fallback')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('null')
      return
    }
    jsonResponse(res, 200, okMessage(model, 'ok'))
  }
}

test('createConnectionChecker：正常、鉴权失败、配置缺失三种状态，且不带密钥泄露', async () => {
  const relay = await startMockRelay(mockRelayHandler())
  try {
    const cfg = {
      ok: true,
      relayOrigin: relay.origin,
      relayKey: 'my-secret-relay-key',
      models: [],
    }
    const checker = createConnectionChecker({
      readConfig: () => cfg,
      isDesktopRunning: async () => true,
    })
    const s1 = await checker.check({ force: true })
    assert.equal(s1.ok, true)
    assert.equal(s1.httpOk, true)
    assert.equal(s1.tcpAlive, true)
    assert.equal(s1.processRunning, true)
    assert.ok(!JSON.stringify(s1).includes('my-secret-relay-key'))

    // 缓存期内 force=false 不重复请求；force=true 强制重测
    const before = relay.requests.length
    await checker.check()
    assert.equal(relay.requests.length, before)
    await checker.check({ force: true })
    assert.ok(relay.requests.length > before)

    // mock relay 不校验 /model-fallback 的 key，把 fetchImpl 换成模拟 401 验证鉴权失败分支
    cfg.relayKey = 'wrong-key'
    const checker401 = createConnectionChecker({
      readConfig: () => cfg,
      isDesktopRunning: async () => true,
      fetchImpl: async () => new Response('unauthorized', { status: 401 }),
    })
    const s401 = await checker401.check({ force: true })
    assert.equal(s401.ok, false)
    assert.match(s401.message, /鉴权失败|HTTP 401/)

    const checkerMissing = createConnectionChecker({
      readConfig: () => ({ ok: false, error: '找不到 opencode.json' }),
      isDesktopRunning: async () => false,
    })
    const s3 = await checkerMissing.check({ force: true })
    assert.equal(s3.ok, false)
    assert.equal(s3.configOk, false)
    assert.match(s3.message, /找不到 opencode.json/)
  } finally {
    await relay.close()
  }
})

test('连接检测卡片接口：usage 显示已连接/未连接，action 手动检测并回显，按钮不受开关影响', async () => {
  const relay = await startMockRelay(mockRelayHandler())
  process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(relay.origin)
  const opts = { autoCheckConnection: false, autoStartFreeCode: false }
  const { input } = fakeInput(opts)
  const plugin = await FreecodeRelayPlugin(input, {})
  try {
    assert.ok(plugin.auth.options.some((o) => o.key === 'autoCheckConnection' && o.default === true))
    await plugin.config({})

    // 开关关闭时 provider.models 即使 relay 不探测也能返回模型
    const models = await plugin.provider.models({ models: {} })
    assert.ok(models.free)

    // usage：应返回已连接与「检测连接」按钮（内部通过 fetch 探本机 relay）
    const u = await plugin.auth.usage(async () => ({ type: 'oauth', key: 'local' }), {}, {})
    assert.equal(u.plan, 'Free Code 反代 · 已连接')
    assert.equal(u.error, undefined)
    assert.match(u.balance, /127\.0\.0\.1:\d+/)
    assert.deepEqual(u.actions.map((a) => a.id), ['check-connection'])

    // action：点击「检测连接」返回文案
    const r = await plugin.auth.action(async () => ({ type: 'oauth', key: 'local' }), {}, { id: 'check-connection' })
    assert.match(r.message, /已连接/)
    assert.ok(r.messages.zh && r.messages.en)
    await assert.rejects(() => plugin.auth.action(async () => ({}), {}, { id: 'nope' }), /未知/)
  } finally {
    await FreecodeRelayPlugin.stop()
    await relay.close()
    delete process.env.FREECODE_OPENCODE_CONFIG
  }
})

test('autoCheckConnection 开关控制后台定时检测；关闭时不后台跑，打开时只读检测且绝不拉起 FreeCode', async () => {
  const relay = await startMockRelay(mockRelayHandler())
  process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(relay.origin)
  try {
    // 1. 开关关闭：后台定时器不启动；provider.models 也不触发检测器
    let calls = 0
    const fakeChecker = {
      check: async () => {
        calls++
        return { ok: false, error: '模拟未连接', message: '模拟未连接', messages: { zh: '模拟未连接', en: 'no' } }
      },
    }
    const { input: offInput } = fakeInput({ autoCheckConnection: false })
    const offPlugin = await FreecodeRelayPlugin(offInput, { connectionChecker: fakeChecker, autoCheckIntervalMs: 20 })
    try {
      await offPlugin.config({})
      const m = await offPlugin.provider.models({ models: {} })
      assert.ok(m.free)
      await new Promise((r) => setTimeout(r, 90))
      assert.equal(calls, 0, '开关关闭时 models 和后台定时器都不应触发检测')
    } finally {
      await FreecodeRelayPlugin.stop()
    }

    // 2. 开关打开：后台定时器按间隔运行、绝不触发 spawn；provider.models 不受断连影响照常给模型
    calls = 0
    let spawns = 0
    const { input: onInput, logs } = fakeInput({ autoCheckConnection: true, autoStartFreeCode: true })
    const onPlugin = await FreecodeRelayPlugin(
      onInput,
      {
        connectionChecker: fakeChecker,
        autoCheckIntervalMs: 20,
        isFreecodeDesktopRunning: async () => true,
        spawnProcess: () => {
          spawns++
        },
      },
    )
    try {
      await onPlugin.config({})
      const m = await onPlugin.provider.models({ models: {} })
      assert.ok(m.free, '断连时也应正常给出模型目录')
      await new Promise((r) => setTimeout(r, 75))
      assert.ok(calls >= 2, `后台应多次检测，实际 ${calls} 次`)
      assert.equal(spawns, 0, '连接检测绝不能拉起 FreeCode')
    } finally {
      await FreecodeRelayPlugin.stop()
    }

    // 3. 开关打开但 relay 正常：models 正常返回，/status 返回 JSON
    const { input: liveInput } = fakeInput({ autoCheckConnection: true })
    const livePlugin = await FreecodeRelayPlugin(liveInput, { autoCheckIntervalMs: 0 })
    try {
      await livePlugin.config({})
      const m = await livePlugin.provider.models({ models: {} })
      assert.ok(m.free)
    } finally {
      await FreecodeRelayPlugin.stop()
    }
  } finally {
    await relay.close()
    delete process.env.FREECODE_OPENCODE_CONFIG
  }
})

test('shim /status 返回连接检测 JSON', async () => {
  const relay = await startMockRelay(mockRelayHandler())
  process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(relay.origin)
  const { input } = fakeInput({ autoCheckConnection: true })
  const plugin = await FreecodeRelayPlugin(input, { autoCheckIntervalMs: 0 })
  try {
    const cfg = {}
    await plugin.config(cfg)
    const creds = await plugin.auth.loader(async () => ({ type: 'oauth', key: 'local' }))
    const origin = new URL(creds.baseURL).origin
    const res = await fetch(`${origin}/status`, { headers: { 'x-api-key': creds.apiKey } })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.httpOk, true)
  } finally {
    await FreecodeRelayPlugin.stop()
    await relay.close()
    delete process.env.FREECODE_OPENCODE_CONFIG
  }
})
