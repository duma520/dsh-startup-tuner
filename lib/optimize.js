/**
 * 启动优化：关闭内置 session-search-sqlite 的「启动期后台全量预热」。
 *
 * 为什么有效（2026-12-29 对 DSH 0.4.0-rc.1 真实启动 CPU profile 验证）：
 * - warmup=true 时，插件 apply 后 5s 的 timer 一旦得到事件循环机会，就会开始
 *   persistence.list() → 逐个会话 readFirstZstdLine()（8KB 分块 + Buffer.concat 整段重拷）
 *   以及 SQLite 索引事务。历史会话多、单文件大时，这两段在主线程上连续阻塞数十秒。
 * - warmup=false 不会让搜索失效：首次真正搜索时由 ready() 按需建立索引；
 *   只是不再在每次启动时抢主线程做后台全量预热。
 *
 * 本模块只做一件事：幂等地把当前 profile 的 cordis.patch.yml 写成
 * `session-search-sqlite.config.warmup: false`，写前备份、写时原子替换。
 * 不改 app.asar 安装产物，DSH 升级后补丁仍在用户 profile 中。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SEARCH_SQLITE_ID = 'session-search-sqlite'
export const SEARCH_SQLITE_NAME = '@deepseek-ai/dsh-session-search-sqlite'

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findTopLevelBlock(lines, id) {
  const startRe = new RegExp(`^-\\s+id:\\s*['"]?${escapeRegExp(id)}['"]?\\s*(?:#.*)?$`)
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i])) { start = i; break }
  }
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^-\s/.test(lines[i])) { end = i; break }
  }
  return { start, end }
}

/**
 * 纯函数：在不解析整份 YAML（保留注释与其它条目原样）的前提下，
 * 把 session-search-sqlite 置为 warmup: false。
 * @returns {{action:'already'|'appended'|'updated', text:string}}
 * @throws {Error} 已有同名条目但结构无法安全修改时抛出，由调用方记录为 skipped。
 */
export function ensureWarmupDisabled(text) {
  const source = String(text ?? '')
  const lines = source.split(/\r?\n/)
  const block = findTopLevelBlock(lines, SEARCH_SQLITE_ID)
  if (!block) {
    const sep = source.length > 0 && !source.endsWith('\n') ? '\n' : ''
    const appended =
      `${source}${sep}\n` +
      '# startup-tuner：关闭启动期后台全量预热（首次搜索时按需建索引；如需恢复，把 warmup 改回 true）\n' +
      `- id: ${SEARCH_SQLITE_ID}\n` +
      `  name: "${SEARCH_SQLITE_NAME}"\n` +
      '  config:\n' +
      '    warmup: false\n'
    return { action: 'appended', text: appended }
  }
  for (let i = block.start + 1; i < block.end; i++) {
    const m = /^(\s+warmup:\s*)(true|false)(\s*(?:#.*)?)$/.exec(lines[i])
    if (!m) continue
    if (m[2] === 'false') return { action: 'already', text: source }
    lines[i] = `${m[1]}false${m[3]}`
    return { action: 'updated', text: lines.join('\n') }
  }
  for (let i = block.start + 1; i < block.end; i++) {
    const m = /^(\s+)config:\s*$/.exec(lines[i])
    if (!m) continue
    lines.splice(i + 1, 0, `${m[1]}  warmup: false`)
    return { action: 'updated', text: lines.join('\n') }
  }
  throw new Error(`已有 ${SEARCH_SQLITE_ID} 补丁条目但找不到可安全插入 warmup 的 config 映射，已保持原样`)
}

/** 当前进程真正使用的 profile 目录（宿主会注入 DSH_PROFILE_DIR）。 */
export function resolveProfileDir({ home = os.homedir(), profileDir = '', env = process.env } = {}) {
  if (profileDir) return path.resolve(profileDir)
  if (env.DSH_PROFILE_DIR) return path.resolve(env.DSH_PROFILE_DIR)
  const name = env.DSH_PROFILE || 'desktop'
  return path.join(home, '.dsh', 'profiles', name)
}

function stampLocal(ms) {
  const d = new Date(ms)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch {
    fs.writeFileSync(file, text, 'utf8')
    try { fs.unlinkSync(tmp) } catch { /* 临时文件清理失败可忽略 */ }
  }
}

/**
 * 对当前 profile 应用启动优化（幂等）。
 * @returns {{status:'applied'|'already-applied'|'disabled'|'error', file?:string, backup?:string|null, action?:string, detail:string}}
 */
export function applySearchWarmupOptimization({ home = os.homedir(), dataDir, profileDir = '', env = process.env, now = Date.now() } = {}) {
  const dir = resolveProfileDir({ home, profileDir, env })
  const file = path.join(dir, 'cordis.patch.yml')
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    return { status: 'error', file, backup: null, detail: `读取 profile 补丁失败：${String(e?.message || e).slice(0, 200)}` }
  }
  let result
  try {
    result = ensureWarmupDisabled(text)
  } catch (e) {
    return { status: 'error', file, backup: null, detail: String(e?.message || e).slice(0, 300) }
  }
  if (result.action === 'already') {
    return { status: 'already-applied', file, backup: null, action: 'already', detail: 'warmup: false 已存在，无需修改' }
  }
  const backupDir = path.join(dataDir || path.join(home, '.dsh', 'startup-tuner'), 'backups')
  let backup
  try {
    fs.mkdirSync(backupDir, { recursive: true })
    backup = path.join(backupDir, `cordis.patch.yml.${stampLocal(now)}.bak`)
    fs.copyFileSync(file, backup)
    writeAtomic(file, result.text)
  } catch (e) {
    return { status: 'error', file, backup: backup || null, detail: `写入优化补丁失败：${String(e?.message || e).slice(0, 200)}` }
  }
  return { status: 'applied', file, backup, action: result.action, detail: '已关闭 session-search-sqlite 启动期后台预热，下次冷启动生效' }
}
