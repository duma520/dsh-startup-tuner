import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SEARCH_SQLITE_ID,
  SEARCH_SQLITE_NAME,
  ensureWarmupDisabled,
  resolveProfileDir,
  applySearchWarmupOptimization,
} from '../lib/optimize.js'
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

test('ensureWarmupDisabled：补丁无条目时追加，二次调用幂等', () => {
  const base = '# 顶部注释\n- id: other\n  name: "@x/y"\n  config:\n    warmup: true\n'
  const first = ensureWarmupDisabled(base)
  assert.equal(first.action, 'appended')
  assert.ok(first.text.startsWith(base))
  assert.ok(first.text.includes(`- id: ${SEARCH_SQLITE_ID}\n`))
  assert.ok(first.text.includes(`name: "${SEARCH_SQLITE_NAME}"`))
  assert.match(first.text, /config:\n    warmup: false\n$/)
  const second = ensureWarmupDisabled(first.text)
  assert.equal(second.action, 'already')
  assert.equal(second.text, first.text)
})

test('ensureWarmupDisabled：已有 warmup:true 原地改 false，不碰其它条目', () => {
  const base = [
    '- id: session-search-sqlite',
    '  name: "@deepseek-ai/dsh-session-search-sqlite"',
    '  config:',
    '    warmup: true',
    '    buildSliceMs: 50',
    '- id: other',
    '  config:',
    '    warmup: true',
    '',
  ].join('\n')
  const r = ensureWarmupDisabled(base)
  assert.equal(r.action, 'updated')
  assert.equal(r.text, base.replace('    warmup: true\n    buildSliceMs', '    warmup: false\n    buildSliceMs'))
})

test('ensureWarmupDisabled：同条目 config 存在但没写 warmup 时补一行', () => {
  const base = '- id: session-search-sqlite\n  config:\n    buildSliceMs: 50\n- id: other\n  config: {}\n'
  const r = ensureWarmupDisabled(base)
  assert.equal(r.action, 'updated')
  assert.equal(r.text, '- id: session-search-sqlite\n  config:\n    warmup: false\n    buildSliceMs: 50\n- id: other\n  config: {}\n')
})

test('ensureWarmupDisabled：已有条目但结构无法安全插入时抛错，交给调用方保留原样', () => {
  assert.throws(() => ensureWarmupDisabled('- id: session-search-sqlite\n  name: x\n'), /找不到可安全插入/)
})

test('resolveProfileDir：显式目录 > DSH_PROFILE_DIR > ~/.dsh/profiles/<DSH_PROFILE>', () => {
  const home = 'C:\\tmp\\home'
  assert.equal(resolveProfileDir({ home, profileDir: 'C:\\p\\custom', env: { DSH_PROFILE_DIR: 'C:\\p\\env', DSH_PROFILE: 'x' } }), 'C:\\p\\custom')
  assert.equal(resolveProfileDir({ home, profileDir: '', env: { DSH_PROFILE_DIR: 'C:\\p\\env', DSH_PROFILE: 'x' } }), 'C:\\p\\env')
  assert.equal(resolveProfileDir({ home, profileDir: '', env: { DSH_PROFILE: 'work' } }), path.join(home, '.dsh', 'profiles', 'work'))
})

test('applySearchWarmupOptimization：真实写入前备份、内容正确、二次调用不重复写', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tuner-opt-'))
  try {
    const profileDir = path.join(home, 'profiles', 'desktop')
    fs.mkdirSync(profileDir, { recursive: true })
    const file = path.join(profileDir, 'cordis.patch.yml')
    const original = '# 用户补丁\n- id: something\n  config:\n    enabled: true\n'
    fs.writeFileSync(file, original, 'utf8')
    const dataDir = path.join(home, '.dsh', 'startup-tuner')
    const first = applySearchWarmupOptimization({ home, dataDir, profileDir, now: new Date(2026, 11, 29, 5, 0, 0, 123).getTime() })
    assert.equal(first.status, 'applied')
    assert.equal(first.file, file)
    assert.ok(first.backup && fs.existsSync(first.backup))
    assert.equal(fs.readFileSync(first.backup, 'utf8'), original)
    assert.ok(first.backup.endsWith('cordis.patch.yml.20261229-050000-123.bak'))
    const next = fs.readFileSync(file, 'utf8')
    assert.ok(next.startsWith(original))
    assert.match(next, /- id: session-search-sqlite\n  name: "@deepseek-ai\/dsh-session-search-sqlite"\n  config:\n    warmup: false\n$/)
    const backupsBefore = fs.readdirSync(path.join(dataDir, 'backups')).length
    const second = applySearchWarmupOptimization({ home, dataDir, profileDir, now: Date.now() })
    assert.equal(second.status, 'already-applied')
    assert.equal(second.backup, null)
    assert.equal(fs.readFileSync(file, 'utf8'), next)
    assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).length, backupsBefore)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('applySearchWarmupOptimization：profile 不存在或缺文件返回 error，不创建也不改任何东西', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tuner-opt-missing-'))
  try {
    const dataDir = path.join(home, '.dsh', 'startup-tuner')
    const r = applySearchWarmupOptimization({ home, dataDir, profileDir: path.join(home, 'nope') })
    assert.equal(r.status, 'error')
    assert.match(r.detail, /读取 profile 补丁失败/)
    assert.equal(fs.existsSync(path.join(home, 'nope')), false)
    assert.equal(fs.existsSync(dataDir), false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

function tunerDeps(extra = {}) {
  return {
    readMcpConnectionsImpl: async () => [],
    scanFatPluginDirsImpl: async () => [],
    runOrphanGuardImpl: async () => ({ policy: 'report', supported: true, action: 'reported', orphans: [], killed: [], failed: [], remaining: [], scannedProcesses: 0, managedCandidates: 0 }),
    ...extra,
  }
}

test('startTuner：autoTune=true 时自动应用优化并写入报告与建议', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tuner-opt-run-'))
  try {
    const profileDir = path.join(home, 'profiles', 'desktop')
    fs.mkdirSync(profileDir, { recursive: true })
    const patchFile = path.join(profileDir, 'cordis.patch.yml')
    const original = '- id: something\n  config:\n    x: 1\n'
    fs.writeFileSync(patchFile, original, 'utf8')
    const applyAt = Date.now()
    const hostStartMs = applyAt - 10000
    const runtime = startTuner({
      home,
      processRef: { pid: 12345, getCreationTime: () => hostStartMs },
      config: { enabled: true, delayMs: 10, keepHistory: 30, keepReports: 10, orphanPolicy: 'report', orphanIntervalMin: 0, fatDirMB: 200, autoTune: true, profileDir },
      deps: { applyAt, moduleEvalAt: applyAt - 100, hostStartMs, moduleMtimeMs: hostStartMs - 1000, profileDir, ...tunerDeps() },
    })
    try {
      const dir = path.join(home, '.dsh', 'startup-tuner')
      const latestFile = path.join(dir, 'latest.json')
      await waitFor(() => fs.existsSync(latestFile))
      await sleep(30)
      const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'))
      assert.equal(latest.optimization.status, 'applied')
      assert.equal(latest.optimization.file, patchFile)
      assert.ok(latest.optimization.backup && fs.existsSync(latest.optimization.backup))
      assert.equal(fs.readFileSync(latest.optimization.backup, 'utf8'), original)
      assert.match(fs.readFileSync(patchFile, 'utf8'), /warmup: false/)
      assert.ok(latest.advice.some((a) => a.includes('已自动应用启动优化')))
      const md = fs.readFileSync(path.join(dir, 'report-latest.md'), 'utf8')
      assert.match(md, /## 六、启动优化（自动应用）/)
      assert.match(md, /本次已写入优化补丁/)
      assert.match(md, /## 七、持续建议/)
    } finally {
      runtime.dispose()
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('startTuner：autoTune=false 时禁用优化，不碰 profile 补丁', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tuner-opt-off-'))
  try {
    const profileDir = path.join(home, 'profiles', 'desktop')
    fs.mkdirSync(profileDir, { recursive: true })
    const patchFile = path.join(profileDir, 'cordis.patch.yml')
    const original = '- id: session-search-sqlite\n  config:\n    warmup: true\n'
    fs.writeFileSync(patchFile, original, 'utf8')
    const applyAt = Date.now()
    const hostStartMs = applyAt - 10000
    const runtime = startTuner({
      home,
      processRef: { pid: 12345, getCreationTime: () => hostStartMs },
      config: { enabled: true, delayMs: 10, keepHistory: 30, keepReports: 10, orphanPolicy: 'report', orphanIntervalMin: 0, fatDirMB: 200, autoTune: false },
      deps: { applyAt, moduleEvalAt: applyAt - 100, hostStartMs, moduleMtimeMs: hostStartMs - 1000, ...tunerDeps() },
    })
    try {
      const latestFile = path.join(home, '.dsh', 'startup-tuner', 'latest.json')
      await waitFor(() => fs.existsSync(latestFile))
      await sleep(30)
      const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'))
      assert.equal(latest.optimization.status, 'disabled')
      assert.equal(fs.readFileSync(patchFile, 'utf8'), original)
      assert.ok(latest.advice.some((a) => a.includes('autoTune=false')))
    } finally {
      runtime.dispose()
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
