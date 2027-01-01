// Free Code 连接状态检测：只读探测 FreeCode 桌面端主进程、本地 relay TCP 端口与 HTTP 响应。
// 绝不触发 FreeCode 启动，也绝不向云端发送推理请求（零 token 消耗）。
import { checkRelayTcp } from './relay-config.mjs'

export const AUTO_CHECK_INTERVAL_MS = 30_000
export const CHECK_CACHE_TTL_MS = 8_000
export const CHECK_HTTP_TIMEOUT_MS = 5_000

export function createConnectionChecker({
  readConfig,
  isDesktopRunning = null,
  tcpProbe = checkRelayTcp,
  fetchImpl = (...args) => fetch(...args),
  cacheTtlMs = CHECK_CACHE_TTL_MS,
} = {}) {
  let cached = null
  let inflight = null

  async function probeOnce(signal) {
    const t0 = Date.now()
    const cfg = readConfig({ force: true })
    let processRunning = null
    if (isDesktopRunning) {
      try {
        processRunning = Boolean(await isDesktopRunning())
      } catch {
        processRunning = null
      }
    }

    if (!cfg?.ok) {
      const detail = cfg?.error || '未找到 FreeCode 本地 relay 配置'
      const zh = `未连接：${detail}（请打开并登录 FreeCode 桌面端）`
      const en = `Disconnected: ${detail} (open and sign in to the FreeCode desktop app)`
      return {
        ok: false,
        state: 'disconnected',
        processRunning,
        configOk: false,
        relayOrigin: cfg?.relayOrigin || null,
        tcpAlive: false,
        httpOk: null,
        httpStatus: null,
        latencyMs: Date.now() - t0,
        message: zh,
        messages: { zh, en },
        error: detail,
        checkedAt: new Date().toISOString(),
      }
    }

    const relayOrigin = String(cfg.relayOrigin || '').replace(/\/+$/, '')
    const hostPort = relayOrigin.replace(/^https?:\/\//, '')

    let tcpAlive = false
    let tcpError = ''
    try {
      const tcp = await tcpProbe(relayOrigin, 3000)
      tcpAlive = Boolean(tcp?.alive)
      tcpError = tcp?.error || ''
    } catch (e) {
      tcpError = e?.message || String(e)
    }

    let httpOk = null
    let httpStatus = null
    if (tcpAlive && cfg.relayKey) {
      const ctrl = new AbortController()
      const onAbort = () => ctrl.abort(signal?.reason)
      const timer = setTimeout(() => ctrl.abort(), CHECK_HTTP_TIMEOUT_MS)
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const res = await fetchImpl(`${relayOrigin}/model-fallback?conversation=connection-check&turn=0`, {
          method: 'GET',
          headers: { authorization: `Bearer ${cfg.relayKey}` },
          signal: ctrl.signal,
        })
        httpStatus = res.status
        // 读空 body 让连接正常释放；/model-fallback 不存在（404）说明是旧版 relay，端口活着即可
        try {
          await res.arrayBuffer()
        } catch {
          /* ignore */
        }
        httpOk = (res.status >= 200 && res.status < 300) || res.status === 404
      } catch {
        httpOk = false
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    }

    const ok = tcpAlive && httpOk !== false
    let zh = ''
    let en = ''
    let error = ''
    if (ok) {
      const viaHttp = httpOk === true
      zh = `已连接：FreeCode relay ${hostPort} 正常（${viaHttp ? 'HTTP 已验证' : 'TCP 可达'}，耗时 ${Date.now() - t0}ms）`
      en = `Connected: FreeCode relay ${hostPort} is healthy (${viaHttp ? 'HTTP verified' : 'TCP reachable'}, ${Date.now() - t0}ms)`
    } else if (!tcpAlive) {
      zh = `未连接：FreeCode relay 端口未响应（${hostPort}${tcpError ? `：${tcpError}` : ''}）`
      en = `Disconnected: FreeCode relay port not responding (${hostPort}${tcpError ? `: ${tcpError}` : ''})`
      error = zh
    } else {
      zh = `未连接：FreeCode relay 鉴权失败或异常（HTTP ${httpStatus}，可能是桌面端重启后密钥已轮换）`
      en = `Disconnected: FreeCode relay rejected the key or failed (HTTP ${httpStatus}, relay key may have rotated)`
      error = zh
    }

    return {
      ok,
      state: ok ? 'connected' : 'disconnected',
      processRunning,
      configOk: true,
      relayOrigin,
      tcpAlive,
      httpOk,
      httpStatus,
      latencyMs: Date.now() - t0,
      message: zh,
      messages: { zh, en },
      error: ok ? '' : error,
      checkedAt: new Date().toISOString(),
    }
  }

  return {
    async check({ force = false, signal } = {}) {
      if (!force && cached && Date.now() - Date.parse(cached.checkedAt || 0) < cacheTtlMs) return cached
      if (inflight) return inflight
      inflight = (async () => {
        try {
          cached = await probeOnce(signal)
          return cached
        } finally {
          inflight = null
        }
      })()
      return inflight
    },
    last() {
      return cached
    },
  }
}
