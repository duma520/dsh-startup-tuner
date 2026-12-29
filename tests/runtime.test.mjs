import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTuner } from '../lib/index.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await sleep(20)
  }
}

function makeDeps(overrides = {}) {
  return {
    readMcpConnectionsImpl: async () => [
      { key: 'cb', name: 'cloudbase', transport: 'stdio', command: 'npx.cmd', slowStart: true },
    ],
    scanFatPluginDirsImpl: async () => [
      { name: 'fat-plugin', files: 5000, bytes: 300 * 1048576, mb: 300, truncated: false, largestFile: null, largestChild: { name: 'version', files: 100, bytes: 200 * 1048576, mb: 200 } },
    ],
    runOrphanGuardImpl: async (args) => ({
      policy: args.policy,
      supported: true,
      action: args.policy === 'reap' ? 'reaped' : 'reported',
      orphans: [{ pid: 100, ppid: 50, name: 'node.exe', cmd: 'node ...profile...node_modules\\x\\index.js', startMs: 1, startAt: '2026-01-01T00:00:00.000Z', ageMs: 1000, reason: 'parent-dead' }],
      killed: args.policy === 'reap' ? [{ pid: 100 }] : [],
      failed: [],
      remaining: [],
      verifiedRemoved: args.policy === 'reap' ? 1 : undefined,
      scannedProcesses: 3,
      managedCandidates: 2,
    }),
    ...overrides,
  }
}

test('startTuner：冷启动后按真实进程年龄落盘历史、报告与状态', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tuner-'))
  const applyAt = Date.now()
  const hostStartMs = applyAt - 30000
  const runtime = startTuner({
    home,
    processRef: { pid: 12345, getCreationTime: () => hostStartMs },
    config: { enabled: true, delayMs: 20, keepHistory: 30, keepReports: 10, orphanPolicy: 'report', orphanIntervalMin: 0, fatDirMB: 200 },
    deps: {
      applyAt,
      moduleEvalAt: applyAt - 400,
      hostStartMs,
      moduleMtimeMs: hostStartMs - 1000,
      ...makeDeps(),
    },
  })
  assert.ok(runtime)
  try {
    const latestFile = path.join(home, '.dsh', 'startup-tuner', 'latest.json')
    await waitFor(() => fs.existsSync(latestFile))
    await sleep(30)
    const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'))
    assert.equal(latest.plugin, 'startup-tuner')
    assert.equal(latest.record.hotReload, false)
    assert.equal(latest.record.bootRecord, true)
    assert.equal(latest.record.processStartAt, new Date(hostStartMs).toISOString())
    assert.ok(Math.abs(latest.record.processToApplyMs - 30000) < 30)
    assert.ok(Math.abs(latest.record.moduleLoadToApplyMs - 400) < 5)
    assert.equal(latest.stats.count, 1)
    assert.equal(latest.orphanGuard.action, 'reported')
    assert.ok(latest.advice.some((a) => a.includes('cloudbase')))
    assert.ok(latest.advice.some((a) => a.includes('fat-plugin')))
    assert.ok(latest.advice.some((a) => a.includes('orphanPolicy=report')))
    const dir = path.join(home, '.dsh', 'startup-tuner')
    const history = fs.readFileSync(path.join(dir, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(history.length, 1)
    assert.ok(Math.abs(history[0].processToApplyMs - 30000) < 30)
    assert.ok(fs.existsSync(path.join(dir, 'report-latest.md')))
    const md = fs.readFileSync(path.join(dir, 'report-latest.md'), 'utf8')
    assert.match(md, /DSH 启动加速报告/)
    assert.match(md, /孤儿进程巡检/)
    assert.ok(fs.existsSync(path.join(dir, 'state.json')))
    assert.ok(fs.existsSync(path.join(dir, 'guard-latest.json')))
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
    assert.equal(state.lastGuard.trigger, 'boot')
    const reports = fs.readdirSync(dir).filter((n) => /^report-\d{8}-\d{6}\.md$/.test(n))
    assert.equal(reports.length, 1)
  } finally {
    runtime.dispose()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('startTuner：运行中途热重载不写入启动历史，但报告标记热重载', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tuner-hot-'))
  const dir = path.join(home, '.dsh', 'startup-tuner')
  fs.mkdirSync(dir, { recursive: true })
  const previous = { bootId: 'old-1', at: new Date().toISOString(), processToApplyMs: 20000 }
  fs.writeFileSync(path.join(dir, 'history.jsonl'), JSON.stringify(previous) + '\n')
  const applyAt = Date.now()
  const hostStartMs = applyAt - 3600000
  const runtime = startTuner({
    home,
    processRef: { pid: 12345, getCreationTime: () => hostStartMs },
    config: { enabled: true, delayMs: 20, keepHistory: 30, keepReports: 10, orphanPolicy: 'report', orphanIntervalMin: 0, fatDirMB: 200 },
    deps: {
      applyAt,
      moduleEvalAt: applyAt - 100,
      hostStartMs,
      moduleMtimeMs: hostStartMs + 1800000,
      ...makeDeps(),
    },
  })
  try {
    const latestFile = path.join(dir, 'latest.json')
    await waitFor(() => fs.existsSync(latestFile))
    await sleep(30)
    const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'))
    assert.equal(latest.record.hotReload, true)
    assert.equal(latest.record.processToApplyMs, null)
    assert.ok(latest.record.hotReloadReasons.length >= 1)
    const lines = fs.readFileSync(path.join(dir, 'history.jsonl'), 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0]).bootId, 'old-1')
  } finally {
    runtime.dispose()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('startTuner：enabled=false 时不产生报告；dispose 后不留下定时任务', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tuner-off-'))
  const runtime = startTuner({
    home,
    processRef: { pid: 1, getCreationTime: () => Date.now() - 1000 },
    config: { enabled: false, delayMs: 10, orphanIntervalMin: 0 },
    deps: { ...makeDeps() },
  })
  await sleep(80)
  runtime.dispose()
  assert.equal(fs.existsSync(path.join(home, '.dsh', 'startup-tuner', 'latest.json')), false)
  fs.rmSync(home, { recursive: true, force: true })
})

test('startTuner：配置值变化在运行期热生效（orphanPolicy report→reap）', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tuner-live-'))
  const applyAt = Date.now()
  const hostStartMs = applyAt - 10000
  const live = { orphanPolicy: { get: () => 'report' }, enabled: { get: () => true }, delayMs: { get: () => 10 }, keepHistory: { get: () => 30 }, keepReports: { get: () => 10 }, orphanIntervalMin: { get: () => 0 }, fatDirMB: { get: () => 200 } }
  const runtime = startTuner({
    home,
    processRef: { pid: 12345, getCreationTime: () => hostStartMs },
    config: live,
    deps: { applyAt, moduleEvalAt: applyAt - 100, hostStartMs, moduleMtimeMs: hostStartMs - 1000, ...makeDeps() },
  })
  try {
    const dir = path.join(home, '.dsh', 'startup-tuner')
    await waitFor(() => fs.existsSync(path.join(dir, 'latest.json')))
    await sleep(30)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8')).orphanGuard.policy, 'report')
    live.orphanPolicy.get = () => 'reap'
    const g = await runtime.patrolNow('manual')
    assert.equal(g.policy, 'reap')
    assert.equal(g.action, 'reaped')
    assert.equal(g.trigger, 'manual')
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
    assert.equal(state.lastGuard.policy, 'reap')
  } finally {
    runtime.dispose()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
