/**
 * Free Code 反代（magpie-freecode-relay）—— Magpie 的 FreeCode 本机反代插件（参考 dsh-freecode 重写）
 *
 * 工作方式（和 freecode-bridge 走 MCP 让桌面端代发完全不同）：
 *   1. Magpie 里注册 provider "freecode"，协议选 "@ai-sdk/anthropic"（Anthropic Messages）。
 *   2. auth.loader 启动一个只监听 127.0.0.1 的本地 shim（随机端口 + 随机 token），
 *      把 baseURL / apiKey 交给 AI SDK。
 *   3. 每次请求：AI SDK → 本地 shim → 读取 FreeCode 桌面端写入的 opencode.json
 *      （relayOrigin / relayKey，重启自动跟随）→ 清洗请求体、补齐 FreeCode 会话头
 *      → 转发到本机 relay 的 /v1/messages → 流式原样返回。
 *
 * 特性：
 *   - 不发 Origin；补齐 x-freecode-conversation / -created-at / engine-session / account-turn 等头。
 *   - 瞬态 5xx / 网络抖动自动重试；muse-ember 区域受限自动回退 free（可关）。
 *   - 本地并发闸门（默认 1 路串行，主对话优先，标题生成等后台请求可被抢占）。
 *   - 登录 = 检测本机 FreeCode 桌面端在运行且已登录（opencode.json 存在 + relay 端口在监听）。
 *   - 桌面端没开时自动拉起（可在选项里关掉）；模型上下文按 1M 声明（上游 DeepSeek 4.1 Flash 元数据是 1e6，
 *     FreeCode 本地默认写的 200k 只是它自己的保守值）。
 *
 * 注意：Magpie 会把本文件导出的每个函数都当作插件工厂执行，所以这里只导出工厂函数。
 */

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import {
  KNOWN_MODELS,
  buildModelCatalog,
  checkRelayTcp,
  createRelayConfigReader,
  findFreecodeExe,
  isFreecodeDesktopRunning,
} from "./lib/relay-config.mjs"
import { createFreecodeShim } from "./lib/shim.mjs"
import { AUTO_CHECK_INTERVAL_MS, createConnectionChecker } from "./lib/connection-check.mjs"
import { ICON } from "./lib/icon.mjs"

const PROVIDER = "freecode"
const PROVIDER_NAME = "Free Code 反代"
/** magpie 用它决定请求形状：Anthropic Messages（shim 直接说 Anthropic 协议，无需转 OpenAI） */
const NPM = "@ai-sdk/anthropic"

const DEFAULT_CONTEXT = 1_000_000
const DEFAULT_OUTPUT = 32_768
const SIGNIN_TIMEOUT_MS = 180_000
const AUTOSTART_TIMEOUT_MS = 45_000
const RUNNING_PROCESS_WAIT_MS = 10_000
const FALLBACK_MODEL_IDS = ["free", "muse-ember"]
/** 本进程里创建过的 shim（只用于测试清理） */
const shims = new Set()
/** 各实例注册的定时器清理函数（FreecodeRelayPlugin.stop 统一清理） */
const cleanups = new Set()
const CHECK_CARD_ACTION = {
  id: "check-connection",
  label: "检测连接",
  labels: { zh: "检测连接", en: "Check connection" },
}

function modelInfo(m, contextFloor = DEFAULT_CONTEXT) {
  const input = Array.isArray(m?.input) && m.input.length > 0
    ? m.input.filter((x) => x === "text" || x === "image")
    : ["text", "image"]
  const reported = Number(m?.contextWindow) > 0 ? Number(m.contextWindow) : 0
  return {
    name: m?.name || m?.id || "FreeCode",
    limit: {
      // FreeCode 本地目录默认只声明 200k；这里按配置的下限（默认 1M）对外声明，实际能不能吃下由上游决定。
      context: Math.max(reported, contextFloor),
      output: Number(m?.maxTokens) > 0 ? Number(m.maxTokens) : DEFAULT_OUTPUT,
    },
    tool_call: true,
    reasoning: false,
    attachment: true,
    modalities: { input: input.length > 0 ? input : ["text", "image"], output: ["text"] },
  }
}

function modelMap(models, contextFloor = DEFAULT_CONTEXT) {
  const out = {}
  for (const m of models) {
    if (!m?.id) continue
    out[m.id] = modelInfo(m, contextFloor)
  }
  return out
}

/** 未登录 / 拿不到账号目录时的兜底模型（magpie 要求 config.models 不能为空）。 */
function fallbackModels(contextFloor = DEFAULT_CONTEXT) {
  const known = KNOWN_MODELS
    .filter((m) => FALLBACK_MODEL_IDS.includes(m.id))
    .map((m) => ({ id: m.id, name: m.name, contextWindow: contextFloor, maxTokens: DEFAULT_OUTPUT, input: ["text", "image"] }))
  return modelMap(known, contextFloor)
}

/** 账号目录里真实存在的模型（拿不到则返回 null）。 */
function liveModels(cfg, contextFloor = DEFAULT_CONTEXT) {
  if (!cfg?.ok || !Array.isArray(cfg.models) || cfg.models.length === 0) return null
  const map = modelMap(cfg.models, contextFloor)
  return Object.keys(map).length > 0 ? map : null
}

/** 只保留当前 FreeCode 目录/已知型号里的模型（清掉旧 freecode-bridge 留下的 desktop 等别名）。 */
function pickKnownModels(models, catalog) {
  const allowed = new Set((catalog ?? []).map((m) => m.id))
  const out = {}
  for (const [id, info] of Object.entries(models ?? {})) {
    if (allowed.has(id)) out[id] = info
  }
  return out
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    signal?.addEventListener("abort", done, { once: true })
  })
}

export const FreecodeRelayPlugin = async (input = {}, options = {}) => {
  const readOption = (key) => {
    try {
      return input?.magpie?.option?.(PROVIDER, key)
    } catch {
      return undefined
    }
  }

  // 注：magpie 的 option() 只能声明布尔开关（auth.options），数值不走它；数值用工厂 options 或环境变量覆盖。
  const maxConcurrentRaw = Number(options?.maxConcurrency ?? process.env.MAGPIE_FREECODE_MAX_CONCURRENCY ?? 1)
  const maxConcurrent = Number.isFinite(maxConcurrentRaw) && maxConcurrentRaw >= 1 ? Math.floor(maxConcurrentRaw) : 1
  // 这两个开关在 auth.options 里声明，宿主把它画成开关；在使用点实时读取，拨动即生效（不用重载插件）。
  const liveFlag = (key) => readOption(key) !== false && options?.[key] !== false
  const contextRaw = Number(options?.contextWindow ?? process.env.MAGPIE_FREECODE_CONTEXT_WINDOW ?? DEFAULT_CONTEXT)
  const contextWindow = Number.isFinite(contextRaw) && contextRaw > 0 ? Math.floor(contextRaw) : DEFAULT_CONTEXT

  const log = (level, message) => {
    try {
      input?.client?.app?.log?.({ service: PROVIDER, level, message: String(message) })
    } catch {
      /* 没有日志通道就算了 */
    }
  }
  const logger = {
    info: (m) => log("info", m),
    warn: (m) => log("warn", m),
    error: (m) => log("error", m),
  }

  // ===== 自动拉起 FreeCode 桌面端（relay 就跑在它进程里）=====
  let launching = null
  const checkProcessRunning = options.isFreecodeDesktopRunning ?? (() => isFreecodeDesktopRunning())
  async function relayAlive() {
    const r = await probeRelay()
    return r.ok === true
  }
  function ensureFreecode() {
    // 显式关了选项 / 用自定义配置路径（测试、便携场景）时不自动启动
    if (!liveFlag("autoStartFreeCode") || process.env.MAGPIE_FREECODE_AUTOSTART === "0" || (process.env.FREECODE_OPENCODE_CONFIG && !options.spawnProcess)) {
      return Promise.resolve(false)
    }
    if (launching) return launching
    launching = (async () => {
      try {
        if (await relayAlive()) return true
        // FreeCode 是单实例应用：主进程还在时绝不能再次 spawn，否则会触发 second-instance 把窗口弹出来。
        if (await checkProcessRunning()) {
          logger.info("FreeCode 桌面端主进程已在运行，只等待本机 relay 就绪（不重复启动，避免窗口弹出）")
          const deadline = Date.now() + RUNNING_PROCESS_WAIT_MS
          while (Date.now() < deadline) {
            await sleep(500)
            if (await relayAlive()) {
              logger.info("已连上运行中 FreeCode 的本机 relay")
              return true
            }
          }
          logger.warn("FreeCode 桌面端进程在运行，但本机 relay 一直未就绪；本次不拉起窗口，请手动检查 FreeCode 状态")
          return false
        }
        const exe = findFreecodeExe()
        if (!exe || !existsSync(exe)) {
          logger.warn(`找不到 FreeCode 桌面端可执行文件：${exe || "(空路径)"}`)
          return false
        }
        logger.info(`FreeCode 桌面端未运行，自动启动：${exe}`)
        const env = { ...process.env }
        delete env.ELECTRON_RUN_AS_NODE // 否则 Electron 进程会当普通 Node 跑完就退出
        // 交给 explorer.exe 启动：这样 FreeCode 不挂在 Magpie 插件宿主进程树下，
        // 不会被插件宿主重启时的 Job Object / 进程树清理连带杀掉（否则杀一次再拉一次就会反复弹窗）。
        const spawnFn =
          options.spawnProcess ??
          (process.platform === "win32"
            ? (command, _args, opts) => spawn("explorer.exe", [command], { detached: true, stdio: "ignore", windowsHide: true, ...opts })
            : (command, args, opts) => spawn(command, args, opts))
        const child = spawnFn(exe, [], { detached: true, stdio: "ignore", env, windowsHide: false })
        child.on("error", (e) => logger.warn(`自动启动 FreeCode 失败：${e?.message || e}`))
        child.unref()
        const deadline = Date.now() + AUTOSTART_TIMEOUT_MS
        while (Date.now() < deadline) {
          await sleep(700)
          if (await relayAlive()) {
            logger.info("已自动启动 FreeCode 并连上本机 relay")
            return true
          }
        }
        logger.warn("自动启动 FreeCode 超时：没等到本机 relay 就绪")
        return false
      } catch (e) {
        logger.warn(`自动启动 FreeCode 出错：${e?.message || e}`)
        return false
      } finally {
        launching = null
      }
    })()
    return launching
  }

  // 每次请求实时读取 FreeCode 桌面端写的 opencode.json（mtime 变了或超过 ttl 才重读）
  const reader = createRelayConfigReader({ ttlMs: 1000 })
  const getRelayConfig = (opts) => reader.read(opts)
  // shim 用的目录（含全部已知型号，用于 max_tokens 上限与 /models）
  const getCatalog = () => buildModelCatalog(reader.read(), { extraModels: KNOWN_MODELS.map((m) => m.id) })

  // ===== 连接状态检测（纯只读探测，绝不拉起 FreeCode，零 token 消耗）=====
  const checker =
    options.connectionChecker ??
    createConnectionChecker({
      readConfig: (opts) => reader.read(opts),
      isDesktopRunning: () => checkProcessRunning(),
    })
  const autoCheckIntervalMs = Number(
    options.autoCheckIntervalMs ?? process.env.MAGPIE_FREECODE_CHECK_INTERVAL_MS ?? AUTO_CHECK_INTERVAL_MS,
  )
  let lastAutoOk = null
  let autoTimer = null
  async function runAutoCheckTick() {
    // 开关关掉时后台完全不探测；打开时定时只读检查
    if (!liveFlag("autoCheckConnection")) return
    try {
      const s = await checker.check({ force: true })
      if (lastAutoOk !== s.ok) {
        // 首次探测若正常不刷屏；断开后恢复、或首次就断开时写日志
        if (lastAutoOk !== null || !s.ok) {
          if (s.ok) logger.info(`[自动连接检测] ${s.message}`)
          else logger.warn(`[自动连接检测] ${s.message}`)
        }
        lastAutoOk = s.ok
      }
    } catch (e) {
      logger.warn(`[自动连接检测] 检测异常：${e?.message || e}`)
    }
  }
  function startAutoCheck() {
    if (autoTimer || !Number.isFinite(autoCheckIntervalMs) || autoCheckIntervalMs <= 0) return
    autoTimer = setInterval(() => void runAutoCheckTick(), autoCheckIntervalMs)
    autoTimer.unref?.()
    cleanups.add(stopAutoCheck)
  }
  function stopAutoCheck() {
    if (autoTimer) clearInterval(autoTimer)
    autoTimer = null
  }
  const shim = createFreecodeShim({
    getRelayConfig,
    getCatalog,
    getEmberAutoFallback: () => liveFlag("emberAutoFallback"),
    getConnectionStatus: (opts) => checker.check(opts),
    logger,
    maxTransientAttempts: 3,
    maxConcurrent,
    ensureRelay: () => ensureFreecode(),
  })
  shims.add(shim)

  /** 探测本机 FreeCode relay 是否就绪（配置齐全 + 端口在监听）。 */
  async function probeRelay() {
    const cfg = reader.read({ force: true })
    if (!cfg?.ok) return { ok: false, error: cfg?.error || "未找到 FreeCode 本地 relay 配置" }
    // TCP 探测超时放宽到 3 秒并复核一次，避免偶发未连上误判成桌面端没开。
    let lastError = "未连接"
    for (let i = 0; i < 2; i++) {
      const tcp = await checkRelayTcp(cfg.relayOrigin, 3000)
      if (tcp.alive) return { ok: true, config: cfg }
      lastError = tcp.error || "未连接"
      if (i === 0) await sleep(200)
    }
    return { ok: false, error: `FreeCode 本地 relay 未在监听（${cfg.relayOrigin}：${lastError}）` }
  }

  async function waitForRelay(signal) {
    void ensureFreecode()
    const deadline = Date.now() + SIGNIN_TIMEOUT_MS
    let lastError = "等待 FreeCode 桌面端启动…"
    while (Date.now() < deadline) {
      if (signal?.aborted) return { type: "failed", error: "已取消连接" }
      const ready = await probeRelay()
      if (ready.ok) {
        const account = ready.config.account
        logger.info(`已连接本机 FreeCode relay：${ready.config.relayOrigin}`)
        return {
          type: "success",
          key: "local",
          metadata: {
            email: account?.email || "FreeCode Desktop",
            name: account?.name || "",
          },
        }
      }
      lastError = ready.error
      await sleep(1000, signal)
    }
    return { type: "failed", error: `连接超时：${lastError}` }
  }

  return {
    // ① provider 声明：未登录也要有模型列表
    config: async (cfg) => {
      cfg.provider ??= {}
      const base = await shim.start()
      startAutoCheck()
      const models = liveModels(reader.read(), contextWindow) ?? fallbackModels(contextWindow)
      const existing = cfg.provider[PROVIDER]
      if (!existing) {
        cfg.provider[PROVIDER] = {
          name: PROVIDER_NAME,
          npm: NPM,
          api: `${shim.baseUrl()}/v1`,
          models,
        }
      } else {
        if (!existing.name || existing.name === PROVIDER || existing.name === "freecode-bridge") existing.name = PROVIDER_NAME
        // 覆盖旧 freecode-bridge 留下的配置（openai-compatible + 假域名）
        existing.npm = NPM
        existing.api = `${shim.baseUrl()}/v1`
        // 模型目录以本插件为准，丢掉旧插件的别名（desktop / deepseek-4.1-flash / muse-ember-1.1）
        existing.models = models
      }
    },

    // ② 登录 = 连接本机已启动并登录的 FreeCode 桌面端
    auth: {
      provider: PROVIDER,
      icon: ICON,
      single: true, // 本机只有一个 FreeCode 桌面端
      // magpie 的开关契约：{ key, label, description, default }，值只能是布尔；开关切换不会重跑工厂，所以都在使用点实时读。
      options: [
        {
          key: "autoStartFreeCode",
          label: "自动拉起 FreeCode",
          description: "请求时若发现 FreeCode 桌面端完全没运行，自动启动它并等 relay 就绪。若主进程已在运行则只等 relay、绝不重复拉起（避免窗口反复弹出）。",
          labels: { en: "Auto-launch FreeCode", zh: "自动拉起 FreeCode" },
          descriptions: {
            en: "Launch FreeCode automatically only when its desktop process is not running at all, then wait for the local relay. If the main process is already running, never spawn a second instance that brings the window to the front.",
            zh: "请求时若发现 FreeCode 桌面端完全没运行，自动启动它并等 relay 就绪。若主进程已在运行则只等 relay、绝不重复拉起（避免窗口反复弹出）。",
          },
          default: true,
          placement: "top",
        },
        {
          key: "autoCheckConnection",
          label: "自动检测连接",
          description:
            "开启后每 30 秒在后台只读检测一次 FreeCode 连接状态（主进程 + 本地 relay HTTP 探测，不消耗 token、绝不拉起窗口），断开/恢复时写日志。关闭后不跑后台定时检测；手动点「检测连接」按钮或 Magpie 的「检查」按钮随时都能测。",
          labels: { en: "Auto-check connection", zh: "自动检测连接" },
          descriptions: {
            en: "Check FreeCode's local relay every 30s in the background (process + HTTP probe; no tokens used, never launches the app window) and log when it disconnects or recovers. When off, no background timer runs; the 'Check connection' button and Magpie's built-in check still work on demand.",
            zh: "开启后每 30 秒在后台只读检测一次 FreeCode 连接状态（主进程 + 本地 relay HTTP 探测，不消耗 token、绝不拉起窗口），断开/恢复时写日志。关闭后不跑后台定时检测；手动点「检测连接」按钮或 Magpie 的「检查」按钮随时都能测。",
          },
          default: true,
          placement: "top",
        },
        {
          key: "emberAutoFallback",
          label: "muse-ember 受限时回退 free",
          description: "muse-ember 因地区限制被拒（403 model_gateway_region_blocked）时，自动改用 free 重发这次请求。",
          labels: { en: "Fall back from muse-ember to free", zh: "muse-ember 受限时回退 free" },
          descriptions: {
            en: "When muse-ember is refused because of a region block (403 model_gateway_region_blocked), resend the request with free instead.",
            zh: "muse-ember 因地区限制被拒（403 model_gateway_region_blocked）时，自动改用 free 重发这次请求。",
          },
          default: true,
          placement: "top",
        },
      ],
      methods: [
        {
          type: "oauth",
          label: "连接本机 FreeCode",
          labels: { zh: "连接本机 FreeCode", en: "Connect the FreeCode app on this computer" },
          authorize: async () => ({
            url: "",
            method: "auto",
            instructions:
              "正在等待本机 FreeCode 桌面端启动并登录。请打开 FreeCode 并登录（不用填任何东西），检测到它的本地 relay 后会自动完成连接。",
            callback: (_code, options) => waitForRelay(options?.signal),
          }),
        },
      ],

      // ③ 请求接管：把 AI SDK 指向本地 shim
      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth) return {}
        await shim.start()
        return {
          apiKey: shim.token(),
          baseURL: `${shim.baseUrl()}/v1`,
        }
      },

      // ④ 卡片连接状态：Magpie 账号页直接显示「已连接/未连接 + 延迟」和「检测连接」按钮。
      // 注意必须在 usage 内真正发起一次 fetch（checker 会 HTTP 探测本机 relay），
      // Magpie 内置「检查」按钮是靠插件发出的 fetch 成功返回 HTTP 来判定连通的。
      async usage(_getAuth, _providerInfo, usageOpts) {
        const s = await checker.check({ force: usageOpts?.asked === true, signal: usageOpts?.signal })
        if (!s.ok) {
          return {
            plan: "Free Code 反代 · 未连接",
            error: s.message,
            user: "本机 FreeCode",
            actions: [CHECK_CARD_ACTION],
          }
        }
        const hostPort = String(s.relayOrigin || "").replace(/^https?:\/\//, "")
        return {
          plan: "Free Code 反代 · 已连接",
          balance: `${hostPort} · ${s.httpOk ? "HTTP 正常" : "TCP 可达"} · ${s.latencyMs}ms`,
          user: "本机 FreeCode",
          actions: [CHECK_CARD_ACTION],
        }
      },

      // 卡片按钮点击：手动强制检测一次连接状态并回显结果
      async action(_getAuth, _providerInfo, opts) {
        const id = opts?.id
        if (id !== CHECK_CARD_ACTION.id) throw new Error(`未知的卡片操作：${id}`)
        const s = await checker.check({ force: true, signal: opts?.signal })
        if (s.ok) logger.info(`[手动检测连接] ${s.message}`)
        else logger.warn(`[手动检测连接] ${s.message}`)
        return {
          message: String(s.message).slice(0, 300),
          messages: {
            zh: String(s.messages?.zh || s.message).slice(0, 300),
            en: String(s.messages?.en || s.message).slice(0, 300),
          },
        }
      },
    },

    // ⑤ 账号真实的模型目录
    provider: {
      id: PROVIDER,
      async models(provider) {
        startAutoCheck()
        const cfg = reader.read({ force: true })
        const live = liveModels(cfg, contextWindow)
        const catalog = getCatalog()
        return { ...pickKnownModels(provider?.models, catalog), ...(live ?? fallbackModels(contextWindow)) }
      },
    },
  }
}

// 测试用：只挂在工厂函数上（不能再 export 函数，否则会被 magpie 当插件执行）
FreecodeRelayPlugin.stop = async () => {
  for (const disposer of [...cleanups]) {
    try {
      disposer()
    } catch {
      /* ignore */
    }
  }
  cleanups.clear()
  for (const s of [...shims]) {
    try {
      await s.close()
    } catch {
      /* ignore */
    }
  }
  shims.clear()
}

export default FreecodeRelayPlugin
