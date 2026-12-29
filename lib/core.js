/**
 * startup-tuner 的纯函数核心：计时、统计、历史、孤儿进程判定、建议生成。
 * 这里不读写文件、不启动子进程、不依赖 DSH 运行时，便于单元测试。
 */

export const HOT_RELOAD_THRESHOLD_MS = 20 * 60 * 1000
export const PLUGIN_VERSION = '1.1.0'

/** 读取配置值：兼容 volatile 取值器与裸值。 */
export function val(v, fallback) {
  try {
    const raw = v && typeof v.get === 'function' ? v.get() : v
    return raw === undefined || raw === null ? fallback : raw
  } catch {
    return fallback
  }
}

function r1(n) {
  return typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/**
 * 生成一条启动记录。口径：
 * - processToApplyMs：宿主进程创建 → 本插件 apply 进入（真实启动耗时，只在冷启动时有效）
 * - moduleLoadToApplyMs：本插件模块被求值 → apply 进入
 * - applyToFirstCheckMs：apply 进入 → 第一次延后任务真正执行
 * - timerDriftMs：第一次延后任务比计划晚了多少（反映启动期事件循环繁忙程度）
 * - 热重载（运行中途安装/启用/重载）单独标记，不计入启动历史
 */
export function buildBootRecord(input) {
  const {
    now,
    moduleEvalAt = null,
    applyAt,
    firstCheckAt = null,
    processStartMs = null,
    startSource = 'unavailable',
    scheduledDelayMs = 0,
    moduleMtimeMs = null,
    hostPid = null,
    pluginVersion = PLUGIN_VERSION,
  } = input || {}

  const rawProcessToApplyMs =
    Number.isFinite(processStartMs) && Number.isFinite(applyAt) ? applyAt - processStartMs : null
  const reasons = []
  if (rawProcessToApplyMs !== null && rawProcessToApplyMs > HOT_RELOAD_THRESHOLD_MS) {
    reasons.push('apply 时进程已运行超过 20 分钟')
  }
  if (
    Number.isFinite(moduleMtimeMs) &&
    Number.isFinite(processStartMs) &&
    moduleMtimeMs > processStartMs + 2000
  ) {
    reasons.push('插件文件修改时间晚于宿主进程启动时间')
  }
  const hotReload = reasons.length > 0
  const processToApplyMs = hotReload ? null : r1(rawProcessToApplyMs)
  const applyToFirstCheckMs =
    Number.isFinite(applyAt) && Number.isFinite(firstCheckAt) ? firstCheckAt - applyAt : null
  const timerDriftMs =
    applyToFirstCheckMs === null ? null : applyToFirstCheckMs - Math.max(0, Number(scheduledDelayMs) || 0)
  const processToFirstCheckMs =
    timerDriftMs !== null && Number.isFinite(processStartMs) ? firstCheckAt - processStartMs : null

  const bootId = Number.isFinite(processStartMs)
    ? `${processStartMs}-${hostPid ?? 'unknown'}`
    : `unknown-${applyAt ?? 'unknown'}-${hostPid ?? 'unknown'}`

  return {
    bootId,
    hostPid,
    pluginVersion,
    now: iso(now ?? Date.now()),
    processStartAt: iso(processStartMs),
    startSource,
    moduleEvalAt: iso(moduleEvalAt),
    applyAt: iso(applyAt),
    firstCheckAt: iso(firstCheckAt),
    rawProcessToApplyMs: r1(rawProcessToApplyMs),
    processToApplyMs,
    hotReload,
    hotReloadReasons: reasons,
    bootRecord: !hotReload && processToApplyMs !== null,
    moduleLoadToApplyMs:
      Number.isFinite(moduleEvalAt) && Number.isFinite(applyAt) ? r1(applyAt - moduleEvalAt) : null,
    configuredDelayMs: Math.max(0, Number(scheduledDelayMs) || 0),
    applyToFirstCheckMs: r1(applyToFirstCheckMs),
    timerDriftMs: r1(timerDriftMs),
    processToFirstCheckMs: r1(processToFirstCheckMs),
  }
}

/** 只保留启动历史需要的字段。 */
export function toHistoryRecord(boot) {
  return {
    bootId: boot.bootId,
    at: boot.now,
    processStartAt: boot.processStartAt,
    processToApplyMs: boot.processToApplyMs,
    moduleLoadToApplyMs: boot.moduleLoadToApplyMs,
    applyToFirstCheckMs: boot.applyToFirstCheckMs,
    timerDriftMs: boot.timerDriftMs,
    processToFirstCheckMs: boot.processToFirstCheckMs,
    node: process.version,
    pluginVersion: boot.pluginVersion,
  }
}

export function historyDurations(history) {
  return (Array.isArray(history) ? history : [])
    .filter((r) => r && r.hotReload !== true && Number.isFinite(r.processToApplyMs))
    .map((r) => r.processToApplyMs)
}

/** 合并历史：只追加冷启动记录；同一 bootId 不重复；只保留最近 keep 条。 */
export function mergeHistory(existing, record, keep = 30) {
  const limit = Math.max(1, Math.floor(Number(keep) || 30))
  const base = Array.isArray(existing) ? existing.filter(Boolean) : []
  if (
    !record ||
    record.hotReload === true ||
    !Number.isFinite(record.processToApplyMs) ||
    !record.bootId
  ) {
    return base.slice(-limit)
  }
  if (base.some((r) => r.bootId === record.bootId)) return base.slice(-limit)
  return [...base, record].slice(-limit)
}

/** 最近秩百分位统计；样本不足时对应字段为 null。 */
export function computeStats(values) {
  const a = (Array.isArray(values) ? values : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((x, y) => x - y)
  if (a.length === 0) return { count: 0, p50Ms: null, p95Ms: null, minMs: null, maxMs: null }
  const at = (p) => a[Math.min(a.length - 1, Math.max(0, Math.ceil(p * a.length) - 1))]
  return {
    count: a.length,
    p50Ms: r1(at(0.5)),
    p95Ms: r1(at(0.95)),
    minMs: r1(a[0]),
    maxMs: r1(a[a.length - 1]),
  }
}

/**
 * 回退检测：当前耗时同时超过「历史中位数 × 比例阈值」和「基线 + 最小增量」才判疑似回退。
 * 历史样本少于 minSamples 时只给统计，不下结论。
 */
export function detectRegression({ currentMs, previous = [], ratioThreshold = 1.25, minDeltaMs = 5000, minSamples = 3 } = {}) {
  const prev = (Array.isArray(previous) ? previous : []).filter(
    (v) => typeof v === 'number' && Number.isFinite(v),
  )
  const baselineMs = prev.length > 0 ? computeStats(prev).p50Ms : null
  const samples = prev.length
  if (typeof currentMs !== 'number' || !Number.isFinite(currentMs)) {
    return { suspect: false, reason: '当前不是冷启动记录，不做回退判断', currentMs: null, baselineMs, samples, ratio: null }
  }
  if (samples < minSamples) {
    return { suspect: false, reason: `历史冷启动样本不足（${samples}/${minSamples}）`, currentMs: r1(currentMs), baselineMs, samples, ratio: null }
  }
  const ratio = baselineMs > 0 ? r1((currentMs / baselineMs) * 100) / 100 : null
  const suspect =
    baselineMs > 0 &&
    currentMs > baselineMs * ratioThreshold &&
    currentMs - baselineMs > minDeltaMs
  return {
    suspect,
    reason: suspect ? '当前耗时同时超过比例阈值与最小增量' : '未超过回退阈值',
    currentMs: r1(currentMs),
    baselineMs,
    samples,
    ratio,
    deltaMs: r1(currentMs - baselineMs),
    ratioThreshold,
    minDeltaMs,
  }
}

/** 是否是指向 DSH profile 依赖目录的 node 服务进程。 */
export function isManagedCommand(cmd) {
  const c = String(cmd || '').replace(/\//g, '\\').toLowerCase()
  if (!c.includes('\\.dsh\\profiles\\')) return false
  if (!c.includes('\\node_modules\\')) return false
  return /\.(?:[cm]?js|ts|tsx|cjs)(?:[\s"']|$)/.test(c) || c.includes('node_modules')
}

function isNodeProcess(p) {
  const name = String(p?.name || '').toLowerCase()
  if (name) return name === 'node.exe' || name === 'node'
  return /(?:^|[\\/"'\s])node(?:\.exe)?(?:["'\s]|$)/i.test(String(p?.cmd || ''))
}

function parentLinkValid(parent, child) {
  if (Number.isFinite(parent.startMs) && Number.isFinite(child.startMs)) {
    return parent.startMs <= child.startMs + 2000
  }
  return true
}

/**
 * 从全量进程快照里判定「上一代 DSH 遗留的孤儿服务」。
 * 必须同时满足：
 *   1. 候选是 node 进程，命令行指向 ~/.dsh/profiles/.../node_modules（DSH profile 内服务）
 *   2. 进程启动时间早于当前宿主进程（至少早 1 秒）——当前这一代自己拉起的子进程天然受保护
 *   3. 沿父链追溯：父进程缺失 / 父进程启动时间晚于子进程（PID 被复用）/ 出现环
 *      即它不是任何仍存活父进程树的正常后代
 */
export function classifyOrphans(processes, { currentPid, hostStartMs, nowMs = Date.now() } = {}) {
  const list = Array.isArray(processes) ? processes : []
  const byPid = new Map()
  for (const p of list) {
    if (p && Number.isFinite(p.pid)) byPid.set(p.pid, p)
  }

  function trace(p) {
    let cur = p
    const seen = new Set()
    for (let depth = 0; depth < 64; depth++) {
      if (seen.has(cur.pid)) return { relation: 'orphan', reason: 'ancestor-cycle' }
      seen.add(cur.pid)
      if (cur.pid === currentPid) return { relation: 'current' }
      const ppid = cur.ppid
      if (!Number.isFinite(ppid) || ppid === 0 || ppid === cur.pid) return { relation: 'other' }
      const parent = byPid.get(ppid)
      if (!parent) {
        return { relation: 'orphan', reason: cur.pid === p.pid ? 'parent-dead' : 'ancestor-dead' }
      }
      if (!parentLinkValid(parent, cur)) {
        return { relation: 'orphan', reason: cur.pid === p.pid ? 'pid-reused' : 'ancestor-pid-reused' }
      }
      if (parent.pid === currentPid) return { relation: 'current' }
      if (parent.pid === 4 || String(parent.name || '').toLowerCase() === 'system') {
        return { relation: 'other' }
      }
      cur = parent
    }
    return { relation: 'other' }
  }

  let managedCandidates = 0
  const orphans = []
  for (const p of list) {
    if (!p || !isNodeProcess(p) || !isManagedCommand(p.cmd)) continue
    managedCandidates++
    if (p.pid === currentPid) continue
    if (!Number.isFinite(p.startMs) || !Number.isFinite(hostStartMs)) continue
    if (p.startMs > hostStartMs - 1000) continue
    const t = trace(p)
    if (t.relation !== 'orphan') continue
    orphans.push({
      pid: p.pid,
      ppid: Number.isFinite(p.ppid) ? p.ppid : null,
      name: p.name || 'node.exe',
      cmd: String(p.cmd || ''),
      startMs: p.startMs,
      startAt: iso(p.startMs),
      ageMs: Math.max(0, nowMs - p.startMs),
      reason: t.reason,
    })
  }
  orphans.sort((a, b) => a.startMs - b.startMs)
  return { scannedProcesses: list.length, managedCandidates, orphans }
}

/** 解析 mcp_connector.json 中已启用的连接，标出疑似 npx 冷启动项。 */
export function analyzeMcpConnections(storageJson) {
  const out = []
  const tbl = storageJson?.tables?.connections
  if (!tbl || typeof tbl !== 'object') return out
  for (const key of Object.keys(tbl)) {
    const r = tbl[key]
    if (!r || typeof r !== 'object' || r.enabled === false) continue
    const cmd = String(r.command || '')
    const args = Array.isArray(r.args) ? r.args.map(String) : []
    const isNpx = /^npx(\.cmd)?$/i.test(cmd)
    const slowStart = isNpx || args.includes('-y') || args.some((a) => a === '-y' || a.startsWith('@'))
    out.push({
      key,
      name: r.name || key,
      transport: String(r.transport || r.type || ''),
      command: cmd,
      slowStart,
    })
  }
  return out
}

/** 把测量结果和巡检结果翻译成可执行的中文建议。 */
export function buildAdvice({ record, regression = null, mcp = [], fatDirs = [], orphanGuard = null, optimization = null } = {}) {
  const advice = []
  if (record?.hotReload) {
    advice.push(
      `本次是热重载（${record.hotReloadReasons?.join('；') || '运行中途加载'}），进程年龄不计入启动历史。`,
    )
  } else if (regression?.suspect && record?.processToApplyMs !== null) {
    advice.push(
      `本次进程→插件 apply 为 ${(record.processToApplyMs / 1000).toFixed(1)}s，` +
        `较历史中位基线 ${(regression.baselineMs / 1000).toFixed(1)}s 高 ` +
        `${Math.round((regression.ratio - 1) * 100)}%（疑似启动回退），请对照 history.jsonl 排查最近新增的插件或 MCP。`,
    )
  }
  if (record?.timerDriftMs !== null && record?.timerDriftMs !== undefined && record.timerDriftMs > 3000) {
    advice.push(
      `插件 apply 后的首个延后任务比计划晚 ${(record.timerDriftMs / 1000).toFixed(1)}s 才执行，说明启动期事件循环或磁盘繁忙程度较高。`,
    )
  }
  const slowMcp = mcp.filter((m) => m.slowStart && (!m.transport || /stdio/i.test(m.transport)))
  if (slowMcp.length > 0) {
    advice.push(
      `有 ${slowMcp.length} 条 MCP 疑似 npx 冷启动（${slowMcp.map((m) => m.name).join('、')}）；` +
        `若确认是 npx 现场解析，建议改为 node 直启已缓存入口，可省去每次启动的解析等待。`,
    )
  }
  for (const d of fatDirs.slice(0, 3)) {
    advice.push(`插件目录 ${d.name} 有 ${d.files} 个文件 / ${d.mb}MB（超过阈值），可考虑把 version/ 或历史归档移出插件目录。`)
  }
  const g = orphanGuard
  if (g) {
    if (g.error) {
      advice.push(`孤儿进程巡检失败（不影响 DSH 启动）：${g.error}`)
    } else if (g.supported === false) {
      advice.push('孤儿进程巡检目前只支持 Windows，本平台已跳过。')
    } else if (Array.isArray(g.orphans) && g.orphans.length > 0) {
      const pids = g.orphans.map((o) => o.pid).join('、')
      if (g.policy === 'reap') {
        const removed = Number.isFinite(g.verifiedRemoved) ? g.verifiedRemoved : 0
        const left = Array.isArray(g.remaining) && g.remaining.length > 0
          ? `，仍有 ${g.remaining.map((o) => o.pid).join('、')} 存活`
          : ''
        const failed = Array.isArray(g.failed) && g.failed.length > 0
          ? `，${g.failed.length} 个回收失败（${g.failed.map((f) => f.pid).join('、')}）`
          : ''
        advice.push(`已尝试回收 ${g.orphans.length} 个上一代 DSH 遗留孤儿进程（PID ${pids}），确认移除 ${removed} 个${left}${failed}。`)
      } else {
        advice.push(
          `发现 ${g.orphans.length} 个上一代 DSH 遗留的孤儿进程（PID ${pids}）。` +
            `当前 orphanPolicy=report，仅报告不回收；确认无误后将 orphanPolicy 改为 reap 即可在每次巡检自动回收。`,
        )
      }
    }
  }
  if (optimization) {
    if (optimization.status === 'applied') {
      advice.push(
        `已自动应用启动优化：关闭 session-search-sqlite 的启动期后台全量预热（warmup=false），` +
          `首次搜索时再按需建立索引。原配置已备份${optimization.backup ? `到 ${optimization.backup}` : ''}，下次冷启动生效。`,
      )
    } else if (optimization.status === 'already-applied') {
      advice.push('启动优化已生效：session-search-sqlite 启动期后台预热已关闭（warmup=false），无需重复修改。')
    } else if (optimization.status === 'disabled') {
      advice.push('自动启动优化已关闭（autoTune=false）；如需关闭启动期搜索预热，可把 profile 补丁的 session-search-sqlite.config.warmup 设为 false。')
    } else {
      advice.push(`自动启动优化未生效：${optimization.detail || '未知原因'}（不影响本插件其它功能）`)
    }
  }
  return advice
}
