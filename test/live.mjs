// 真实环境冒烟：通过插件钩子拿到 shim 的 baseURL/token，像 @ai-sdk/anthropic 一样调用。
// 用法：node test/live.mjs   （需要 FreeCode 桌面端已启动并登录）
import { FreecodeRelayPlugin } from '../index.mjs'

const input = { magpie: { option: () => undefined }, client: { app: { log: () => {} } } }
const plugin = await FreecodeRelayPlugin(input, {})
const cfg = {}
await plugin.config(cfg)
const provider = cfg.provider.freecode
const creds = await plugin.auth.loader(async () => ({ type: 'oauth', key: 'local' }))
if (!creds?.baseURL) {
  console.error('未登录：loader 没有返回凭据')
  process.exit(2)
}
console.log(`shim: ${creds.baseURL} | provider.npm=${provider.npm} | models=${Object.keys(provider.models).join(', ')}`)

// FreeCode 对同一账号有请求频率限制（429 + "Try again in N seconds"），冒烟脚本按提示等待后重试。
async function call(body) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${creds.baseURL}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': creds.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    })
    if (res.status !== 429 || attempt >= 2) return res
    const text = await res.text()
    const waitSec = Number(/Try again in (\d+) seconds/.exec(text)?.[1] ?? 30) + 2
    console.log(`  (429 限速，等待 ${waitSec}s 后重试…)`)
    await new Promise((r) => setTimeout(r, waitSec * 1000))
  }
}

let failed = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`)
  if (!cond) failed++
}

async function readSse(res) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let raw = ''
  const events = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    raw += decoder.decode(value, { stream: true })
  }
  for (const chunk of raw.split('\n\n')) {
    const line = chunk.split('\n').find((l) => l.startsWith('data: '))
    if (!line) continue
    try {
      events.push(JSON.parse(line.slice(6)))
    } catch {
      /* ignore */
    }
  }
  return { raw, events }
}

// 1) 非流式
{
  const t0 = Date.now()
  const res = await call({ model: 'free', max_tokens: 128, stream: false, messages: [{ role: 'user', content: '只回复两个大写字母：OK' }] })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  const out = json?.content?.filter((b) => b.type === 'text').map((b) => b.text).join('') ?? ''
  check('非流式 free', res.status === 200 && out.length > 0, `status=${res.status} text=${JSON.stringify(out.slice(0, 80))} usage=${JSON.stringify(json?.usage)} ${Date.now() - t0}ms`)
  if (res.status !== 200) console.log('  body:', text.slice(0, 400))
}

// 2) 流式 + 工具调用
let toolUse = null
{
  const t0 = Date.now()
  let firstAt = 0
  const res = await call({
    model: 'free',
    max_tokens: 512,
    stream: true,
    system: [{ type: 'text', text: 'You are a helpful assistant. Use tools when needed.' }],
    tools: [
      {
        name: 'get_weather',
        description: 'Get the current weather for a city',
        input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ],
    tool_choice: { type: 'auto' },
    messages: [{ role: 'user', content: '上海现在天气怎么样？请调用 get_weather 工具查询。' }],
  })
  if (res.status !== 200) {
    console.log('FAIL  流式+工具', 'status=' + res.status, (await res.text()).slice(0, 400))
    failed++
  } else {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let raw = ''
    let text = ''
    let stopReason = ''
    let model = ''
    const types = new Set()
    let done = false
    while (!done) {
      const r = await reader.read()
      if (r.done) break
      if (!firstAt) firstAt = Date.now() - t0
      const chunk = decoder.decode(r.value, { stream: true })
      raw += chunk
      buf += chunk
      const parts = buf.split('\n\n')
      buf = parts.pop() ?? ''
      for (const part of parts) {
        const dataLine = part.split('\n').find((l) => l.startsWith('data: '))
        if (!dataLine) continue
        if (dataLine.slice(6) === '[DONE]') { done = true; continue }
        let ev
        try { ev = JSON.parse(dataLine.slice(6)) } catch { continue }
        types.add(ev.type)
        if (ev.type === 'message_start') model = ev.message?.model ?? ''
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') text += ev.delta.text
        if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') toolUse = { id: ev.content_block.id, name: ev.content_block.name, input: '' }
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'input_json_delta' && toolUse) toolUse.input += ev.delta.partial_json
        if (ev.type === 'message_delta') stopReason = ev.delta?.stop_reason ?? stopReason
      }
    }
    check('流式 SSE 事件', types.has('message_start') && types.has('message_stop'), `types=${[...types].join(',')} model=${model} firstToken=${firstAt}ms total=${Date.now() - t0}ms`)
    check('流式 + 工具调用', Boolean(toolUse) || stopReason === 'tool_use', `text=${JSON.stringify(text.slice(0, 60))} toolUse=${toolUse ? toolUse.name + '(' + toolUse.input + ')' : 'none'} stop=${stopReason}`)
  }
}

// 3) 多轮 tool_result 回传（清洗逻辑的真实考验）
{
  const res = await call({
    model: 'free',
    max_tokens: 256,
    stream: false,
    tools: [{ name: 'get_weather', description: 'Get the current weather for a city', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '上海天气？' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: toolUse?.id || 'toolu_live_1', name: 'get_weather', input: { city: '上海' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse?.id || 'toolu_live_1', content: '{"weather":"晴","temperature":"23°C"}' }, { type: 'text', text: '用一句话告诉我结果。' }] },
    ],
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  const out = json?.content?.filter((b) => b.type === 'text').map((b) => b.text).join('') ?? ''
  check('多轮 tool_result', res.status === 200 && out.length > 0, `status=${res.status} text=${JSON.stringify(out.slice(0, 100))}`)
  if (res.status !== 200) console.log('  body:', text.slice(0, 400))
}

// 4) muse-ember（区域受限时看是否自动回退 free）
{
  const res = await call({ model: 'muse-ember', max_tokens: 128, stream: false, messages: [{ role: 'user', content: '只回复两个大写字母：EM' }] })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  const out = json?.content?.filter((b) => b.type === 'text').map((b) => b.text).join('') ?? ''
  check('muse-ember（可回退）', res.status === 200 && out.length > 0, `status=${res.status} model=${json?.model} text=${JSON.stringify(out.slice(0, 80))}`)
  if (res.status !== 200) console.log('  body:', text.slice(0, 400))
}

// 5) 统计
const shimOrigin = creds.baseURL.replace(/\/v1\/?$/, '')
const stats = await (await fetch(`${shimOrigin}/health`, { headers: { authorization: `Bearer ${creds.apiKey}` } })).json()
console.log('stats:', JSON.stringify(stats))

await FreecodeRelayPlugin.stop()
console.log(failed === 0 ? '\nALL LIVE CHECKS PASSED' : `\n${failed} LIVE CHECK(S) FAILED`)
process.exit(failed === 0 ? 0 : 1)
