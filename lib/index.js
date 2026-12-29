/**
 * DSH 启动加速管家（@duma520/dsh-startup-tuner）
 *
 * 持续解决 DSH 启动慢：
 *   1. 在每个 DSH 进程里实测「进程创建 → 插件 apply」并落盘 history.jsonl，持续积累 P50/P95 与回归判断；
 *   2. 每次冷启动后和运行期间每 orphanIntervalMin 分钟巡检，回收上一代 DSH 遗留的孤儿 node 服务
 *      （默认只报告不回收；orphanPolicy=reap 才真正回收，且只回收已证明父进程死亡的旧进程）；
 *   3. 把 MCP 冷启动嫌疑、胖插件目录等可优化点写成中文建议。
 * 所有耗时动作都在 apply 返回之后异步执行；任何异常都不会影响 DSH 启动。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import {
  PLUGIN_VERSION,
  val,
  buildBootRecord,
  toHistoryRecord,
  historyDurations,
  mergeHistory,
  computeStats,
  detectRegression,
  buildAdvice,
} from './core.js'
import { runOrphanGuard } from './winproc.js'
import { readMcpConnections, scanFatPluginDirs } from './scan.js'
import { renderReportMarkdown } from './report.js'
import { applySearchWarmupOptimization } from './optimize.js'

export const name = 'startup-tuner'

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile().description('是否启用启动加速管家'),
  delayMs: Schema.number().default(5000).volatile().description('启动后延迟多久开始首检（毫秒），避免和启动工作抢资源'),
  keepHistory: Schema.number().default(30).volatile().description('history.jsonl 保留最近多少条冷启动记录'),
  keepReports: Schema.number().default(10).volatile().description('保留最近多少份 Markdown 报告'),
  orphanPolicy: Schema.string().default('report').volatile().description('孤儿进程策略：report=只报告，reap=自动回收上一代遗留的 DSH 孤儿 node 服务'),
  orphanIntervalMin: Schema.number().default(30).volatile().description('运行期间孤儿巡检间隔（分钟），0 表示只做启动后一次'),
  fatDirMB: Schema.number().default(200).volatile().description('插件目录超过多少 MB 时提示'),
  autoTune: Schema.boolean().default(true).volatile().description('自动应用已验证的启动优化：关闭 session-search-sqlite 启动期后台全量预热（warmup=false，首次搜索按需建索引）'),
  profileDir: Schema.string().default('').volatile().description('要优化的 DSH profile 目录；留空则用当前进程注入的 DSH_PROFILE_DIR'),
})

const MODULE_EVAL_AT = Date.now()
const MODULE_FILE = fileURLToPath(import.meta.url)

function hostStart(processRef, nowMs) {
  try {
    if (typeof processRef?.getCreationTime === 'function') {
      const t = processRef.getCreationTime()
      if (Number.isFinite(t)) return { ms: t, source: 'process.getCreationTime' }
    }
  } catch {
    // 继续尝试 uptime 兜底
  }
  try {
    if (typeof processRef?.uptime === 'function') {
      const seconds = processRef.uptime()
      if (Number.isFinite(seconds) && seconds >= 0) {
        return { ms: Math.round(nowMs - seconds * 1000), source: 'process.uptime' }
      }
    }
  } catch {
    // 平台不支持时返回不可用，不猜测
  }
  return { ms: null, source: 'unavailable' }
}

function stampLocal(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text)
  try {
    fs.renameSync(tmp, file)
  } catch {
    fs.writeFileSync(file, text)
    try { fs.unlinkSync(tmp) } catch { /* 清理临时文件失败可忽略 */ }
  }
}

function readHistory(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try {
      const r = JSON.parse(s)
      if (r && typeof r === 'object') out.push(r)
    } catch {
      // 坏行跳过，不让一条脏数据卡住整个历史
    }
  }
  return out
}

function pruneReports(dir, keep) {
  let names
  try {
    names = fs.readdirSync(dir).filter((n) => /^report-\d{8}-\d{6}\.md$/.test(n)).sort()
  } catch {
    return
  }
  const limit = Math.max(1, Math.floor(keep))
  while (names.length > limit) {
    const n = names.shift()
    try { fs.unlinkSync(path.join(dir, n)) } catch { /* 清理旧报告失败可忽略 */ }
  }
}

/**
 * 启动运行时。同步返回 { dispose }，繁重工作全部在定时器之后进行。
 * 可注入 deps 便于单测（不影响生产默认路径）。
 */
export function startTuner({ ctx = null, config = {}, home = os.homedir(), processRef = process, deps = {} } = {}) {
  const applyAt = deps.applyAt ?? Date.now()
  const moduleEvalAt = deps.moduleEvalAt ?? MODULE_EVAL_AT
  const dataDir = deps.dataDir ?? path.join(home, '.dsh', 'startup-tuner')
  const pluginRoot = path.resolve(path.dirname(MODULE_FILE), '..')
  const delayMs = Math.max(0, Number(val(config.delayMs, 5000)) || 0)
  const scheduledAt = applyAt
  const host = deps.hostStartMs !== undefined
    ? { ms: deps.hostStartMs, source: deps.startSource || 'injected' }
    : hostStart(processRef, applyAt)
  let disposed = false
  const timers = new Set()
  let bootDone = false
  let patrolBusy = false
  let bootTimer = null
  let patrolTimer = null
  let intervalHandle = null
  const state = { lastBoot: null, lastGuard: null }

  const isEnabled = () => val(config.enabled, true) !== false
  const unref = (h) => { try { h.unref?.() } catch { /* ignore */ } }

  function ensureDir() {
    fs.mkdirSync(dataDir, { recursive: true })
  }

  function persistState() {
    try {
      ensureDir()
      writeAtomic(path.join(dataDir, 'state.json'), JSON.stringify({ updatedAt: new Date().toISOString(), ...state }, null, 2))
    } catch { /* 状态写入失败不影响运行 */ }
  }

  async function patrol(trigger) {
    if (disposed || !isEnabled() || patrolBusy) return null
    patrolBusy = true
    const policy = String(val(config.orphanPolicy, 'report')).toLowerCase() === 'reap' ? 'reap' : 'report'
    const hs = host.ms
    let result
    try {
      const guard = deps.runOrphanGuardImpl || runOrphanGuard
      result = await guard({
        policy,
        currentPid: processRef.pid,
        hostStartMs: hs,
        nowMs: Date.now(),
        deps: deps.listProcessesImpl ? { listProcessesImpl: deps.listProcessesImpl } : undefined,
      })
    } catch (e) {
      result = { policy, supported: true, action: 'error', error: String(e?.message || e).slice(0, 300), orphans: [], killed: [], failed: [], remaining: [] }
    }
    if (disposed) { patrolBusy = false; return null }
    result.trigger = trigger
    result.checkedAtLocal = new Date().toISOString()
    state.lastGuard = result
    try {
      ensureDir()
      writeAtomic(path.join(dataDir, 'guard-latest.json'), JSON.stringify(result, null, 2))
    } catch { /* 巡检结果落盘失败不重试，下个周期再写 */ }
    persistState()
    patrolBusy = false
    return result
  }

  async function runBoot(firstCheckAt) {
    if (disposed || !isEnabled()) return
    let moduleMtimeMs = deps.moduleMtimeMs
    if (moduleMtimeMs === undefined) {
      try { moduleMtimeMs = fs.statSync(MODULE_FILE).mtimeMs } catch { moduleMtimeMs = null }
    }
    const record = buildBootRecord({
      now: firstCheckAt,
      // 热重载复用模块缓存，旧求值时间不代表本次加载；超过 60s 视为缓存复用
      moduleEvalAt: Number.isFinite(moduleEvalAt) && applyAt - moduleEvalAt >= 0 && applyAt - moduleEvalAt <= 60000
        ? moduleEvalAt
        : null,
      applyAt,
      firstCheckAt,
      processStartMs: host.ms,
      startSource: host.source,
      scheduledDelayMs: delayMs,
      moduleMtimeMs,
      hostPid: processRef.pid,
      pluginVersion: PLUGIN_VERSION,
    })

    let mcp = []
    let fatDirs = []
    try { mcp = await (deps.readMcpConnectionsImpl || readMcpConnections)(home) } catch { mcp = [] }
    try {
      fatDirs = await (deps.scanFatPluginDirsImpl || scanFatPluginDirs)(path.join(home, '.dsh', 'plugins'), {
        thresholdMB: Math.max(1, Number(val(config.fatDirMB, 200)) || 200),
        maxResults: 3,
      })
    } catch { fatDirs = [] }
    let guard = null
    try { guard = await patrol('boot') } catch { guard = null }
    if (disposed) {
      // 插件在首检完成前被卸载/热重载：不写半成品；留一条可解释的痕迹供排查
      try {
        ensureDir()
        writeAtomic(path.join(dataDir, 'last-abort.json'), JSON.stringify({
          at: new Date().toISOString(),
          reason: 'runBoot interrupted: plugin disposed before first check finished',
          bootId: record.bootId,
        }, null, 2))
      } catch { /* ignore */ }
      return
    }

    // 自动落地已验证的启动优化（幂等；写前备份）；下次冷启动生效，本进程不重启。
    let optimization
    if (val(config.autoTune, true) === false) {
      optimization = { status: 'disabled', detail: 'autoTune=false，未自动修改 profile 补丁' }
    } else {
      try {
        const optimize = deps.applySearchWarmupOptimizationImpl || applySearchWarmupOptimization
        optimization = optimize({
          home,
          dataDir,
          now: Date.now(),
          profileDir: String(val(config.profileDir, '') || (deps.profileDir || '')),
          env: deps.env || process.env,
        })
      } catch (e) {
        optimization = { status: 'error', detail: String(e?.message || e).slice(0, 300) }
      }
    }

    ensureDir()
    const historyFile = path.join(dataDir, 'history.jsonl')
    const existing = readHistory(historyFile)
    const previous = historyDurations(existing)
    const regression = detectRegression({
      currentMs: record.hotReload ? null : record.processToApplyMs,
      previous,
      ratioThreshold: 1.25,
      minDeltaMs: 5000,
      minSamples: 3,
    })
    const keepHistory = Math.max(1, Math.floor(Number(val(config.keepHistory, 30)) || 30))
    const merged = mergeHistory(existing, record.hotReload ? null : toHistoryRecord(record), keepHistory)
    writeAtomic(historyFile, merged.map((r) => JSON.stringify(r)).join('\n') + (merged.length ? '\n' : ''))
    const stats = computeStats(historyDurations(merged))

    const advice = buildAdvice({ record, regression, mcp, fatDirs, orphanGuard: guard, optimization })
    const report = {
      schema: 1,
      plugin: name,
      pluginVersion: PLUGIN_VERSION,
      generatedAt: new Date(Date.now()).toISOString(),
      record,
      regression,
      stats,
      mcp,
      fatDirs,
      orphanGuard: guard,
      optimization,
      advice,
    }
    state.lastBoot = report
    writeAtomic(path.join(dataDir, 'latest.json'), JSON.stringify(report, null, 2))
    writeAtomic(path.join(dataDir, 'report-latest.md'), renderReportMarkdown(report))
    const stamp = stampLocal(firstCheckAt)
    writeAtomic(path.join(dataDir, `report-${stamp}.md`), renderReportMarkdown(report))
    pruneReports(dataDir, Math.max(1, Math.floor(Number(val(config.keepReports, 10)) || 10)))
    persistState()
    bootDone = true
    try { ctx?.emit?.('startup-tuner/report', report) } catch { /* 事件没有监听者时忽略 */ }
  }

  function scheduleBoot() {
    bootTimer = setTimeout(() => {
      timers.delete(bootTimer)
      if (disposed) return
      runBoot(Date.now()).catch((e) => {
        // 首检失败不影响 DSH，但留下原因供排查
        try {
          ensureDir()
          writeAtomic(path.join(dataDir, 'last-error.json'), JSON.stringify({
            at: new Date().toISOString(), error: String(e?.stack || e).slice(0, 2000),
          }, null, 2))
        } catch { /* ignore */ }
      })
    }, delayMs)
    unref(bootTimer)
    timers.add(bootTimer)
  }

  function schedulePatrol() {
    const minutes = Number(val(config.orphanIntervalMin, 30))
    if (!Number.isFinite(minutes) || minutes <= 0) return
    const ms = Math.max(1000, Math.round(minutes * 60000))
    patrolTimer = setTimeout(async () => {
      timers.delete(patrolTimer)
      if (disposed) return
      try { if (bootDone || isEnabled()) await patrol('interval') } catch { /* 周期巡检失败忽略 */ }
      if (!disposed) schedulePatrol()
    }, ms)
    unref(patrolTimer)
    timers.add(patrolTimer)
  }

  if (deps.schedule === false) {
    // 测试钩子：不挂真实定时器
  } else {
    scheduleBoot()
    schedulePatrol()
  }

  return {
    dataDir,
    state,
    async runBootNow(firstCheckAt = Date.now()) { await runBoot(firstCheckAt); return state.lastBoot },
    async patrolNow(trigger = 'manual') { return patrol(trigger) },
    dispose() {
      disposed = true
      for (const t of timers) { try { clearTimeout(t) } catch { /* ignore */ } }
      timers.clear()
      if (intervalHandle) { try { clearInterval(intervalHandle) } catch { /* ignore */ } }
    },
  }
}

export function apply(ctx, config) {
  let runtime = null
  try {
    runtime = startTuner({ ctx, config })
  } catch (e) {
    try { ctx?.logger?.warn?.('[startup-tuner] 初始化失败（不影响启动）: ' + String(e?.message || e)) } catch { /* ignore */ }
    return
  }
  try {
    ctx.effect(() => () => runtime?.dispose())
  } catch {
    // 没有 Cordis effect 能力时至少让定时器不阻止进程退出
  }
}

export { PLUGIN_VERSION }
