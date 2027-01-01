// 测试辅助：本地 mock FreeCode relay + 临时 opencode.json
import http from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const RELAY_KEY = 'relay-secret-key-for-tests'

export async function startMockRelay(handler) {
  const requests = []
  const turns = [] // /account-turn 控制请求（renew / release）
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = null
    try {
      body = JSON.parse(raw)
    } catch {
      /* 非 JSON 请求体保持 null */
    }
    const entry = { method: req.method, url: req.url, headers: req.headers, body, raw, at: Date.now() }
    if (req.url === '/account-turn') {
      // 与真实 relay 一致：/account-turn 也要过本地鉴权（x-api-key 或 Authorization: Bearer），
      // 且 turn 为 v4 UUID、action 为 renew/release，全部合法才 204；否则 401/400。
      turns.push(entry)
      const authOk = req.headers['x-api-key'] === RELAY_KEY || req.headers.authorization === `Bearer ${RELAY_KEY}`
      if (!authOk) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Unauthorized' } }))
        return
      }
      const ok = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(body?.turn || '') && ['renew', 'release'].includes(body?.action)
      res.writeHead(ok ? 204 : 400)
      res.end()
      return
    }
    requests.push(entry)
    try {
      await handler(entry, res, req)
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      if (!res.writableEnded) res.end(JSON.stringify({ error: { message: String(error?.message || error) } }))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const origin = `http://127.0.0.1:${port}`
  return {
    origin,
    baseURL: `${origin}/v1`,
    requests,
    turns,
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

export function jsonResponse(res, status, obj, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  const text = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers })
  res.end(text)
}

export function defaultModels() {
  return {
    free: {
      name: 'DeepSeek 4.1 Flash 12-14',
      limit: { context: 200000, output: 32768 },
      capabilities: { input: ['text', 'image'] },
    },
    'muse-ember': {
      name: 'Muse Ember 1.1',
      limit: { context: 200000, output: 16384 },
      capabilities: { input: ['text', 'image'] },
    },
  }
}

/** 写一份临时 opencode.json，返回文件路径。 */
export function makeConfigDir(origin, { models = defaultModels(), relayKey = RELAY_KEY, account = { name: 'Tester', email: 'tester@example.com' } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-freecode-test-'))
  const file = join(dir, 'opencode.json')
  const json = {
    plugins: [
      {
        package: '@freecode/tui-v2',
        options: { relayOrigin: origin, relayKey, account },
      },
    ],
    providers: {
      freecode: {
        settings: { baseURL: `${origin}/v1`, apiKey: relayKey },
        models,
      },
    },
  }
  writeFileSync(file, JSON.stringify(json, null, 2))
  return file
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export async function waitFor(fn, { timeoutMs = 3000, intervalMs = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`timed out waiting for ${label}`)
}

export const silentLogger = { info() {}, warn() {}, error() {} }

/** 发一条 Anthropic Messages 请求到 shim。 */
export function callMessages(shim, body, { token = shim.token(), headers = {} } = {}) {
  return fetch(`${shim.baseUrl()}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': token,
      'anthropic-version': '2023-06-01',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

export const okMessage = (model = 'free', text = 'OK') => ({
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model,
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 1 },
})
