import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KNOWN_MODELS,
  buildModelCatalog,
  createRelayConfigReader,
  isValidModelId,
  parseOpencodeJson,
  resolveOpencodeConfigPath,
  stableHex,
} from '../lib/relay-config.mjs'
import { cleanAnthropicBody, cleanSystem } from '../lib/shim.mjs'

const sample = (origin = 'http://127.0.0.1:52894') => ({
  plugins: [
    { package: '@other/plugin', options: {} },
    {
      package: '@freecode/tui-v2',
      options: { relayOrigin: origin, relayKey: 'rk-123', account: { name: 'musy', email: 'musy@example.com' } },
    },
  ],
  providers: {
    freecode: {
      settings: { baseURL: `${origin}/v1`, apiKey: 'rk-123' },
      models: {
        free: { name: 'DeepSeek 4.1 Flash 12-14', limit: { context: 200000, output: 32768 }, capabilities: { input: ['text', 'image'] } },
        'muse-ember': { limit: { context: 200000, output: 16384 } },
        'bad id!': { name: 'ignored' },
      },
    },
  },
})

test('parseOpencodeJson：解析 relay 地址、密钥、账号与模型目录', () => {
  const cfg = parseOpencodeJson(JSON.stringify(sample()))
  assert.equal(cfg.ok, true)
  assert.equal(cfg.relayOrigin, 'http://127.0.0.1:52894')
  assert.equal(cfg.baseURL, 'http://127.0.0.1:52894/v1')
  assert.equal(cfg.relayKey, 'rk-123')
  assert.deepEqual(cfg.account, { name: 'musy', email: 'musy@example.com' })
  assert.deepEqual(cfg.models.map((m) => m.id), ['free', 'muse-ember'])
  assert.equal(cfg.models[0].maxTokens, 32768)
  assert.equal(cfg.models[0].contextWindow, 200000)
  assert.deepEqual(cfg.models[0].input, ['text', 'image'])
  // 没有 name 的型号用内置名字兜底
  assert.equal(cfg.models[1].name, 'Muse Ember 1.1')
  assert.equal(cfg.models[1].maxTokens, 16384)
})

test('parseOpencodeJson：拒绝非回环 baseURL，且不保留密钥', () => {
  const cfg = parseOpencodeJson(JSON.stringify(sample('http://evil.example.com:8080')))
  assert.equal(cfg.ok, false)
  assert.equal(cfg.relayKey, '')
  assert.match(cfg.error, /回环/)
})

test('parseOpencodeJson：缺 baseURL / apiKey 时 ok=false', () => {
  const cfg = parseOpencodeJson(JSON.stringify({ providers: { freecode: { settings: {} } } }))
  assert.equal(cfg.ok, false)
  assert.match(cfg.error, /baseURL 或 apiKey/)
})

test('createRelayConfigReader：文件不存在时给出明确错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mfc-none-'))
  const reader = createRelayConfigReader({ getConfigPath: () => join(dir, 'opencode.json'), ttlMs: 0 })
  const cfg = reader.read()
  assert.equal(cfg.ok, false)
  assert.match(cfg.error, /找不到 FreeCode 配置文件/)
})

test('createRelayConfigReader：跟随文件变化（重启换端口/密钥）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mfc-change-'))
  const file = join(dir, 'opencode.json')
  writeFileSync(file, JSON.stringify(sample('http://127.0.0.1:1111')))
  const reader = createRelayConfigReader({ getConfigPath: () => file, ttlMs: 0 })
  const first = reader.read()
  assert.equal(first.relayOrigin, 'http://127.0.0.1:1111')
  // 重写文件（换端口和密钥）
  const next = sample('http://127.0.0.1:2222')
  next.providers.freecode.settings.apiKey = 'rk-new'
  next.plugins[1].options.relayKey = 'rk-new'
  writeFileSync(file, JSON.stringify(next))
  const second = reader.read()
  assert.equal(second.ok, true)
  assert.equal(second.relayOrigin, 'http://127.0.0.1:2222')
  assert.equal(second.relayKey, 'rk-new')
})

test('buildModelCatalog：合并账号目录与额外型号，并带 enabled 标记', () => {
  const cfg = parseOpencodeJson(JSON.stringify(sample()))
  const list = buildModelCatalog(cfg, { extraModels: KNOWN_MODELS.map((m) => m.id), disabledModels: ['ergo'] })
  const ids = list.map((m) => m.id)
  for (const id of ['free', 'muse-ember', 'gemini-neon', 'gpt-astra', 'ergo']) assert.ok(ids.includes(id), id)
  assert.equal(list.find((m) => m.id === 'ergo').enabled, false)
  assert.equal(list.find((m) => m.id === 'free').enabled, true)
  // 账号目录里没有的型号标记 inAccountCatalog=false
  assert.equal(list.find((m) => m.id === 'gemini-neon').inAccountCatalog, false)
  assert.equal(list.find((m) => m.id === 'free').inAccountCatalog, true)
})

test('resolveOpencodeConfigPath：目录/文件/环境变量', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mfc-path-'))
  const old = process.env.FREECODE_OPENCODE_CONFIG
  try {
    process.env.FREECODE_OPENCODE_CONFIG = ''
    assert.equal(resolveOpencodeConfigPath(''), join(process.env.USERPROFILE || process.env.HOME, '.freecode', 'native', 'desktop', 'config', 'opencode', 'opencode.json').replaceAll('\\', '\\'))
    assert.equal(resolveOpencodeConfigPath(dir), join(dir, 'opencode.json'))
    const file = join(dir, 'custom.json')
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, '{}')
    assert.equal(resolveOpencodeConfigPath(file), file)
    process.env.FREECODE_OPENCODE_CONFIG = file
    assert.equal(resolveOpencodeConfigPath(''), file)
  } finally {
    if (old === undefined) delete process.env.FREECODE_OPENCODE_CONFIG
    else process.env.FREECODE_OPENCODE_CONFIG = old
  }
})

test('isValidModelId / stableHex', () => {
  assert.equal(isValidModelId('free'), true)
  assert.equal(isValidModelId('muse-ember'), true)
  assert.equal(isValidModelId('Bad Id'), false)
  assert.equal(isValidModelId(''), false)
  assert.match(stableHex('x'), /^[0-9a-f]{32}$/)
  assert.equal(stableHex('x'), stableHex('x'))
  assert.notEqual(stableHex('x'), stableHex('y'))
})

test('cleanSystem：字符串 / block 数组 / 空值', () => {
  assert.equal(cleanSystem('  hi  '), '  hi  ')
  assert.equal(cleanSystem([{ type: 'text', text: 'a' }, { type: 'text', text: '  ' }, { type: 'text', text: 'b' }]), 'a\n\nb')
  assert.equal(cleanSystem('   '), undefined)
  assert.equal(cleanSystem(null), undefined)
})

test('cleanAnthropicBody：剥掉 thinking/未知字段、合并相邻同角色、tool_result 提前', () => {
  const body = cleanAnthropicBody(
    {
      model: 'free',
      max_tokens: 500000,
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      metadata: { user_id: 'u1' },
      system: '你是助手',
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: '在的' }] },
        { role: 'user', content: [{ type: 'text', text: '看下文件' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: '' },
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file content' },
            { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: 'more' }] },
          ],
        },
        { role: 'assistant', content: [{ type: 'text', text: '好的' }, { type: 'tool_use', id: 'toolu_3', name: 'read', input: { path: 'a' } }] },
      ],
    },
    { defaultMaxTokens: 8192, maxTokensCap: 32768 },
  )
  assert.equal(body.max_tokens, 32768)
  assert.equal(body.stream, true)
  assert.equal(body.thinking, undefined)
  assert.equal(body.metadata, undefined)
  assert.equal(body.system, '你是助手')
  // 首条 assistant 前补 user 占位
  assert.equal(body.messages[0].role, 'user')
  assert.deepEqual(body.messages[0].content, [{ type: 'text', text: ' ' }])
  assert.equal(body.messages[1].role, 'assistant')
  assert.deepEqual(body.messages[1].content, [{ type: 'text', text: '在的' }])
  // 两条相邻 user 合并，且 tool_result 排最前
  assert.equal(body.messages[2].role, 'user')
  assert.equal(body.messages[2].content.length, 3)
  assert.equal(body.messages[2].content[0].type, 'tool_result')
  assert.equal(body.messages[2].content[1].type, 'tool_result')
  assert.deepEqual(body.messages[2].content[2], { type: 'text', text: '看下文件' })
  // assistant 的 tool_use 保留
  assert.equal(body.messages[3].role, 'assistant')
  assert.equal(body.messages[3].content[1].type, 'tool_use')
})

test('cleanAnthropicBody：默认值、非法 max_tokens、tools 清洗、stop_sequences、stream 默认', () => {
  const body = cleanAnthropicBody(
    {
      model: '  muse-ember  ',
      max_tokens: -5,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 't1', description: 'd', input_schema: { properties: { a: { type: 'string' } } } }, { name: '' }, null],
      tool_choice: { type: 'tool', name: 't1' },
      temperature: 3,
      top_p: 0.9,
      top_k: 40,
      stop_sequences: ['END', '', 5],
    },
    { defaultMaxTokens: 4096, maxTokensCap: 32768 },
  )
  assert.equal(body.model, 'muse-ember')
  assert.equal(body.max_tokens, 4096)
  assert.equal(body.stream, true) // 默认流式
  assert.equal(body.messages.length, 1)
  assert.deepEqual(body.messages[0].content, [{ type: 'text', text: 'hi' }])
  assert.equal(body.tools.length, 1)
  assert.deepEqual(body.tools[0].input_schema, { properties: { a: { type: 'string' } }, type: 'object' })
  assert.deepEqual(body.tool_choice, { type: 'tool', name: 't1' })
  assert.equal(body.temperature, undefined) // 超出 0..1 被丢弃
  assert.equal(body.top_p, 0.9)
  assert.equal(body.top_k, 40)
  assert.deepEqual(body.stop_sequences, ['END'])
  assert.equal(body.system, undefined)
})

test('cleanAnthropicBody：空/非对象请求体抛错；空消息被丢弃', () => {
  assert.throws(() => cleanAnthropicBody(null), /JSON object/)
  assert.throws(() => cleanAnthropicBody([]), /JSON object/)
  const body = cleanAnthropicBody({ model: 'free', messages: [{ role: 'user', content: [{ type: 'text', text: '   ' }] }] })
  assert.deepEqual(body.messages, [])
  assert.equal(body.model, 'free')
  assert.equal(body.max_tokens, 8192)
})
