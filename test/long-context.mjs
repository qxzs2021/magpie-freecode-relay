// 真机验证：通过正在运行的 Magpie 网关发一条超过 200k token 的长上下文请求，看上游是否吃得下、能不能答出开头的暗号。
// 用法：node test/long-context.mjs [填充重复次数，默认 30000]   （每次重复约 20 个汉字）
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const cfgDir = join(homedir(), '.config', 'magpie')
const gw = JSON.parse(readFileSync(join(cfgDir, 'gateway.json'), 'utf8'))
const keys = JSON.parse(readFileSync(join(cfgDir, 'caller-keys.json'), 'utf8'))
const secret = keys[0]?.secret
if (!secret) {
  console.error('caller-keys.json 里没有可用的 key')
  process.exit(2)
}

const repeats = Number(process.argv[2] || 30000)
const filler = '这是一段用于测试长上下文窗口的填充文本。'.repeat(repeats)
const prompt = `暗号是：蓝鲸七号。请记住这个暗号。\n\n${filler}\n\n问题：开头提到的暗号是什么？只回复那四个字，不要解释。`
console.log(`filler repeats=${repeats}  prompt chars=${prompt.length}  bytes=${Buffer.byteLength(prompt, 'utf8')}`)

const t0 = Date.now()
const res = await fetch(`http://${gw.addr}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
  body: JSON.stringify({ model: 'freecode/free', stream: false, max_tokens: 64, messages: [{ role: 'user', content: prompt }] }),
})
const text = await res.text()
let json = null
try { json = JSON.parse(text) } catch {}
const out = json?.choices?.[0]?.message?.content ?? ''
console.log(`${res.status}  ${Date.now() - t0}ms  usage=${JSON.stringify(json?.usage ?? null)}  text=${JSON.stringify(String(out).slice(0, 80))}`)
if (res.status !== 200) console.log('  body:', text.slice(0, 600))
process.exit(res.status === 200 && String(out).includes('蓝鲸七号') ? 0 : 1)
