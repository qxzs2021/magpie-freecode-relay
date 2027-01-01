// 通过正在运行的 Magpie 网关端到端验证：freecode/free 能否经新插件拿到回答。
// 用法：node test/magpie-gateway.mjs   （需要 magpie 正在运行且已安装本插件）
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
console.log(`gateway: ${gw.addr} (pid ${gw.pid})`)

const ask = async (model, prompt) => {
  const t0 = Date.now()
  const res = await fetch(`http://${gw.addr}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    body: JSON.stringify({ model, stream: false, max_tokens: 64, messages: [{ role: 'user', content: prompt }] }),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  const out = json?.choices?.[0]?.message?.content ?? ''
  console.log(`${res.status}  model=${model}  ${Date.now() - t0}ms  text=${JSON.stringify(String(out).slice(0, 80))}`)
  if (res.status !== 200) console.log('  body:', text.slice(0, 500))
  return res.status === 200 && String(out).length > 0
}

const okFree = await ask('freecode/free', '只回复两个大写字母：OK')

// 8) 统计：找到本插件的 shim（它只监听 127.0.0.1），不需要知道端口，直接说明结论即可
console.log(okFree ? '\nMAGPIE GATEWAY CHECK PASSED' : '\nMAGPIE GATEWAY CHECK FAILED')
process.exit(okFree ? 0 : 1)
