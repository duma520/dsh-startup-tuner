import test from 'node:test'
import assert from 'node:assert/strict'
import { runOrphanGuard } from '../lib/winproc.js'

const BASE = 1700000000000

function proc(pid, ppid, startOffsetSec, name = 'node.exe') {
  return {
    pid,
    ppid,
    name,
    startMs: BASE + startOffsetSec * 1000,
    cmd: 'C:\\Program Files\\nodejs\\node.exe C:\\Users\\user\\.dsh\\profiles\\desktop\\node_modules\\billion-context\\dist\\index.js start --port 18793',
    ws: 0,
  }
}

function table(withOrphan) {
  const host = proc(7200, 1, 7200, 'DSH.exe')
  host.cmd = 'DSH.exe'
  const currentChild = proc(101, 7200, 7205)
  return withOrphan ? [host, currentChild, proc(100, 50, 3600)] : [host, currentChild]
}

test('runOrphanGuard：report 只报告不杀任何进程', async () => {
  let killCalls = 0
  const res = await runOrphanGuard({
    policy: 'report',
    currentPid: 7200,
    hostStartMs: BASE + 7200 * 1000,
    deps: {
      platform: 'win32',
      listProcessesImpl: async () => table(true),
      killImpl: () => { killCalls++ },
      sleepImpl: async () => {},
    },
  })
  assert.equal(res.action, 'reported')
  assert.equal(res.policy, 'report')
  assert.deepEqual(res.orphans.map((o) => o.pid), [100])
  assert.equal(res.killed.length, 0)
  assert.equal(killCalls, 0)
  assert.equal(res.scannedProcesses, 3)
  assert.equal(res.managedCandidates, 2)
})

test('runOrphanGuard：reap 只杀旧孤儿，不碰当前宿主子进程，杀后复核确认移除', async () => {
  const killed = []
  const sleeps = []
  let alive = true
  const res = await runOrphanGuard({
    policy: 'reap',
    currentPid: 7200,
    hostStartMs: BASE + 7200 * 1000,
    deps: {
      platform: 'win32',
      listProcessesImpl: async () => table(alive),
      killImpl: (pid) => {
        killed.push(pid)
        assert.equal(pid, 100)
        alive = false
      },
      sleepImpl: async (ms) => { sleeps.push(ms) },
      settleMs: 0,
    },
  })
  assert.deepEqual(killed, [100])
  assert.equal(res.action, 'reaped')
  assert.deepEqual(res.killed.map((k) => k.pid), [100])
  assert.equal(res.verifiedRemoved, 1)
  assert.deepEqual(res.remaining, [])
  assert.equal(sleeps.length, 1)
})

test('runOrphanGuard：杀不掉时如实报告失败与仍存活', async () => {
  const res = await runOrphanGuard({
    policy: 'reap',
    currentPid: 7200,
    hostStartMs: BASE + 7200 * 1000,
    deps: {
      platform: 'win32',
      listProcessesImpl: async () => table(true),
      killImpl: () => { const e = new Error('Access denied'); e.code = 'EPERM'; throw e },
      sleepImpl: async () => {},
      settleMs: 0,
    },
  })
  assert.equal(res.action, 'reap-failed')
  assert.equal(res.failed.length, 1)
  assert.equal(res.failed[0].pid, 100)
  assert.equal(res.verifiedRemoved, 0)
  assert.deepEqual(res.remaining.map((o) => o.pid), [100])
})

test('runOrphanGuard：已自行退出（ESRCH）按已移除处理', async () => {
  let alive = true
  const res = await runOrphanGuard({
    policy: 'reap',
    currentPid: 7200,
    hostStartMs: BASE + 7200 * 1000,
    deps: {
      platform: 'win32',
      listProcessesImpl: async () => table(alive),
      killImpl: () => { alive = false; const e = new Error('no such process'); e.code = 'ESRCH'; throw e },
      sleepImpl: async () => {},
      settleMs: 0,
    },
  })
  assert.equal(res.killed[0].alreadyGone, true)
  assert.equal(res.action, 'reaped')
  assert.equal(res.verifiedRemoved, 1)
  assert.deepEqual(res.remaining, [])
})

test('runOrphanGuard：拿不到宿主启动时间时报错，不猜也不杀', async () => {
  let killCalls = 0
  const res = await runOrphanGuard({
    policy: 'reap',
    currentPid: 7200,
    hostStartMs: null,
    deps: { platform: 'win32', listProcessesImpl: async () => table(true), killImpl: () => { killCalls++ } },
  })
  assert.equal(res.action, 'error')
  assert.match(res.error, /创建时间/)
  assert.equal(killCalls, 0)
})

test('runOrphanGuard：非 Windows 明确标记 unsupported', async () => {
  const res = await runOrphanGuard({ policy: 'report', hostStartMs: BASE, deps: { platform: 'linux' } })
  assert.equal(res.supported, false)
  assert.equal(res.action, 'unsupported')
})
