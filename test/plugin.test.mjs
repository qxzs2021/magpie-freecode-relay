import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { FreecodeRelayPlugin } from '../index.mjs'
import { RELAY_KEY, jsonResponse, makeConfigDir, okMessage, startMockRelay } from './helpers.mjs'

function fakeInput(options = {}) {
  const logs = []
  return {
    logs,
    input: {
      magpie: {
        option: (provider, key) => {
          assert.equal(provider, 'freecode')
          return options[key]
        },
      },
      client: { app: { log: (entry) => logs.push(entry) } },
    },
  }
}

test('插件钩子：未登录也有模型；loader 指向本地 shim；端到端请求成功', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage('free', 'pong')))
  process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(relay.origin)
  const { input, logs } = fakeInput()
  const plugin = await FreecodeRelayPlugin(input, {})
  try {
    const cfg = {}
    await plugin.config(cfg)
    const p = cfg.provider.freecode
    assert.equal(p.name, 'Free Code 反代')
    assert.equal(p.npm, '@ai-sdk/anthropic')
    assert.match(p.api, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    assert.deepEqual(Object.keys(p.models).sort(), ['free', 'muse-ember'])
    assert.equal(p.models.free.name, 'DeepSeek 4.1 Flash 12-14')
    assert.equal(p.models.free.limit.output, 32768)
  // 上游 DeepSeek 4.1 Flash 元数据是 1M；FreeCode 本地文件写的 200k 只是保守值，插件对外按 1M 声明
  assert.equal(p.models.free.limit.context, 1000000)
  assert.equal(p.models['muse-ember'].limit.context, 1000000)
    assert.equal(p.models['muse-ember'].limit.output, 16384)
    assert.equal(p.models.free.tool_call, true)
    assert.equal(p.models.free.reasoning, false)
    assert.equal(p.models.free.attachment, true)
    assert.deepEqual(p.models.free.modalities, { input: ['text', 'image'], output: ['text'] })

    assert.equal(plugin.auth.provider, 'freecode')
    assert.equal(plugin.auth.single, true)
    assert.match(plugin.auth.icon, /^data:image\/png;base64,/)
    const method = plugin.auth.methods[0]
    assert.equal(method.type, 'oauth')
    const authReq = await method.authorize()
    assert.equal(authReq.method, 'auto')
    assert.equal(typeof authReq.callback, 'function')

    // 未登录：loader 返回空对象
    assert.deepEqual(await plugin.auth.loader(async () => null), {})
    // 已登录：loader 给出 shim 的 baseURL + 随机 token
    const creds = await plugin.auth.loader(async () => ({ type: 'oauth', key: 'local' }))
    assert.equal(creds.baseURL, p.api)
    assert.ok(creds.apiKey.length >= 32)

    // 像 @ai-sdk/anthropic 那样调用 {baseURL}/messages
    const res = await fetch(`${creds.baseURL}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': creds.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'free', max_tokens: 128, stream: false, messages: [{ role: 'user', content: 'ping' }] }),
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).content[0].text, 'pong')
    assert.equal(relay.requests[0].headers['x-api-key'], RELAY_KEY)
    assert.equal(relay.requests[0].headers.origin, undefined)

    // provider.models：实时目录，并过滤掉旧插件的别名（desktop 等）
    const models = await plugin.provider.models({ models: { desktop: { name: 'old' }, free: { name: 'stale' } } })
    assert.deepEqual(Object.keys(models).sort(), ['free', 'muse-ember'])
    assert.equal(models.free.name, 'DeepSeek 4.1 Flash 12-14')
    assert.equal(plugin.provider.id, 'freecode')

    // 反复调 config 是幂等的（端口不变）
    const cfg2 = {}
    await plugin.config(cfg2)
    assert.equal(cfg2.provider.freecode.api, p.api)
  } finally {
    await FreecodeRelayPlugin.stop()
    await relay.close()
  }
})

test('旧 freecode-bridge 配置残留：npm/api/name/models 全部被纠正', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage()))
  process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(relay.origin)
  const { input } = fakeInput()
  const plugin = await FreecodeRelayPlugin(input, {})
  try {
    const cfg = {
      provider: {
        freecode: {
          name: 'freecode-bridge',
          npm: '@ai-sdk/openai-compatible',
          api: 'https://freecode-bridge.local/v1',
          models: { desktop: { name: 'desktop' }, 'deepseek-4.1-flash': { name: 'x' } },
        },
      },
    }
    await plugin.config(cfg)
    const p = cfg.provider.freecode
    assert.equal(p.name, 'Free Code 反代')
    assert.equal(p.npm, '@ai-sdk/anthropic')
    assert.match(p.api, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    assert.deepEqual(Object.keys(p.models).sort(), ['free', 'muse-ember'])
    assert.equal(p.models.desktop, undefined)
  } finally {
    await FreecodeRelayPlugin.stop()
    await relay.close()
  }
})

test('防反复弹窗：config 钩子绝不拉起 FreeCode，即使 relay 探测不到也不 spawn', async () => {
  const saved = process.env.FREECODE_OPENCODE_CONFIG
  delete process.env.FREECODE_OPENCODE_CONFIG
  let spawns = 0
  let processChecks = 0
  const { input, logs } = fakeInput()
  const plugin = await FreecodeRelayPlugin(input, {
    isFreecodeDesktopRunning: async () => {
      processChecks++
      return true
    },
    spawnProcess: () => {
      spawns++
      return new EventEmitter()
    },
  })
  try {
    await plugin.config({})
    await plugin.config({})
    await plugin.provider.models({ models: {} })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(spawns, 0)
    assert.equal(processChecks, 0)
    assert.equal(logsHasAutoStart(logs), false)
  } finally {
    await FreecodeRelayPlugin.stop()
    if (saved === undefined) delete process.env.FREECODE_OPENCODE_CONFIG
    else process.env.FREECODE_OPENCODE_CONFIG = saved
  }
})

function logsHasAutoStart(logs) {
  return logs.some((l) => String(l.message || '').includes('自动启动 FreeCode'))
}

test('配置缺失时 config 钩子仍给出兜底模型（free / muse-ember）', async () => {
  process.env.FREECODE_OPENCODE_CONFIG = 'C:\\nonexistent-magpie-freecode\\opencode.json'
  const { input } = fakeInput()
  const plugin = await FreecodeRelayPlugin(input, {})
  try {
    const cfg = {}
    await plugin.config(cfg)
    const p = cfg.provider.freecode
    assert.deepEqual(Object.keys(p.models).sort(), ['free', 'muse-ember'])
    assert.equal(p.models.free.name, 'DeepSeek 4.1 Flash 12-14')
    assert.equal(p.models['muse-ember'].name, 'Muse Ember 1.1')
    // 模型目录钩子也不抛错
    const models = await plugin.provider.models({})
    assert.deepEqual(Object.keys(models).sort(), ['free', 'muse-ember'])
  } finally {
    await FreecodeRelayPlugin.stop()
  }
})

test('登录回调：检测到本机 relay 在监听即成功，带账号信息', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 200, okMessage()))
  process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(relay.origin)
  const { input } = fakeInput()
  const plugin = await FreecodeRelayPlugin(input, {})
  try {
    const authReq = await plugin.auth.methods[0].authorize()
    const result = await authReq.callback(undefined, { signal: new AbortController().signal })
    assert.equal(result.type, 'success')
    assert.equal(result.key, 'local')
    assert.equal(result.metadata.email, 'tester@example.com')
    assert.equal(result.metadata.name, 'Tester')
  } finally {
    await FreecodeRelayPlugin.stop()
    await relay.close()
  }
})

test('登录回调：取消时返回 failed', async () => {
  process.env.FREECODE_OPENCODE_CONFIG = 'C:\\nonexistent-magpie-freecode\\opencode.json'
  const { input } = fakeInput()
  const plugin = await FreecodeRelayPlugin(input, {})
  try {
    const authReq = await plugin.auth.methods[0].authorize()
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 80)
    const t0 = Date.now()
    const result = await authReq.callback(undefined, { signal: ac.signal })
    assert.equal(result.type, 'failed')
    assert.match(result.error, /取消/)
    assert.ok(Date.now() - t0 < 3000)
  } finally {
    await FreecodeRelayPlugin.stop()
  }
})

test('插件选项 emberAutoFallback=false 生效：muse-ember 403 不回退', async () => {
  const relay = await startMockRelay((req, res) => jsonResponse(res, 403, { type: 'error', error: { code: 'model_gateway_region_blocked', message: 'region blocked' } }))
  process.env.FREECODE_OPENCODE_CONFIG = makeConfigDir(relay.origin)
  const { input } = fakeInput({ emberAutoFallback: false })
  const plugin = await FreecodeRelayPlugin(input, {})
  try {
    const cfg = {}
    await plugin.config(cfg)
    const creds = await plugin.auth.loader(async () => ({ type: 'oauth', key: 'local' }))
    const res = await fetch(`${creds.baseURL}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': creds.apiKey },
      body: JSON.stringify({ model: 'muse-ember', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 403)
    assert.equal(relay.requests.length, 1)
    assert.equal(relay.requests[0].body.model, 'muse-ember')
  } finally {
    await FreecodeRelayPlugin.stop()
    await relay.close()
  }
})

test('模块导出：只导出工厂函数（默认 + 命名），没有其它函数导出', async () => {
  const mod = await import('../index.mjs')
  const fns = Object.entries(mod).filter(([, v]) => typeof v === 'function').map(([k]) => k).sort()
  assert.deepEqual(fns, ['FreecodeRelayPlugin', 'default'])
  assert.equal(mod.default, mod.FreecodeRelayPlugin)
  const pkg = (await import('../package.json', { with: { type: 'json' } })).default
  assert.equal(pkg.name, 'magpie-freecode-relay')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, './index.mjs')
  assert.equal(pkg.magpie.name, 'Free Code 反代')
  assert.match(pkg.magpie.icon, /^data:image\/png;base64,/)
  assert.equal(pkg.magpie.options.maxConcurrency, 1)
  assert.equal(pkg.magpie.options.emberAutoFallback, true)
  assert.equal(pkg.magpie.options.autoStartFreeCode, true)
  assert.equal(pkg.magpie.options.autoCheckConnection, true)

  // 真正让 magpie 画出开关的是 auth.options（布尔开关），且默认开启
  const plugin = await mod.FreecodeRelayPlugin({ magpie: { option: () => undefined } }, {})
  try {
    const opts = plugin.auth.options
    assert.ok(Array.isArray(opts))
    assert.deepEqual(opts.map((o) => o.key).sort(), ['autoCheckConnection', 'autoStartFreeCode', 'emberAutoFallback'])
    for (const o of opts) {
      assert.equal(o.default, true)
      assert.equal(typeof o.label, 'string')
      assert.ok(o.label.length > 0)
      assert.equal(typeof o.description, 'string')
    }
  } finally {
    await mod.FreecodeRelayPlugin.stop()
  }
})
