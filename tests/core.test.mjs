import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildBootRecord,
  toHistoryRecord,
  mergeHistory,
  computeStats,
  detectRegression,
  classifyOrphans,
  isManagedCommand,
  analyzeMcpConnections,
  buildAdvice,
} from '../lib/core.js'

const MIN = 60000
const baseStart = 1700000000000

test('buildBootRecord：正常冷启动计算各段耗时', () => {
  const r = buildBootRecord({
    now: baseStart + 60000,
    moduleEvalAt: baseStart + 50000,
    applyAt: baseStart + 52000,
    firstCheckAt: baseStart + 57000,
    processStartMs: baseStart,
    scheduledDelayMs: 5000,
    moduleMtimeMs: baseStart - 100000,
    hostPid: 123,
  })
  assert.equal(r.hotReload, false)
  assert.equal(r.bootRecord, true)
  assert.equal(r.processToApplyMs, 52000)
  assert.equal(r.moduleLoadToApplyMs, 2000)
  assert.equal(r.applyToFirstCheckMs, 5000)
  assert.equal(r.timerDriftMs, 0)
  assert.equal(r.processToFirstCheckMs, 57000)
  assert.equal(r.bootId, `${baseStart}-123`)
})

test('buildBootRecord：启动耗时很长时（超过 20 分钟）视为热重载，不计入历史', () => {
  const r = buildBootRecord({
    now: baseStart + 40 * MIN,
    applyAt: baseStart + 35 * MIN,
    processStartMs: baseStart,
    firstCheckAt: baseStart + 35 * MIN + 500,
    scheduledDelayMs: 5000,
    moduleMtimeMs: baseStart + 30 * MIN,
  })
  assert.equal(r.hotReload, true)
  assert.equal(r.processToApplyMs, null)
  assert.equal(r.rawProcessToApplyMs, 35 * MIN)
  assert.ok(r.hotReloadReasons.length >= 2)
  assert.equal(r.timerDriftMs, -4500)
})

test('buildBootRecord：拿不到进程创建时间时标记不可用而不是编造', () => {
  const r = buildBootRecord({ applyAt: baseStart, firstCheckAt: baseStart + 500, processStartMs: null })
  assert.equal(r.processToApplyMs, null)
  assert.equal(r.bootRecord, false)
  assert.equal(r.rawProcessToApplyMs, null)
  assert.equal(r.processToFirstCheckMs, null)
})

test('mergeHistory：只追加冷启动、同 bootId 去重、保留最近 keep 条', () => {
  const cold = { ...toHistoryRecord(buildBootRecord({ now: baseStart + 1000, applyAt: baseStart + 900, processStartMs: baseStart, hostPid: 1 })) }
  let h = mergeHistory([], cold, 2)
  assert.equal(h.length, 1)
  h = mergeHistory(h, cold, 2)
  assert.equal(h.length, 1)
  assert.equal(mergeHistory(h, { bootId: 'hot', processToApplyMs: null, hotReload: true }, 2).length, 1)
  const cold2 = { ...cold, bootId: 'b2', processToApplyMs: 2000 }
  const cold3 = { ...cold, bootId: 'b3', processToApplyMs: 3000 }
  h = mergeHistory(mergeHistory(h, cold2, 2), cold3, 2)
  assert.deepEqual(h.map((x) => x.bootId), ['b2', 'b3'])
})

test('computeStats：最近秩百分位与空集', () => {
  assert.deepEqual(computeStats([]), { count: 0, p50Ms: null, p95Ms: null, minMs: null, maxMs: null })
  const s = computeStats([10, 20, 30, 40, 50, 60, 70, 80, 90, 100])
  assert.equal(s.count, 10)
  assert.equal(s.p50Ms, 50)
  assert.equal(s.p95Ms, 100)
  assert.equal(s.minMs, 10)
  assert.equal(s.maxMs, 100)
})

test('detectRegression：样本不足不下结论；超比例且超最小增量才疑似回退', () => {
  const few = detectRegression({ currentMs: 90000, previous: [20000, 20000] })
  assert.equal(few.suspect, false)
  assert.match(few.reason, /样本不足/)
  const ok = detectRegression({ currentMs: 23000, previous: [20000, 20000, 20000] })
  assert.equal(ok.suspect, false)
  const bad = detectRegression({ currentMs: 30001, previous: [20000, 20000, 20000] })
  assert.equal(bad.suspect, true)
  assert.equal(bad.ratio, 1.5)
  const smallDelta = detectRegression({ currentMs: 14000, previous: [10000, 10000, 10000], minDeltaMs: 5000 })
  assert.equal(smallDelta.suspect, false)
  const hot = detectRegression({ currentMs: null, previous: [1, 2, 3] })
  assert.equal(hot.suspect, false)
})

function proc(id, ppid, startOffsetSec, cmd, name = 'node.exe') {
  return {
    pid: id,
    ppid,
    name,
    startMs: baseStart + startOffsetSec * 1000,
    cmd: cmd || `C:\\Program Files\\nodejs\\node.exe C:\\Users\\user\\.dsh\\profiles\\desktop\\node_modules\\billion-context\\dist\\index.js start --port 18793`,
  }
}

test('classifyOrphans：只回收父进程已死且早于当前宿主的 DSH node 服务，不误报活进程', () => {
  const hostStart = baseStart + 7200 * 1000
  const currentCmd = `C:\\Program Files\\nodejs\\node.exe C:\\Users\\user\\.dsh\\profiles\\desktop\\node_modules\\billion-context\\dist\\index.js start --host 127.0.0.1 --port 18793`
  const procs = [
    proc(100, 50, 3600), // 父进程 50 已死 → 孤儿
    proc(101, 7200, 7205), // 当前宿主此刻拉起的子进程 → 受保护
    proc(102, 999999, 3000), // 父 PID 不存在 → 孤儿
    proc(200, 50, 6900, `C:\\Program Files\\nodejs\\node.exe C:\\Users\\user\\.dsh\\profiles\\desktop\\node_modules\\@deepseek-ai\\dsh-cloudbase\\server.cjs --stdio`),
    proc(201, 50, 3600, 'C:\\Windows\\notepad.exe'), // 非 node
    proc(202, 50, 3600, `node ${'C:\\Users\\user\\.dsh\\workspace\\mine\\node_modules\\app.js'}`), // 非 profile
    proc(300, 50, 6800), // 晚于宿主启动近 400 秒？no: host at 7200，start 6800 早于宿主，父死 → 孤儿
    proc(301, 50, 7195), // 距宿主启动仅 5 秒 → 在 1 秒保护窗口外? 7195 <= 7199 → 算旧；用 7199.5 更直观
    proc(302, 50, 7200), // 与宿主同时启动 → 不是旧进程 → 不算孤儿
    proc(303, 50, 7300), // 晚于宿主 → 受保护
    { pid: 400, ppid: 401, name: 'node.exe', startMs: baseStart + 500 * 1000, cmd: currentCmd },
    { pid: 401, ppid: 400, name: 'node.exe', startMs: baseStart + 500 * 1000, cmd: currentCmd }, // 祖先环
    { pid: 402, ppid: 400, name: 'node.exe', startMs: baseStart + 400 * 1000, cmd: currentCmd }, // 父比子晚 → PID 复用
    { pid: 403, ppid: 7200, name: 'node.exe', startMs: baseStart + 7205 * 1000, cmd: currentCmd }, // 父是当前宿主 → 受保护
    { pid: 7200, ppid: 1, name: 'DSH.exe', startMs: hostStart, cmd: 'DSH' },
  ]
  const res = classifyOrphans(procs, { currentPid: 7200, hostStartMs: hostStart, nowMs: hostStart + 3600 * 1000 })
  const pids = res.orphans.map((o) => o.pid)
  assert.deepEqual(pids, [402, 400, 401, 102, 100, 300, 200, 301])
  assert.equal(res.managedCandidates, 12) // 100,101,102,200,300,301,302,303,400,401,402,403
  const byPid = Object.fromEntries(res.orphans.map((o) => [o.pid, o.reason]))
  assert.equal(byPid[100], 'parent-dead')
  assert.equal(byPid[102], 'parent-dead')
  assert.equal(byPid[300], 'parent-dead')
  assert.equal(byPid[301], 'parent-dead')
  assert.equal(byPid[400], 'ancestor-cycle')
  assert.equal(byPid[402], 'pid-reused')
  assert.ok(!pids.includes(101))
  assert.ok(!pids.includes(201))
  assert.ok(!pids.includes(202))
  assert.ok(!pids.includes(302))
  assert.ok(!pids.includes(303))
  assert.ok(!pids.includes(403))
})

test('classifyOrphans：父进程存活且时间合法 → 不算孤儿', () => {
  const hostStart = baseStart + 7200 * 1000
  const procs = [
    proc(1, 0, 0, 'C:\\Windows\\System32\\services.exe', 'services.exe'),
    proc(100, 1, 3600),
    proc(101, 100, 3601),
    proc(200, 100, 7100),
  ]
  const res = classifyOrphans(procs, { currentPid: 7200, hostStartMs: hostStart })
  assert.deepEqual(res.orphans, [])
  assert.equal(res.managedCandidates, 3)
})

test('isManagedCommand：区分 profile 依赖与其他 node 脚本', () => {
  assert.equal(isManagedCommand('node.exe C:\\Users\\x\\.dsh\\profiles\\desktop\\node_modules\\foo\\index.js'), true)
  assert.equal(isManagedCommand('node C:/Users/x/.dsh/profiles/desktop/node_modules/foo/index.js'), true)
  assert.equal(isManagedCommand('node C:\\Users\\x\\.dsh\\profiles\\desktop\\node_modules\\foo\\dist\\index.mjs --x'), true)
  assert.equal(isManagedCommand('node C:\\work\\app\\index.js'), false)
  assert.equal(isManagedCommand(''), false)
})

test('analyzeMcpConnections：只列启用的连接并标记 npx / -y / @scope 冷启动', () => {
  const storage = {
    tables: {
      connections: {
        a: { name: 'cloudbase', transport: 'stdio', command: 'npx.cmd', args: ['-y', '@cloudbase/mcp'] },
        b: { name: 'off', transport: 'stdio', command: 'npx.cmd', args: ['-y', 'x'], enabled: false },
        c: { name: 'direct', transport: 'stdio', command: 'node', args: ['C:\\mcp\\index.js'] },
        d: { name: 'http', transport: 'http', command: 'https://x', args: [] },
      },
    },
  }
  const res = analyzeMcpConnections(storage)
  assert.equal(res.length, 3)
  assert.deepEqual(res.map((r) => [r.name, r.slowStart]), [['cloudbase', true], ['direct', false], ['http', false]])
})

test('buildAdvice：覆盖热重载、回退、MCP、胖目录、孤儿报告/回收', () => {
  const record = { hotReload: false, processToApplyMs: 52000, timerDriftMs: 4000 }
  const advice = buildAdvice({
    record,
    regression: { suspect: true, baselineMs: 30000, ratio: 1.73 },
    mcp: [{ name: 'cloudbase', transport: 'stdio', slowStart: true }],
    fatDirs: [{ name: 'fat', files: 5000, mb: 300 }],
    orphanGuard: { policy: 'report', orphans: [{ pid: 100 }], remaining: [] },
  })
  assert.equal(advice.length, 5)
  assert.match(advice.join('\n'), /52\.0s.*30\.0s.*73%/)
  assert.match(advice.join('\n'), /cloudbase/)
  assert.match(advice.join('\n'), /fat/)
  assert.match(advice.join('\n'), /orphanPolicy=report/)
  const reaped = buildAdvice({
    record: { hotReload: true, hotReloadReasons: ['x'], processToApplyMs: null, timerDriftMs: null },
    orphanGuard: { policy: 'reap', orphans: [{ pid: 100 }], killed: [{ pid: 100 }], remaining: [], verifiedRemoved: 1 },
  })
  assert.match(reaped.join('\n'), /热重载/)
  assert.match(reaped.join('\n'), /确认移除 1 个/)
  const err = buildAdvice({ record, orphanGuard: { action: 'error', error: 'boom', orphans: [] } })
  assert.match(err.join('\n'), /巡检失败.*boom/)
})
