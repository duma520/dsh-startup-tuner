/**
 * Windows 进程快照与孤儿回收。全部异步执行（PowerShell 子进程 / process.kill），不阻塞事件循环。
 */
import { execFile } from 'node:child_process'
import { classifyOrphans } from './core.js'

/**
 * 列出全部进程：PID、父 PID、名称、可执行路径、命令行、启动时间(ms)、工作集。
 * Win32_Process.CreationDate 是 DMTF 时间，PowerShell 会转成本地时间字符串，这里再转成 Unix 毫秒。
 */
export const PS_LIST_PROCESSES = [
  "$ErrorActionPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  '$items = @(Get-CimInstance Win32_Process | ForEach-Object {',
  '  $start = $null',
  '  if ($_.CreationDate) { try { $start = ([DateTime]$_.CreationDate).ToUniversalTime().ToString("o") } catch {} }',
  '  [pscustomobject]@{',
  '    pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name;',
  '    exe = [string]$_.ExecutablePath; cmd = [string]$_.CommandLine;',
  '    start = $start; ws = [long]$_.WorkingSetSize',
  '  }',
  '})',
  'ConvertTo-Json -InputObject $items -Compress -Depth 3',
].join('\n')

function extractJson(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').trim()
  const arr = t.indexOf('[')
  const obj = t.indexOf('{')
  let start = -1
  if (arr >= 0 && obj >= 0) start = Math.min(arr, obj)
  else start = Math.max(arr, obj)
  if (start < 0) return null
  const end = Math.max(t.lastIndexOf(']'), t.lastIndexOf('}'))
  if (end <= start) return null
  return t.slice(start, end + 1)
}

export function normalizeProcessList(raw) {
  let data = raw
  if (typeof raw === 'string') {
    const json = extractJson(raw)
    if (!json) return []
    try {
      data = JSON.parse(json)
    } catch {
      return []
    }
  }
  if (!data) return []
  const arr = Array.isArray(data) ? data : [data]
  return arr
    .map((p) => {
      const startMs = typeof p?.start === 'number' ? p.start : Date.parse(p?.start)
      return {
        pid: Number(p?.pid),
        ppid: p?.ppid === null || p?.ppid === undefined ? NaN : Number(p.ppid),
        name: String(p?.name || ''),
        exe: String(p?.exe || ''),
        cmd: String(p?.cmd || ''),
        startMs: Number.isFinite(startMs) ? startMs : null,
        ws: Number(p?.ws) || 0,
      }
    })
    .filter((p) => Number.isFinite(p.pid))
}

export function listProcesses({ execFileImpl = execFile, timeoutMs = 20000, maxBuffer = 32 * 1024 * 1024 } = {}) {
  if (process.platform !== 'win32') return Promise.resolve([])
  return new Promise((resolve, reject) => {
    execFileImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_LIST_PROCESSES],
      { windowsHide: true, timeout: timeoutMs, maxBuffer, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr ? `; stderr: ${String(stderr).slice(0, 300)}` : ''
          reject(new Error(`列出进程失败: ${err.message}${detail}`))
          return
        }
        resolve(normalizeProcessList(stdout))
      },
    )
  })
}

/**
 * 巡检并（仅当 policy='reap'）回收孤儿进程。
 * 回收前会再取一次快照并逐字段核对 pid + startMs，防止两次快照之间 PID 被复用。
 * 回收后等待 settleMs 再取一次快照，给出「确认移除 / 仍存活」。
 */
export async function runOrphanGuard({
  policy = 'report',
  currentPid = process.pid,
  hostStartMs,
  nowMs = Date.now(),
  deps = {},
} = {}) {
  const listImpl = deps.listProcessesImpl || listProcesses
  const killImpl = deps.killImpl || ((pid) => process.kill(pid))
  const sleepImpl = deps.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)))
  const platform = deps.platform || process.platform
  const settleMs = deps.settleMs ?? 800
  const base = { policy, supported: true }

  if (platform !== 'win32') {
    return { ...base, supported: false, action: 'unsupported', orphans: [], killed: [], failed: [], remaining: [] }
  }
  if (!Number.isFinite(hostStartMs)) {
    return { ...base, action: 'error', error: '无法获得宿主进程创建时间', orphans: [], killed: [], failed: [], remaining: [] }
  }

  const scan = async () => {
    const procs = await listImpl()
    return classifyOrphans(procs, { currentPid, hostStartMs, nowMs: Date.now() })
  }

  let first
  try {
    first = await scan()
  } catch (e) {
    return {
      ...base,
      action: 'error',
      error: String(e?.message || e).slice(0, 300),
      orphans: [],
      killed: [],
      failed: [],
      remaining: [],
    }
  }

  const out = {
    ...base,
    checkedAt: new Date(nowMs).toISOString(),
    scannedProcesses: first.scannedProcesses,
    managedCandidates: first.managedCandidates,
    orphans: first.orphans,
    killed: [],
    failed: [],
    remaining: [],
    action: first.orphans.length ? (policy === 'reap' ? 'reap-attempt' : 'reported') : 'noop',
  }
  if (policy !== 'reap' || first.orphans.length === 0) return out

  let fresh
  try {
    fresh = await scan()
  } catch (e) {
    return { ...out, action: 'error', error: `回收前复核失败: ${String(e?.message || e).slice(0, 250)}` }
  }
  const targets = fresh.orphans.filter((o) =>
    first.orphans.some((b) => b.pid === o.pid && b.startMs === o.startMs),
  )
  for (const t of targets) {
    try {
      await killImpl(t.pid)
      out.killed.push({ pid: t.pid, startMs: t.startMs })
    } catch (e) {
      if (e?.code === 'ESRCH') out.killed.push({ pid: t.pid, startMs: t.startMs, alreadyGone: true })
      else out.failed.push({ pid: t.pid, error: String(e?.message || e).slice(0, 200) })
    }
  }
  if (targets.length > 0) {
    await sleepImpl(settleMs)
    try {
      const after = await scan()
      out.remaining = after.orphans.filter((o) => targets.some((t) => t.pid === o.pid && t.startMs === o.startMs))
      out.verifiedRemoved = targets.length - out.remaining.length
    } catch (e) {
      out.verifyError = String(e?.message || e).slice(0, 200)
    }
  }
  out.action = out.killed.length > 0 ? 'reaped' : out.failed.length > 0 ? 'reap-failed' : 'noop'
  return out
}

export { classifyOrphans }
