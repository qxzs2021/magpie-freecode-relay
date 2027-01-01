// 读取 FreeCode 桌面端引擎（opencode）已经创建并成功使用过的会话。
// FreeCode 服务端只接受这类会话 ID；插件自行随机生成的会话 ID 会被以 403 拒绝。
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const VALID_SESSION_ID = /^ses_freecode_chat_[a-f0-9]{32}$/

export function freecodeSessionDbPath() {
  if (process.env.FREECODE_SESSION_DB) return process.env.FREECODE_SESSION_DB
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  return join(home, '.freecode', 'native', 'data', 'opencode', 'opencode.db')
}

async function openReadOnly(file) {
  // Magpie 插件运行在 Bun 上，优先使用内置 bun:sqlite；Node 单测/命令行回退到 node:sqlite。
  try {
    const { Database } = await import('bun:sqlite')
    return new Database(file, { readonly: true })
  } catch {
    try {
      const { DatabaseSync } = await import('node:sqlite')
      return new DatabaseSync(file, { readOnly: true })
    } catch {
      return null
    }
  }
}

/**
 * 返回当前账号下、已经实际跑过一轮的官方原生会话，按最久未使用排序。
 * 只读数据库，不修改官方会话内容；分配时优先用最旧的空闲会话，避免碰用户正在聊的会话。
 */
export async function readFreecodeNativeSessions(file = freecodeSessionDbPath()) {
  if (!existsSync(file)) return []
  let db = null
  try {
    db = await openReadOnly(file)
    if (!db) return []
    const rows = db
      .prepare(
        `select id, time_created, time_updated, time_busy, time_idle, tokens_input
           from session_v2
          where id like 'ses_freecode_chat_%'
            and parent_id is null
            and coalesce(tokens_input, 0) > 0
          order by time_updated asc`,
      )
      .all()
    return rows
      .filter((r) => VALID_SESSION_ID.test(String(r.id || '')))
      .filter((r) => r.time_busy == null || r.time_idle == null || Number(r.time_idle) >= Number(r.time_busy))
      .map((r) => ({
        sessionId: String(r.id),
        createdAt: String(r.time_created ?? Date.now()),
      }))
  } catch {
    return []
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }
}
