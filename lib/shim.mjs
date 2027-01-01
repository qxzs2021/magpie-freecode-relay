/**
 * FreeCode 本地 Anthropic Messages 反代 shim（只监听 127.0.0.1）。
 *
 * 移植自 dsh-freecode 的 lib/shim.js，供 magpie 的 "@ai-sdk/anthropic" provider 使用：
 * magpie 的 AI SDK 把 /v1/messages 请求发到本 shim（随机端口 + 随机 token 鉴权），
 * shim 实时读取 FreeCode 本地 relay 的地址与 relayKey，清洗请求体、
 * 补齐 FreeCode relay 需要的会话头（muse-ember 额外补 turn id），转发到本机 relay 的 /v1/messages。
 *
 * 特性：
 *  - 绝不发送 Origin 头（FreeCode relay 带 Origin 一律 401）。
 *  - 按 FreeCode 桌面端 engine（@freecode/tui-v2 的 model.request 钩子）逐项对齐请求头：
 *    User-Agent（opencode/latest/2.5.1/desktop）、x-freecode-conversation = 引擎会话 ID
 *    （ses_freecode_chat_<32hex>）、x-freecode-conversation-created-at、x-freecode-engine-session、
 *    x-freecode-account-turn（每次请求/重试都用新的 v4 UUID，复用会被 relay 以 409 取消）、
 *    muse-ember 的 x-freecode-ember-turn-id（msg_xxx）；
 *    标题生成等非主请求只带 x-freecode-utility-model-request: 1，不带账户轮次头。
 *  - x-freecode-conversation / x-freecode-engine-session 使用 FreeCode 官方引擎已经创建并登记过的
 *    真实会话 ID（ses_freecode_chat_<32hex>），从本地 opencode.db 只读分配；自行随机拼的 ID 会被云端 403。
 *  - 复刻引擎的账户轮次生命周期：请求进行中每 45 秒 POST /account-turn renew 续期，
 *    响应结束/出错/中断时 POST release，避免 relay 在 90 秒后以 409 engine_cancelled 中止长回答。
 *  - FreeCode 重启换端口/密钥：读 opencode.json 自动感知；重试时强制重读。
 *  - 瞬态 5xx / 502 auth_network_unavailable / 网络抖动自动重试（默认最多 3 次尝试）。
 *  - muse-ember 区域受限 / 不支持路由时自动回退到 free（可关闭）。
 *  - 客户端断开（res close）立即中止上游请求，不白烧额度。
 *  - 本地并发闸门：主对话优先，后台请求（标题生成等）可被抢占让位。
 */

import http from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { stableHex } from './relay-config.mjs'
import { readFreecodeNativeSessions } from './native-sessions.mjs'

const MAX_REQUEST_BYTES = 64 * 1024 * 1024
const UPSTREAM_TIMEOUT_MS = 300_000
const DEFAULT_CONTEXT_WINDOW = 200_000
const DEFAULT_MAX_TOKENS = 32_768
/** muse-ember 区域不可用后，多久内直接走 free 回退（省掉每次的 403 往返）。 */
const EMBER_UNAVAILABLE_TTL_MS = 10 * 60 * 1000
/** 与引擎 freecode.turn 管理器一致：45 秒续期一次（relay 侧 2×45s 无续期即中止）。 */
const RENEW_MS = 45_000
const ACCOUNT_TURN_PATH = '/account-turn'

/** Anthropic 错误类型映射。 */
function anthropicErrorType(status, code = '') {
  const c = String(code || '').toLowerCase()
  if (c.includes('rate_limit') || c.includes('budget') || c.includes('quota')) return 'rate_limit_error'
  if (status === 429) return 'rate_limit_error'
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 400 || status === 409 || status === 422) return 'invalid_request_error'
  return 'api_error'
}

function toAnthropicErrorBody(status, rawText, parsed) {
  if (parsed && typeof parsed === 'object') {
    const inner = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed
    const code = inner.code || inner.type || parsed.code || ''
    const msg = String(inner.message || parsed.message || rawText || 'FreeCode relay error')
    if (parsed.type === 'error' && parsed.error && inner.message) {
      return {
        type: 'error',
        error: {
          type: inner.type && String(inner.type).endsWith('_error') ? inner.type : anthropicErrorType(status, code),
          message: code && !msg.includes(String(code)) ? `${msg} [${code}]` : msg,
        },
      }
    }
    return {
      type: 'error',
      error: {
        type: anthropicErrorType(status, code),
        message: code && !msg.includes(String(code)) ? `${msg} [${code}]` : msg,
      },
    }
  }
  const trimmed = String(rawText || '').trim().slice(0, 2000)
  return {
    type: 'error',
    error: {
      type: anthropicErrorType(status),
      message: trimmed || `FreeCode relay returned HTTP ${status}`,
    },
  }
}

function extractErrorCodeAndMessage(text) {
  try {
    const j = JSON.parse(text)
    const inner = j?.error && typeof j.error === 'object' ? j.error : j
    const code = String(inner?.code || inner?.type || j?.code || '')
    const msg = String(inner?.message || j?.message || text)
    return { code, message: msg }
  } catch {
    return { code: '', message: String(text || '') }
  }
}

function cleanImageSource(source) {
  if (!source || typeof source !== 'object') return null
  if (source.type === 'base64' && typeof source.data === 'string' && source.data.length > 0) {
    return {
      type: 'base64',
      media_type: typeof source.media_type === 'string' && source.media_type ? source.media_type : 'image/png',
      data: source.data,
    }
  }
  if (source.type === 'url' && typeof source.url === 'string' && source.url) {
    return { type: 'url', url: source.url }
  }
  return null
}

function cleanContentBlocks(content, { allowToolResult = true, stripThinking = false } = {}) {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const out = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    switch (b.type) {
      case 'text': {
        const text = typeof b.text === 'string' ? b.text : ''
        if (text.length > 0) out.push({ type: 'text', text })
        break
      }
      case 'image': {
        const source = cleanImageSource(b.source)
        if (source) out.push({ type: 'image', source })
        break
      }
      case 'tool_use': {
        if (typeof b.id !== 'string' || !b.id || typeof b.name !== 'string' || !b.name) break
        let input = b.input
        if (typeof input === 'string') {
          try {
            input = JSON.parse(input)
          } catch {
            input = {}
          }
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) input = {}
        out.push({ type: 'tool_use', id: b.id, name: b.name, input })
        break
      }
      case 'tool_result': {
        if (!allowToolResult || typeof b.tool_use_id !== 'string' || !b.tool_use_id) break
        let innerContent
        if (typeof b.content === 'string') {
          innerContent = b.content.length > 0 ? b.content : '(empty)'
        } else if (Array.isArray(b.content)) {
          const cleaned = b.content
            .map((sub) => {
              if (!sub || typeof sub !== 'object') return null
              if (sub.type === 'text' && typeof sub.text === 'string' && sub.text.length > 0) {
                return { type: 'text', text: sub.text }
              }
              if (sub.type === 'image') {
                const source = cleanImageSource(sub.source)
                return source ? { type: 'image', source } : null
              }
              return null
            })
            .filter(Boolean)
          innerContent = cleaned.length > 0 ? cleaned : '(empty)'
        } else {
          innerContent = '(empty)'
        }
        out.push({
          type: 'tool_result',
          tool_use_id: b.tool_use_id,
          content: innerContent,
          ...(b.is_error === true ? { is_error: true } : {}),
        })
        break
      }
      case 'thinking': {
        if (stripThinking) break
        // 只保留带签名的 thinking（pi-ai 对 redacted_thinking 已单独标 redacted，不走这里）
        if (typeof b.signature === 'string' && b.signature.length > 0) {
          out.push({ type: 'thinking', thinking: typeof b.thinking === 'string' ? b.thinking : '', signature: b.signature })
        }
        break
      }
      case 'redacted_thinking': {
        if (stripThinking) break
        if (typeof b.data === 'string' && b.data.length > 0) {
          out.push({ type: 'redacted_thinking', data: b.data })
        }
        break
      }
      default:
        // 其它块（document / server_tool_use / citations / cache_control 独立块等）上游未验证，丢弃防 400
        break
    }
  }
  return out
}

function isNonEmptyBlock(b) {
  if (!b) return false
  if (b.type === 'text') return typeof b.text === 'string' && b.text.trim().length > 0
  return true
}

/** 清洗 system 字段：统一为字符串或 text block 数组（无内容则 undefined）。 */
export function cleanSystem(system) {
  if (typeof system === 'string') return system.trim().length > 0 ? system : undefined
  if (Array.isArray(system)) {
    const texts = system
      .map((b) => (typeof b === 'string' ? b : b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
      .filter((t) => t.trim().length > 0)
    if (texts.length === 0) return undefined
    return texts.join('\n\n')
  }
  return undefined
}

/**
 * 清洗 pi-ai / Anthropic SDK 发来的 /v1/messages 请求体为 FreeCode 上游兼容的最小子集。
 * 纯函数，便于单测。
 */
export function cleanAnthropicBody(
  raw,
  { defaultMaxTokens = 8192, maxTokensCap = DEFAULT_MAX_TOKENS, stripThinking = false } = {},
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('request body must be a JSON object')
  }
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : 'free'

  let maxTokens = Number(raw.max_tokens)
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) maxTokens = defaultMaxTokens
  maxTokens = Math.floor(maxTokens)
  if (maxTokensCap > 0 && maxTokens > maxTokensCap) maxTokens = maxTokensCap
  if (maxTokens < 1) maxTokens = 1

  const rawMessages = Array.isArray(raw.messages) ? raw.messages : []
  const cleanedMessages = []
  for (const m of rawMessages) {
    if (!m || typeof m !== 'object') continue
    const role = m.role === 'assistant' ? 'assistant' : 'user'
    const blocks = cleanContentBlocks(m.content, { allowToolResult: role === 'user', stripThinking }).filter(isNonEmptyBlock)
    if (blocks.length === 0) {
      // 整条消息清洗后为空（例如全是被剥掉的无签名 thinking）：直接丢弃，避免空 content 400
      continue
    }
    cleanedMessages.push({ role, content: blocks })
  }

  // 合并相邻同角色消息（保证 Anthropic user/assistant 交替），并把 tool_result 放在 user 内容最前
  const mergedMessages = []
  for (const m of cleanedMessages) {
    const prev = mergedMessages[mergedMessages.length - 1]
    if (prev && prev.role === m.role) {
      prev.content = [...prev.content, ...m.content]
    } else {
      mergedMessages.push({ role: m.role, content: [...m.content] })
    }
  }
  for (const m of mergedMessages) {
    if (m.role !== 'user') continue
    const toolResults = m.content.filter((b) => b.type === 'tool_result')
    const rest = m.content.filter((b) => b.type !== 'tool_result')
    m.content = [...toolResults, ...rest]
    if (m.content.length === 0) m.content = [{ type: 'text', text: ' ' }]
  }
  // 若首条是 assistant（异常调用方），补一条 user 占位
  if (mergedMessages.length > 0 && mergedMessages[0].role === 'assistant') {
    mergedMessages.unshift({ role: 'user', content: [{ type: 'text', text: ' ' }] })
  }

  const body = { model, max_tokens: maxTokens, messages: mergedMessages }

  const sys = cleanSystem(raw.system)
  if (sys !== undefined) body.system = sys

  if (Array.isArray(raw.tools) && raw.tools.length > 0) {
    const tools = raw.tools
      .filter((t) => t && typeof t === 'object' && typeof t.name === 'string' && t.name.length > 0)
      .map((t) => {
        let schema = t.input_schema
        if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
          schema = { type: 'object', properties: {} }
        } else if (!schema.type) {
          schema = { ...schema, type: 'object' }
        }
        return {
          name: t.name,
          description: typeof t.description === 'string' ? t.description : '',
          input_schema: schema,
        }
      })
    if (tools.length > 0) body.tools = tools
  }

  if (body.tools && raw.tool_choice && typeof raw.tool_choice === 'object') {
    const tc = raw.tool_choice
    if (tc.type === 'auto' || tc.type === 'any' || tc.type === 'none') {
      body.tool_choice = { type: tc.type }
    } else if (tc.type === 'tool' && typeof tc.name === 'string' && tc.name) {
      body.tool_choice = { type: 'tool', name: tc.name }
    }
  }

  if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature) && raw.temperature >= 0 && raw.temperature <= 1) {
    body.temperature = raw.temperature
  }
  if (typeof raw.top_p === 'number' && Number.isFinite(raw.top_p) && raw.top_p > 0 && raw.top_p <= 1) {
    body.top_p = raw.top_p
  }
  if (Number.isInteger(raw.top_k) && raw.top_k >= 1) body.top_k = raw.top_k
  if (Array.isArray(raw.stop_sequences)) {
    const stops = raw.stop_sequences.filter((s) => typeof s === 'string' && s.length > 0)
    if (stops.length > 0) body.stop_sequences = stops
  }

  body.stream = raw.stream !== false
  return body
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function combineSignals(signals) {
  const list = signals.filter(Boolean)
  if (list.length === 0) return undefined
  if (list.length === 1) return list[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list)
  const ac = new AbortController()
  for (const s of list) {
    if (s.aborted) {
      ac.abort(s.reason)
      break
    }
    s.addEventListener('abort', () => ac.abort(s.reason), { once: true })
  }
  return ac.signal
}

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function writeJson(res, status, obj, extraHeaders = {}) {
  const text = JSON.stringify(obj)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders,
  })
  res.end(text)
}

/**
 * 计算遇到 FreeCode 429 限速时该等多久再重试。
 * 上游同时会给 retry-after（秒）和错误文案 "Try again in N seconds."，优先取更大的那个并加一点缓冲，
 * 保证窗口真正复位；并发忙（All runs are busy）没有秒数时退回固定 5 秒。
 */
function computeRateLimitWaitMs(retryAfterHeader, message, fallbackMs = 5000, bufferMs = 1200) {
  let waitMs = 0
  const h = Number(retryAfterHeader)
  if (retryAfterHeader != null && retryAfterHeader !== '' && Number.isFinite(h) && h >= 0) waitMs = h * 1000
  const m = /try again in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)?/i.exec(message || '')
  if (m) {
    const n = Number(m[1])
    if (Number.isFinite(n)) {
      const unit = (m[2] || 's').toLowerCase()
      // 毫秒单位（ms / milliseconds）直接按毫秒算，其余（s / sec / seconds）按秒算
      const milliseconds = unit === 'ms' || unit.startsWith('ms') || unit.startsWith('milli')
      waitMs = Math.max(waitMs, milliseconds ? n : n * 1000)
    }
  }
  if (!(waitMs > 0)) waitMs = fallbackMs
  return Math.ceil(waitMs + bufferMs)
}

/** 极端兜底：已经给流式客户端发了 200 SSE 头、但上游最终回了普通 JSON 时，把它包成合法的 Anthropic SSE 事件。 */
function writeJsonMessageAsSse(res, text) {
  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'upstream returned an unexpected non-JSON body' } })}\n\n`)
    res.end()
    return
  }
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
  const blocks = Array.isArray(msg.content) ? msg.content : []
  send('message_start', {
    type: 'message_start',
    message: { ...msg, content: [], stop_reason: null, stop_sequence: null },
  })
  blocks.forEach((block, index) => {
    if (block?.type === 'text') {
      send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text || '' } })
    } else {
      send('content_block_start', { type: 'content_block_start', index, content_block: block })
    }
    send('content_block_stop', { type: 'content_block_stop', index })
  })
  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: msg.stop_reason ?? 'end_turn', stop_sequence: msg.stop_sequence ?? null },
    usage: { output_tokens: msg.usage?.output_tokens ?? 0 },
  })
  send('message_stop', { type: 'message_stop' })
  res.end()
}

/**
 * 创建本地 shim。
 * @param {object} deps
 * @param {(opts?: {force?: boolean}) => object} deps.getRelayConfig - 读 FreeCode relay 连接信息
 * @param {() => Array<{id: string, maxTokens?: number, enabled?: boolean}>} deps.getCatalog - 当前模型目录
 * @param {() => boolean} [deps.getEmberAutoFallback] - muse-ember 区域受限是否自动回退 free
 * @param {object} [deps.logger]
 * @param {number} [deps.maxTransientAttempts] - 瞬态故障最大尝试次数（含首次）
 * @param {() => Promise<boolean>} [deps.ensureRelay] - 连不上本机 relay 时调用（例如自动拉起 FreeCode 桌面端），返回 true 表示可重试
 */
export function createFreecodeShim({
  getRelayConfig,
  getCatalog,
  getEmberAutoFallback = () => true,
  logger,
  maxTransientAttempts = 3,
  maxConcurrent = 1,
  renewMs = RENEW_MS,
  maxRateLimitRetries = 4,
  maxRateLimitWaitMs = 90_000,
  rateLimitBufferMs = 1200,
  ensureRelay = null,
  getConnectionStatus = null,
  getNativeSessions = readFreecodeNativeSessions,
  sessionPoolTtlMs = 5_000,
} = {}) {
  let server = null
  let port = 0
  const token = randomBytes(32).toString('base64url')
  const conversations = new Map() // 首条用户消息 -> { sessionId, createdAt, plain }
  let nativeSessions = []
  let nativeSessionsLoadedAt = 0
  let nativeSessionsLoading = null
  let nativeSessionCursor = 0
  let turnCounter = 0
  const stats = {
    requests: 0,
    lastStatus: null,
    lastLatencyMs: null,
    lastFirstTokenMs: null,
    lastModel: null,
    lastFallback: '',
    lastError: '',
    lastRequestAt: 0,
    inflight: 0,
    queued: 0,
    preemptedTitles: 0,
    lastQueueWaitMs: null,
  }
  let emberUnavailableUntil = 0

  // ===== 本地并发闸门 =====
  // FreeCode 账号同时大约只允许 2 路推理；超了会立刻 429「All runs are busy」且不排队。
  // 桌面端自身也可能占着名额，所以默认在插件本地串行化（maxConcurrent=1）：
  //  - 主对话请求优先；
  //  - DSH 的标题生成等后台请求只在没有主对话请求时占用名额，若有主对话在等/到达会被抢占让位；
  //  - 排队只在插件本地发生，发到 FreeCode 的并发数永远不超过上限，从根上避免自己把自己顶到 429。
  const gateLimit = Math.max(1, Math.floor(Number(maxConcurrent) || 1))
  const gate = { active: [], waiters: [] }

  function grantWaiter(index) {
    const w = gate.waiters.splice(index, 1)[0]
    if (!w) return
    w.signal?.removeEventListener('abort', w.onAbort)
    const slot = { kind: w.kind, controller: new AbortController(), preempted: false, startedAt: Date.now() }
    gate.active.push(slot)
    stats.inflight = gate.active.length
    stats.queued = gate.waiters.length
    stats.lastQueueWaitMs = Date.now() - w.enqueuedAt
    w.resolve(slot)
  }

  function pumpGate() {
    // 槽满时，若还有主请求在排队，且占槽的是后台请求（标题生成等）→ 抢占它，让主对话立刻拿到槽。
    if (gate.active.length >= gateLimit && gate.waiters.some((w) => w.kind === 'main')) {
      for (const slot of gate.active) {
        if (slot.kind === 'bg' && !slot.preempted) {
          slot.preempted = true
          stats.preemptedTitles++
          try {
            slot.controller.abort(new Error('preempted by main chat request'))
          } catch {
            /* ignore */
          }
        }
      }
    }
    while (gate.active.length < gateLimit && gate.waiters.length > 0) {
      const mainIdx = gate.waiters.findIndex((w) => w.kind === 'main')
      if (mainIdx >= 0) {
        grantWaiter(mainIdx)
        continue
      }
      // 没有主请求在等，才轮到后台请求
      grantWaiter(0)
    }
    stats.inflight = gate.active.length
    stats.queued = gate.waiters.length
  }

  function acquireSlot(kind, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error('request aborted'), { name: 'AbortError' }))
        return
      }
      const waiter = { kind, signal, resolve, reject, enqueuedAt: Date.now(), onAbort: null }
      waiter.onAbort = () => {
        const i = gate.waiters.indexOf(waiter)
        if (i >= 0) gate.waiters.splice(i, 1)
        stats.queued = gate.waiters.length
        reject(Object.assign(new Error('request aborted'), { name: 'AbortError' }))
      }
      signal?.addEventListener('abort', waiter.onAbort, { once: true })
      gate.waiters.push(waiter)
      stats.queued = gate.waiters.length
      pumpGate()
    })
  }

  function releaseSlot(slot) {
    const i = gate.active.indexOf(slot)
    if (i >= 0) gate.active.splice(i, 1)
    stats.inflight = gate.active.length
    pumpGate()
  }

  /** 判断一个请求是不是 DSH 后台请求（标题生成 / 非流式探测），这类请求优先级低。 */
  function isBackgroundPayload(payload) {
    const sys = typeof payload.system === 'string' ? payload.system : ''
    if (sys.includes('Create a concise title for an AI coding-assistant session')) return true
    // pi-ai 对话请求总是流式的；非流式只来自面板「测试连接」等探测。
    if (payload.stream !== true) return true
    return false
  }

  // ===== 与 FreeCode 桌面端引擎（@freecode/tui-v2 的 model.request 钩子）保持一致的请求头 =====
  // 官方真实请求：x-freecode-conversation 与 x-freecode-engine-session 都是引擎会话 ID
  // `ses_freecode_chat_<32hex>`（两者相同，带前缀）；created-at 用该会话的创建毫秒；
  // 主对话每次请求带新的 x-freecode-account-turn（v4 UUID）。x-freecode-engine-prompt 只在
  // 官方引擎能拿到真实 msg_ 消息 ID 时发送，插件没有真实消息 ID，所以不伪造该头。
  // 云端只认官方引擎创建并登记过的会话 ID：本插件从 opencode.db 只读分配已有原生会话。
  function conversationKeyFor(payload) {
    const firstUser = payload.messages.find((m) => m.role === 'user') || payload.messages[0]
    return stableHex(`fc-conv:${JSON.stringify(firstUser?.content ?? [])}`, 32)
  }

  async function refreshNativeSessions(force = false) {
    if (!force && Date.now() - nativeSessionsLoadedAt < sessionPoolTtlMs) return
    if (nativeSessionsLoading) return nativeSessionsLoading
    nativeSessionsLoading = (async () => {
      try {
        const rows = (await getNativeSessions()) || []
        nativeSessions = rows
          .filter((r) => /^ses_freecode_chat_[a-f0-9]{32}$/.test(String(r?.sessionId || '')))
          .map((r) => ({ sessionId: String(r.sessionId), createdAt: String(r.createdAt ?? Date.now()) }))
      } catch (error) {
        logger?.warn?.('[freecode] 读取原生会话列表失败：' + (error?.message || error))
        nativeSessions = []
      } finally {
        nativeSessionsLoadedAt = Date.now()
        nativeSessionsLoading = null
      }
    })()
    return nativeSessionsLoading
  }

  function newConversation(key, { plain = false, next = false } = {}) {
    if (nativeSessions.length > 0) {
      // 轮转使用官方原生会话，优先最久未使用的；每个 Magpie 会话独立绑定一个。
      const row = nativeSessions[nativeSessionCursor % nativeSessions.length]
      nativeSessionCursor++
      return { sessionId: row.sessionId, createdAt: row.createdAt, plain }
    }
    // 未找到官方原生会话时的兜底：格式与官方一致，但需要先在官方窗口聊一句才会被云端登记。
    const hex = stableHex(`fc-conv-fallback:${next ? 'next:' : ''}${key}:${++turnCounter}`, 32)
    return { sessionId: `ses_freecode_chat_${hex}`, createdAt: String(Date.now()), plain }
  }

  function getConversation(key) {
    let c = conversations.get(key)
    if (!c) {
      c = newConversation(key)
      if (conversations.size > 5000) conversations.delete(conversations.keys().next().value)
      conversations.set(key, c)
    }
    return c
  }

  function rotateConversation(key) {
    const c = newConversation(key, { plain: true, next: true })
    conversations.delete(key)
    conversations.set(key, c)
    return c
  }

  function systemTextOf(payload) {
    const sys = payload.system
    if (typeof sys === 'string') return sys
    if (Array.isArray(sys)) return sys.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('\n')
    return ''
  }

  /** 标题生成等后台小请求：引擎走非 primary 通道，带 x-freecode-utility-model-request: 1，不带账户轮次头。 */
  function isUtilityPayload(payload) {
    return systemTextOf(payload).includes('Create a concise title for an AI coding-assistant session')
  }

  function buildUpstreamHeaders(cfg, payload, rawHeaders, conversation) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-api-key': cfg.relayKey,
      authorization: `Bearer ${cfg.relayKey}`,
      'anthropic-version': typeof rawHeaders['anthropic-version'] === 'string' ? rawHeaders['anthropic-version'] : '2023-06-01',
      'user-agent': 'opencode/latest/2.5.1/desktop',
      'x-freecode-conversation': conversation.sessionId,
      'x-freecode-conversation-created-at': conversation.createdAt,
    }

    if (isUtilityPayload(payload)) {
      headers['x-freecode-utility-model-request'] = '1'
      return { headers, turn: null }
    }

    headers['x-freecode-engine-session'] = conversation.sessionId
    // 每次请求（含重试）都必须是新的 v4 UUID：同一个 turn 复用会被 relay 以 409 取消。
    const turn = randomUUID()
    headers['x-freecode-account-turn'] = turn

    if (payload.model === 'muse-ember') {
      const lastUser = [...payload.messages].reverse().find((m) => m.role === 'user') || payload.messages[0]
      // 与桌面引擎一致：ember 回退轮次 ID 用 msg_ 前缀的消息 ID。
      headers['x-freecode-ember-turn-id'] = `msg_${stableHex(
        `fc-turn:${JSON.stringify(lastUser?.content ?? [])}:${Date.now()}:${++turnCounter}`,
        32,
      )}`
    }
    return { headers, turn }
  }

  // 与引擎 freecode.turn 管理器一致：每 45 秒向 relay POST /account-turn {turn, action:"renew"} 续期，
  // 否则 relay 会在 2×45s 无续期后中止上游请求（409 engine_cancelled）；回合结束时发 release。
  function startTurnKeepalive(cfg, turn) {
    const origin = cfg.baseURL.replace(/\/v1\/?$/, '')
    let stopped = false
    let retryTimer = null
    let renewAt = Date.now() + renewMs
    const post = async (action) => {
      try {
        const r = await fetch(`${origin}${ACCOUNT_TURN_PATH}`, {
          method: 'POST',
          // /account-turn 与 /v1/messages 走同一个本地 relay 鉴权：缺 x-api-key/authorization 会被 401，
          // 续期与 release 全部失效 → 客户端取消后上游 run 一直占着并发名额（后面只能收到 429 All runs are busy）。
          headers: {
            'content-type': 'application/json',
            'x-api-key': cfg.relayKey,
            authorization: `Bearer ${cfg.relayKey}`,
          },
          body: JSON.stringify({ turn, action }),
          signal: AbortSignal.timeout(6000),
          redirect: 'error',
        })
        await r.body?.cancel?.().catch(() => {})
        return r.status
      } catch {
        return 0
      }
    }
    const renew = async () => {
      if (stopped) return
      const deadline = renewAt + renewMs
      renewAt = Date.now() + renewMs
      const status = await post('renew')
      if (stopped || status === 204 || status === 200) return
      const delay = 3000 + Math.floor(Math.random() * 4000)
      if (Date.now() + delay + 6000 >= deadline) return
      retryTimer = setTimeout(renew, delay)
      retryTimer.unref?.()
    }
    const timer = setInterval(renew, renewMs)
    timer.unref?.()
    return () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      clearTimeout(retryTimer)
      post('release')
    }
  }

  function findModelLimit(modelId) {
    const m = (getCatalog?.() || []).find((x) => x.id === modelId)
    return m && Number(m.maxTokens) > 0 ? Number(m.maxTokens) : DEFAULT_MAX_TOKENS
  }

  /**
   * 把清洗后的 Anthropic 请求转发到 FreeCode 本地 relay，带重试与 muse-ember 降级。
   * @returns {Promise<{upstream: Response, fallbackToFree: boolean, attempts: number}>}
   */
  async function forwardToRelay(payload, rawHeaders, signal, { rebuildPayload = null, onRateLimitWait = null } = {}) {
    let currentPayload = payload
    let fallbackToFree = false
    let attempts = 0
    const maxTransient = Math.max(1, maxTransientAttempts)
    await refreshNativeSessions()
    if (nativeSessions.length === 0) {
      logger?.warn?.('[freecode] 未找到官方 FreeCode 原生会话：请先在 FreeCode 官方窗口发一条消息，插件才能借用已登记的会话 ID')
    }
    const convKey = conversationKeyFor(payload)
    let rotatedFor403 = false
    let plainApplied = false
    let rateLimitRetries = 0
    let autoStartTried = false
    let forceConfig = false

    // 已知 muse-ember 在本机所在区域不可用：缓存有效期内直接发 free，省掉每次的 403 往返等待。
    if (currentPayload.model === 'muse-ember' && getEmberAutoFallback() && Date.now() < emberUnavailableUntil) {
      fallbackToFree = true
      currentPayload = { ...payload, model: 'free' }
    }

    while (true) {
      let restart = false
      for (let attempt = 1; attempt <= maxTransient; attempt++) {
        attempts++
        if (signal?.aborted) throw Object.assign(new Error('request aborted'), { name: 'AbortError' })

        // 云端已经把这个逻辑会话标成坏会话后，后续请求（客户端还会回放旧的带签名 thinking）一律剥掉 thinking 再发。
        const conversation = getConversation(convKey)
        if (conversation.plain && !plainApplied && rebuildPayload) {
          currentPayload = rebuildPayload(true)
          plainApplied = true
        }

        const cfg = getRelayConfig({ force: attempt > 1 || forceConfig || rateLimitRetries > 0 })
        forceConfig = false
        if (!cfg || !cfg.ok) {
          if (ensureRelay && !autoStartTried && !signal?.aborted) {
            autoStartTried = true
      logger?.warn?.('free-code-relay: FreeCode 本地 relay 配置不可用，尝试自动启动 FreeCode 桌面端…')
            const started = await ensureRelay()
            if (started && !signal?.aborted) {
              forceConfig = true
              attempt--
              continue
            }
          }
          const err = new Error(cfg?.error || 'FreeCode 本地 relay 配置不可用（请确认 FreeCode 已启动并登录）')
          err.httpStatus = 503
          throw err
        }

        const { headers, turn } = buildUpstreamHeaders(cfg, currentPayload, rawHeaders, conversation)
        const targetUrl = `${cfg.baseURL.replace(/\/+$/, '')}/messages`
        const endTurn = turn ? startTurnKeepalive(cfg, turn) : null

        let upstream
        try {
          const timeoutSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
          upstream = await fetch(targetUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(currentPayload),
            signal: combineSignals([signal, timeoutSignal]),
            redirect: 'error',
          })
        } catch (error) {
          endTurn?.()
          if (signal?.aborted || error?.name === 'AbortError') throw error
          const msg = error?.cause?.message || error?.message || String(error)
          const code = error?.cause?.code || error?.code || ''
          // 瞬时连接失败先刷新配置重试原端口：一次抖动就调 ensureRelay 容易触发多余的桌面端拉起。
          if (attempt < maxTransient) {
            logger?.warn?.(`free-code-relay: relay fetch failed (${code || msg}), retry ${attempt}/${maxTransient - 1}`)
            await sleep(300 * attempt, signal)
            forceConfig = true
            continue
          }
          if (!autoStartTried && ensureRelay && isConnectionFailure(code)) {
            // 桌面端被关掉 / 还没起来：拉起来后重读 opencode.json（端口和 relayKey 都会变）再重试同一轮。
            autoStartTried = true
      logger?.warn?.(`free-code-relay: 连不上本机 relay（${code}），尝试自动启动 FreeCode 桌面端…`)
            const started = await ensureRelay()
            if (started && !signal?.aborted) {
              forceConfig = true
              attempt--
              continue
            }
          }
          throw errWithDetail(msg, code)
        }

        if (upstream.ok) {
          return { upstream, fallbackToFree, attempts, endTurn }
        }

        const errText = await upstream.text()
        endTurn?.()
        const { code: errCode, message: errMessage } = extractErrorCodeAndMessage(errText)
        const status = upstream.status

        if (
          currentPayload.model === 'muse-ember' &&
          !fallbackToFree &&
          getEmberAutoFallback() &&
          (status === 429 ||
            (status === 403 && (errCode.includes('region') || errCode.includes('model_gateway') || /region/i.test(errMessage))) ||
            errCode === 'unsupported_model_route')
        ) {
        logger?.warn?.(`free-code-relay: muse-ember unavailable (${status} ${errCode}), falling back to free`)
          emberUnavailableUntil = Date.now() + EMBER_UNAVAILABLE_TTL_MS
          fallbackToFree = true
          currentPayload = { ...payload, model: 'free' }
          restart = true
          break
        }

        // 云端会把失败过的 conversation 记成坏状态：同一个会话 ID 之后一直 403；
        // 另外带签名的 thinking / redacted_thinking 绑定会话 ID，旧的签名（过期或属于旧会话）也会 403。
        // 所以换新会话 ID 时必须同时剥掉历史里的全部 thinking 签名（plain 模式），并让该逻辑会话之后的请求都保持剥签名。
        const looksLikeModelGate = /region|model_gateway|unsupported_model_route/i.test(`${errCode} ${errMessage}`)
        if (
          status === 403 &&
          !rotatedFor403 &&
          !isUtilityPayload(currentPayload) &&
          currentPayload.model !== 'muse-ember' &&
          !looksLikeModelGate &&
          rebuildPayload
        ) {
          rotatedFor403 = true
          rotateConversation(convKey)
          currentPayload = rebuildPayload(true)
          plainApplied = true
        logger?.warn?.(`free-code-relay: relay rejected conversation (${errCode || status}), switching to a fresh conversation without thinking signatures and retrying once`)
          restart = true
          break
        }

        // FreeCode 免费账号按分钟限速（约 2 次模型请求/分钟），429 自带 retry-after 与 "Try again in N seconds"。
        // 工具回合一回合要两次模型请求，第二次几乎必撞限速；与其把 429 立刻甩给客户端让它反复重试，
        // 不如在这里按服务端给的秒数等窗口复位后自动重试（期间由 handleMessages 发 SSE ping 保活）。
        const retryAfterHeader = upstream.headers.get('retry-after')
        if (status === 429 && errCode === 'rate_limit_error') {
          const waitMs = computeRateLimitWaitMs(retryAfterHeader, errMessage, 5000, rateLimitBufferMs)
          if (rateLimitRetries < maxRateLimitRetries && waitMs <= maxRateLimitWaitMs) {
            rateLimitRetries++
            logger?.warn?.(
              `free-code-relay: rate limited by FreeCode (${errMessage}); waiting ${(waitMs / 1000).toFixed(1)}s then retrying (${rateLimitRetries}/${maxRateLimitRetries})`,
            )
            onRateLimitWait?.({ waitMs, attempt: rateLimitRetries, code: errCode, message: errMessage })
            await sleep(waitMs, signal)
            attempt--
            continue
          }
        }

        const isTransient =
          status === 500 ||
          status === 502 ||
          status === 503 ||
          status === 504 ||
          (status === 429 && errCode === 'auth_network_unavailable')

        if (isTransient && attempt < maxTransient) {
        logger?.warn?.(`free-code-relay: upstream HTTP ${status} (${errCode}), retry ${attempt}/${maxTransient - 1}`)
          await sleep(600 * attempt, signal)
          continue
        }

        const bodyObj = toAnthropicErrorBody(status, errText, tryParseJson(errText))
        if (status === 429 && /All runs are busy|concurrency|too many/i.test(`${bodyObj.error.message} ${errCode}`)) {
          bodyObj.error.message = `${bodyObj.error.message}（FreeCode 账号并发已满：最多约 2 路同时推理，超出会直接报错不排队。请等 FreeCode 桌面端里正在跑的回合结束，或关闭其它并行会话后再试）`
        }
        const err = new Error(bodyObj.error.message)
        err.httpStatus = status
        err.anthropicBody = bodyObj
        err.retryAfter = retryAfterHeader || undefined
        err.fallbackToFree = fallbackToFree
        throw err
      }
      if (!restart) break
    }
  }

  async function handleMessages(req, res) {
    const startedAt = Date.now()
    stats.requests++
    stats.lastRequestAt = startedAt

    const chunks = []
    let total = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > MAX_REQUEST_BYTES) {
        writeJson(res, 413, { type: 'error', error: { type: 'invalid_request_error', message: 'request body too large' } })
        return
      }
      chunks.push(buf)
    }

    let rawBody
    try {
      rawBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    } catch {
      writeJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid JSON body' } })
      return
    }

    const requestedModel = typeof rawBody?.model === 'string' ? rawBody.model : ''
    const cap = findModelLimit(requestedModel)
    const rebuildPayload = (stripThinking) =>
      cleanAnthropicBody(rawBody, { defaultMaxTokens: 8192, maxTokensCap: cap, stripThinking })
    let payload
    try {
      payload = rebuildPayload(false)
    } catch (error) {
      writeJson(res, 400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: error instanceof Error ? error.message : String(error) },
      })
      return
    }

    // 若传入的是本 provider 未启用或不存在的模型且非已知模型，尽量仍交给上游判断（不硬拦，避免误伤新模型）
    const controller = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) controller.abort()
    }
    res.on('close', onClose)

    // 本地并发闸门：主对话优先，后台请求（非流式 / 标题生成）在槽满时可被主对话抢占让位。
    const kind = isBackgroundPayload(payload) ? 'bg' : 'main'
    let slot = null
    try {
      slot = await acquireSlot(kind, controller.signal)
    } catch {
      res.off('close', onClose)
      if (!res.writableEnded) res.destroy()
      return
    }
    const upstreamSignal = combineSignals([controller.signal, slot.controller.signal])

    // 遇到上游 429 限速需要原地等几十秒时：若客户端要的是 SSE，就先回 200 + SSE 头并每 10 秒发一个 ping，
    // 免得网关/客户端等响应头超时把请求掐掉，也避免界面被误判为卡死。等上游恢复后正常转发。
    let waitSseStarted = false
    let pingTimer = null
    const sendPing = () => {
      if (res.writableEnded || res.destroyed) return
      try {
        res.write('event: ping\ndata: {"type":"ping"}\n\n')
      } catch {
        /* socket 已断 */
      }
    }
    const stopPings = () => {
      if (pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
    }
    const onRateLimitWait = () => {
      if (waitSseStarted || payload.stream !== true || res.headersSent || res.destroyed) return
      waitSseStarted = true
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-freecode-relay-wait': 'rate-limit',
      })
      res.flushHeaders?.()
      sendPing()
      pingTimer = setInterval(sendPing, 10_000)
      pingTimer.unref?.()
    }

    let endTurn = null
    try {
      const result = await forwardToRelay(payload, req.headers, upstreamSignal, { rebuildPayload, onRateLimitWait })
      endTurn = result.endTurn
      stopPings()
      const { upstream, fallbackToFree } = result
      const contentType = upstream.headers.get('content-type') || (payload.stream ? 'text/event-stream' : 'application/json')

      if (!upstream.body) {
        const text = await upstream.text()
        stats.lastStatus = upstream.status
        stats.lastModel = payload.model
        stats.lastFallback = fallbackToFree ? 'free' : (upstream.headers.get('x-freecode-model-fallback') || '')
        if (waitSseStarted) {
          if (contentType.includes('text/event-stream')) {
            res.end(text)
          } else {
            writeJsonMessageAsSse(res, text)
          }
        } else {
          res.writeHead(upstream.status, { 'content-type': contentType })
          res.end(text)
        }
        return
      }

      if (contentType.includes('text/event-stream')) {
        const extraHeaders = {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        }
        const fb = upstream.headers.get('x-freecode-model-fallback')
        if (fb) extraHeaders['x-freecode-model-fallback'] = fb
        stats.lastStatus = 200
        stats.lastModel = payload.model
        stats.lastFallback = fallbackToFree ? 'free' : (fb || '')
        if (!waitSseStarted) {
          res.writeHead(200, extraHeaders)
          // 立刻把响应头刷出去，客户端无需等上游首个数据块。
          res.flushHeaders?.()
        }
        const reader = upstream.body.getReader()
        const onAbortClose = () => {
          reader.cancel().catch(() => {})
        }
        res.on('close', onAbortClose)
        let firstTokenAt = 0
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.byteLength > 0) {
              if (firstTokenAt === 0) {
                firstTokenAt = Date.now()
                stats.lastFirstTokenMs = firstTokenAt - startedAt
              }
              const ok = res.write(Buffer.from(value))
              if (!ok) {
                await new Promise((r) => res.once('drain', r))
              }
            }
          }
          if (!res.writableEnded) res.end()
        } catch (streamErr) {
          if (!res.writableEnded && !controller.signal.aborted) {
            const msg = streamErr instanceof Error ? streamErr.message : String(streamErr)
            const friendly = slot.controller.signal.aborted ? '后台请求已被主对话请求抢占并中止，稍后重试即可' : msg
            res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: friendly } })}\n\n`)
            res.end()
          }
        } finally {
          res.off('close', onAbortClose)
        }
        stats.lastLatencyMs = Date.now() - startedAt
        stats.lastError = ''
        return
      }

      const buf = Buffer.from(await upstream.arrayBuffer())
      stats.lastStatus = upstream.status
      stats.lastModel = payload.model
      stats.lastFallback = fallbackToFree ? 'free' : (upstream.headers.get('x-freecode-model-fallback') || '')
      stats.lastLatencyMs = Date.now() - startedAt
      stats.lastError = ''
      if (waitSseStarted) {
        writeJsonMessageAsSse(res, buf.toString('utf8'))
        return
      }
      res.writeHead(upstream.status, {
        'content-type': contentType,
        'content-length': buf.byteLength,
      })
      res.end(buf)
    } catch (error) {
      stopPings()
      if (res.writableEnded) return
      if (controller.signal.aborted || res.destroyed) {
        res.destroy()
        return
      }
      stats.lastStatus = error.httpStatus || 502
      stats.lastLatencyMs = Date.now() - startedAt
      stats.lastModel = payload.model
      stats.lastError = error.message
      const status = error.httpStatus || 502
      const bodyObj =
        error.anthropicBody ||
        {
          type: 'error',
          error: {
            type: status === 502 ? 'api_error' : anthropicErrorType(status),
            message:
              status === 502 && !error.code
                ? `FreeCode 本地 relay 暂时不可用：${error.message}（请确认 FreeCode 桌面端正在运行并已登录）`
                : error.message,
          },
        }
      if (waitSseStarted) {
        // 已经回过 200 SSE 头：错误只能作为 SSE error 事件送达。
        res.write(`event: error\ndata: ${JSON.stringify(bodyObj)}\n\n`)
        res.end()
        return
      }
      if (slot?.controller.signal.aborted) {
        // 被主对话抢占：给后台请求一个明确的错误，方便调用方重试
        writeJson(res, 503, {
          type: 'error',
          error: { type: 'overloaded_error', message: '后台请求（标题生成/连接测试等）已被主对话请求抢占并中止，稍后重试即可' },
        })
        return
      }
      writeJson(res, status, bodyObj, error.retryAfter ? { 'retry-after': error.retryAfter } : {})
    } finally {
      stopPings()
      endTurn?.()
      res.off('close', onClose)
      releaseSlot(slot)
    }
  }

  async function handleRequest(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      writeJson(res, 403, { type: 'error', error: { type: 'permission_error', message: 'loopback only' } })
      return
    }

    const xKey = req.headers['x-api-key']
    const auth = req.headers.authorization
    const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const presented = typeof xKey === 'string' && xKey ? xKey : bearer
    if (presented !== token) {
      writeJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid shim API key' } })
      return
    }

    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname.replace(/\/+$/, '') || '/'
    } catch {
      pathname = '/'
    }

    if (req.method === 'POST' && (pathname.endsWith('/messages') || pathname === '/messages')) {
      await handleMessages(req, res)
      return
    }

    if (req.method === 'POST' && pathname.endsWith('/count_tokens')) {
      // 粗略估算（仅供 SDK 计数接口兼容，正常对话不走这里）
      let size = 0
      for await (const c of req) size += c.byteLength
      writeJson(res, 200, { input_tokens: Math.max(1, Math.ceil(size / 3.5)) })
      return
    }

    if (req.method === 'GET' && (pathname.endsWith('/models') || pathname === '/models')) {
      const list = (getCatalog?.() || []).filter((m) => m.enabled !== false)
      const now = new Date().toISOString()
      writeJson(res, 200, {
        data: list.map((m) => ({
          type: 'model',
          id: m.id,
          display_name: m.name || m.id,
          created_at: now,
        })),
        has_more: false,
        first_id: list[0]?.id ?? null,
        last_id: list[list.length - 1]?.id ?? null,
      })
      return
    }

    if (req.method === 'GET' && pathname === '/health') {
  writeJson(res, 200, { ok: true, service: 'magpie-freecode-relay', ...stats })
      return
    }

    if (req.method === 'GET' && pathname === '/status' && getConnectionStatus) {
      const status = await getConnectionStatus({ force: false })
      writeJson(res, status.ok ? 200 : 503, status)
      return
    }

    writeJson(res, 404, { type: 'error', error: { type: 'not_found_error', message: `Not found: ${req.method} ${pathname}` } })
  }

  function baseUrl() {
    return `http://127.0.0.1:${port}`
  }

  return {
    async start() {
      if (server) return port
      server = http.createServer((req, res) => {
        handleRequest(req, res).catch((error) => {
          if (!res.writableEnded) {
            writeJson(res, 500, {
              type: 'error',
              error: { type: 'api_error', message: error instanceof Error ? error.message : String(error) },
            })
          }
        })
      })
      server.requestTimeout = 0
      server.headersTimeout = 60_000
      server.keepAliveTimeout = 120_000
      await new Promise((resolve, reject) => {
        const onError = (err) => reject(err)
        server.once('error', onError)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', onError)
          resolve()
        })
      })
      port = server.address().port
      return port
    },
    async close() {
      if (!server) return
      const s = server
      server = null
      port = 0
      await new Promise((resolve) => {
        s.closeAllConnections?.()
        s.close(() => resolve())
      })
    },
    baseUrl,
    port() {
      return port
    },
    token() {
      return token
    },
    stats() {
      return { ...stats }
    },
    /** 面板「测试连接」用：完整走一遍本地 shim HTTP → FreeCode relay → 云端。 */
    async runTest(modelId = 'free') {
      const t0 = Date.now()
      try {
        const res = await fetch(`${baseUrl()}/v1/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': token,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: modelId,
            max_tokens: 256,
            stream: false,
            messages: [{ role: 'user', content: 'Reply with exactly one word: OK' }],
          }),
          signal: AbortSignal.timeout(60_000),
        })
        const text = await res.text()
        const latencyMs = Date.now() - t0
        const json = tryParseJson(text)
        if (!res.ok) {
          const msg = json?.error?.message || text.slice(0, 400) || `HTTP ${res.status}`
          return { ok: false, status: res.status, latencyMs, model: modelId, error: msg }
        }
        const blocks = Array.isArray(json?.content) ? json.content : []
        const reply = blocks
          .filter((b) => b && b.type === 'text')
          .map((b) => b.text)
          .join('')
          .trim()
        const upstreamModel = json?.model || modelId
        return {
          ok: true,
          status: res.status,
          latencyMs,
          model: modelId,
          upstreamModel,
          fellBack: modelId === 'muse-ember' && upstreamModel !== 'muse-ember',
          reply: reply.slice(0, 200) || '(ok)',
        }
      } catch (error) {
        return {
          ok: false,
          status: 0,
          latencyMs: Date.now() - t0,
          model: modelId,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}

function tryParseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function isConnectionFailure(code) {
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND' || code === 'EAI_AGAIN'
}

function errWithDetail(msg, code) {
  const e = new Error(code ? `${msg} [${code}]` : msg)
  if (code) e.code = code
  return e
}

export { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS }
