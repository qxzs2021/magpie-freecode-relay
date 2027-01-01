/**
 * FreeCode 本地 relay 连接信息发现与模型目录。
 *
 * FreeCode 桌面端启动时会开启一个 127.0.0.1 本地 relay（每次启动端口与 relayKey 都随机变），
 * 并把当前生效的地址和密钥写进：
 *   ~/.freecode/native/desktop/config/opencode/opencode.json
 *     plugins[0].options.relayOrigin / relayKey
 *     providers.freecode.settings.baseURL / apiKey
 *     providers.freecode.models
 *
 * 每次请求前通过 mtime 检查这份小 JSON（约 3KB），所以 FreeCode 重启换了端口/密钥也能自动跟上。
 * 安全约束：只向回环地址（127.0.0.1 / localhost / [::1]）转发 relayKey。
 */

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, statSync, readFileSync } from 'node:fs'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** FreeCode 内置的全部已知模型（包含账号当前目录里没有、但客户端代码里有的型号）。 */
export const KNOWN_MODELS = [
  { id: 'free', name: 'DeepSeek 4.1 Flash 12-14', note: 'FreeCode 默认模型' },
  {
    id: 'muse-ember',
    name: 'Muse Ember 1.1',
    note: '需会话头；区域受限时上游会自动降级到 DeepSeek 4.1 Flash',
  },
  {
    id: 'gemini-neon',
    name: 'Gemini Helium',
    note: 'FreeCode 桌面端当前内置模型',
  },
  {
    id: 'gpt-astra',
    name: 'GPT-6.3 Astra',
    note: 'FreeCode 桌面端内置型号，是否可用取决于 FreeCode 账号权限',
  },
  {
    id: 'ergo',
    name: 'Ergo',
    note: 'FreeCode 桌面端内置型号，需激活 Premium Week（409）才能使用',
  },]

const KNOWN_BY_ID = new Map(KNOWN_MODELS.map((m) => [m.id, m]))

/** 模型 id 合法规则（FreeCode runtime 中 model id 的校验规则）。 */
export function isValidModelId(id) {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(id)
}

/** 默认的 FreeCode opencode 配置路径（或目录）。 */
export function defaultOpencodeConfigPath() {
  return join(homedir(), '.freecode', 'native', 'desktop', 'config', 'opencode', 'opencode.json')
}

/** 解析配置参数为具体 opencode.json 文件路径。 */
export function resolveOpencodeConfigPath(input) {
  const fromInput = typeof input === 'string' ? input.trim() : ''
  const candidate = fromInput || (typeof process.env.FREECODE_OPENCODE_CONFIG === 'string' ? process.env.FREECODE_OPENCODE_CONFIG.trim() : '')
  if (candidate) {
    return candidate.toLowerCase().endsWith('.json') ? resolve(candidate) : join(resolve(candidate), 'opencode.json')
  }
  return defaultOpencodeConfigPath()
}

/** 判断 baseURL 是否指向本机回环（防止 relayKey 被发往非本机地址）。 */
export function isLoopbackHttpUrl(value) {
  try {
    const u = new URL(value)
    if (u.protocol !== 'http:') return false
    const h = u.hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1'
  } catch {
    return false
  }
}

function stripV1Suffix(baseUrl) {
  const s = String(baseUrl || '').replace(/\/+$/, '')
  return s.endsWith('/v1') ? s.slice(0, -3) : s
}

/** 把 opencode.json 里的一个模型条目规范化。 */
function normalizeModelEntry(id, entry, inAccountCatalog) {
  const known = KNOWN_BY_ID.get(id)
  const caps = entry && typeof entry === 'object' && entry.capabilities ? entry.capabilities : undefined
  const limits = entry && typeof entry === 'object' && entry.limit ? entry.limit : undefined
  const rawInput = Array.isArray(caps?.input) ? caps.input.filter((x) => x === 'text' || x === 'image') : ['text', 'image']
  const contextWindow = Number(limits?.context) > 0 ? Number(limits.context) : 200000
  const maxTokens = Number(limits?.output) > 0 ? Number(limits.output) : 32768
  const name =
    (entry && typeof entry === 'object' && typeof entry.name === 'string' && entry.name) ||
    (entry && typeof entry === 'object' && typeof entry.label === 'string' && entry.label) ||
    known?.name ||
    id
  return {
    id,
    name,
    contextWindow,
    maxTokens,
    input: rawInput.length > 0 ? rawInput : ['text'],
    inAccountCatalog: inAccountCatalog !== false,
    note: known?.note ?? '',
  }
}

/**
 * 解析 opencode.json 文本为内部结构。
 * @param {string} text
 */
export function parseOpencodeJson(text) {
  const json = JSON.parse(text)
  if (!json || typeof json !== 'object') throw new Error('opencode.json 不是 JSON 对象')
  const plugins = Array.isArray(json.plugins) ? json.plugins : []
  const fcPlugin =
    plugins.find((p) => p && typeof p === 'object' && String(p.package || '').includes('@freecode')) ||
    plugins[0] ||
    {}
  const opts = fcPlugin.options && typeof fcPlugin.options === 'object' ? fcPlugin.options : {}
  const settings = json.providers?.freecode?.settings || {}

  const rawBase = typeof settings.baseURL === 'string' ? settings.baseURL : ''
  const originFromOpts = typeof opts.relayOrigin === 'string' ? opts.relayOrigin.replace(/\/+$/, '') : ''
  const baseURL = rawBase || (originFromOpts ? `${originFromOpts}/v1` : '')
  const relayOrigin = originFromOpts || stripV1Suffix(baseURL)
  const relayKey = String(settings.apiKey || opts.relayKey || '')

  const account =
    opts.account && typeof opts.account === 'object'
      ? {
          name: typeof opts.account.name === 'string' ? opts.account.name : '',
          email: typeof opts.account.email === 'string' ? opts.account.email : '',
        }
      : null

  const rawModels = json.providers?.freecode?.models && typeof json.providers.freecode.models === 'object'
    ? json.providers.freecode.models
    : {}

  const models = []
  for (const [id, entry] of Object.entries(rawModels)) {
    if (isValidModelId(id)) models.push(normalizeModelEntry(id, entry, true))
  }

  if (!baseURL || !relayKey) {
    return {
      ok: false,
      error: 'opencode.json 中缺少 providers.freecode 的 baseURL 或 apiKey（请确认 FreeCode 已启动并登录）',
      baseURL,
      relayOrigin,
      relayKey: '',
      account,
      models,
      rawModels,
    }
  }

  if (!isLoopbackHttpUrl(baseURL)) {
    return {
      ok: false,
      error: `relay baseURL 不是本机回环地址，已拒绝转发密钥：${baseURL}`,
      baseURL,
      relayOrigin,
      relayKey: '',
      account,
      models,
      rawModels,
    }
  }

  return {
    ok: true,
    baseURL: baseURL.replace(/\/+$/, ''),
    relayOrigin: relayOrigin || stripV1Suffix(baseURL),
    relayKey,
    account,
    models,
    rawModels,
  }
}

/**
 * 创建带缓存的 relay 配置读取器。
 * 缓存策略：文件 mtimeMs/size 变化或距上次读取超过 ttlMs 才重读；读取失败时回退到最近一次成功结果。
 */
export function createRelayConfigReader({ getConfigPath, ttlMs = 1500 } = {}) {
  let cached = null
  let cachedKey = ''
  let cachedAt = 0

  const read = ({ force = false } = {}) => {
    const filePath = resolveOpencodeConfigPath(getConfigPath ? getConfigPath() : '')
    let st = null
    try {
      st = statSync(filePath)
    } catch {
      if (cached && cached.ok) return { ...cached, stale: true, configPath: filePath }
      return {
        ok: false,
        error: `找不到 FreeCode 配置文件（请确认 FreeCode 已启动过）：${filePath}`,
        configPath: filePath,
        baseURL: '',
        relayOrigin: '',
        relayKey: '',
        account: null,
        models: [],
      }
    }
    const key = `${st.mtimeMs}:${st.size}`
    if (!force && cached && cachedKey === key && Date.now() - cachedAt < ttlMs && cached.configPath === filePath) {
      return cached
    }
    try {
      const text = readFileSync(filePath, 'utf8')
      const parsed = parseOpencodeJson(text)
      const result = { ...parsed, configPath: filePath, mtimeMs: st.mtimeMs, readAt: Date.now() }
      if (parsed.ok || !cached || cached.configPath !== filePath) {
        cached = result
        cachedKey = key
        cachedAt = Date.now()
      }
      return cached
    } catch (error) {
      if (cached && cached.ok) return { ...cached, stale: true, configPath: filePath }
      return {
        ok: false,
        error: `读取 FreeCode 配置失败：${error instanceof Error ? error.message : String(error)}`,
        configPath: filePath,
        baseURL: '',
        relayOrigin: '',
        relayKey: '',
        account: null,
        models: [],
      }
    }
  }

  return {
    read,
    invalidate() {
      cached = null
      cachedKey = ''
      cachedAt = 0
    },
  }
}

/** 合并账号目录模型与手动添加的 extraModels，附上每个模型的开关状态。 */
export function buildModelCatalog(relayConfig, { extraModels = [], disabledModels = [], modelEnabled = true } = {}) {
  const list = []
  const seen = new Set()
  for (const m of relayConfig?.models || []) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    list.push(m)
  }
  const accountEntries = relayConfig?.rawModels && typeof relayConfig.rawModels === 'object' ? relayConfig.rawModels : {}
  for (const id of extraModels) {
    if (!isValidModelId(id) || seen.has(id)) continue
    seen.add(id)
    const known = KNOWN_BY_ID.get(id)
    list.push(normalizeModelEntry(id, accountEntries[id] || (known ? { name: known.name } : undefined), Boolean(accountEntries[id])))
  }
  const disabled = new Set(disabledModels)
  return list.map((m) => ({ ...m, enabled: !disabled.has(m.id) }))
}

/** 探测本机 relay TCP 端口是否在监听（不消耗模型 token）。 */
export function checkRelayTcp(relayOrigin, timeoutMs = 1500) {
  return new Promise((resolvePromise) => {
    if (!isLoopbackHttpUrl(relayOrigin)) {
      resolvePromise({ alive: false, error: 'invalid relay origin' })
      return
    }
    let u
    try {
      u = new URL(relayOrigin)
    } catch {
      resolvePromise({ alive: false, error: 'invalid relay origin' })
      return
    }
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    const host = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname.replace(/^\[|\]$/g, '')
    const socket = net.createConnection({ host, port })
    let done = false
    const finish = (alive, error) => {
      if (done) return
      done = true
      try {
        socket.destroy()
      } catch {
        /* ignore */
      }
      resolvePromise({ alive, ...(error ? { error } : {}), port })
    }
    const timer = setTimeout(() => finish(false, 'connect timeout'), timeoutMs)
    timer.unref?.()
    socket.once('connect', () => {
      clearTimeout(timer)
      finish(true)
    })
    socket.once('error', (err) => {
      clearTimeout(timer)
      finish(false, err?.code || err?.message || 'connect error')
    })
  })
}

let desktopProcessCache = { at: 0, value: false }

/**
 * 检查 Windows 上 FreeCode 主进程是否已在运行（排除 --type=renderer/gpu 等子进程）。
 * 重要：FreeCode 是单实例应用，已有实例时再 spawn freecode.exe 会触发 second-instance，
 * 把用户已经最小化/收起的窗口弹到前台。所以拉起前必须先查主进程。
 */
export function isFreecodeDesktopRunning({ force = false } = {}) {
  if (process.platform !== 'win32') return Promise.resolve(false)
  if (!force && Date.now() - desktopProcessCache.at < 5000) return Promise.resolve(desktopProcessCache.value)
  const script = [
    '$p = Get-CimInstance Win32_Process -Filter "Name=\'freecode.exe\'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -notmatch \'--type=\' }',
    'if ($p) { Write-Output "1" } else { Write-Output "0" }',
  ].join('; ')
  return new Promise((resolvePromise) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 5000, windowsHide: true },
      (error, stdout) => {
        if (error) {
          // 查询失败时保守返回“在运行”，宁可不拉起也不要误弹用户窗口
          resolvePromise(true)
          return
        }
        const value = String(stdout || '').trim().split(/\s+/).pop() === '1'
        desktopProcessCache = { at: Date.now(), value }
        resolvePromise(value)
      },
    )
  })
}

/** 测试用：清掉主进程检测缓存。 */
export function resetFreecodeProcessCache() {
  desktopProcessCache = { at: 0, value: false }
}

/** FreeCode 可执行文件候选路径。 */
export function findFreecodeExe() {
  const candidates = []
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'freecode', 'freecode.exe'))
  candidates.push(join('C:', 'Users', homedir().split(/[\\/]/).pop() || ''), 'AppData', 'Local', 'Programs', 'freecode', 'freecode.exe')
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p
    } catch {
      /* ignore */
    }
  }
  return candidates[0] || ''
}

/** 稳定哈希（纯 hex，满足 FreeCode conversation id 与 prompt id 两种正则）。 */
export function stableHex(input, length = 32) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, length)
}

/** 临时目录（测试兜底用）。 */
export function tempDirForTests() {
  return tmpdir()
}
