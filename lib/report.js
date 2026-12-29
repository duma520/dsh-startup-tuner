/** 把一次启动报告渲染成可读的 Markdown。纯函数。 */

function fmtMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  if (Math.abs(ms) < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(1)} s`
}

function cell(v) {
  return String(v ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function renderReportMarkdown(report) {
  const { record, regression, stats, mcp = [], fatDirs = [], orphanGuard = null, optimization = null, advice = [], generatedAt = null } = report || {}
  const lines = []
  lines.push('# DSH 启动加速报告')
  lines.push('')
  lines.push(`- 生成时间：${generatedAt || new Date().toISOString()}`)
  lines.push(`- 启动 ID：\`${record.bootId}\``)
  lines.push(`- 宿主进程：PID ${record.hostPid ?? '未知'}，创建于 ${record.processStartAt ?? '未知'}（来源：${record.startSource}）`)
  lines.push(`- 判定：**${record.hotReload ? '热重载（不计入启动历史）' : '冷启动'}**` + (record.hotReload && record.hotReloadReasons.length ? ` — ${record.hotReloadReasons.join('；')}` : ''))
  lines.push('')
  lines.push('## 一、启动计时')
  lines.push('')
  lines.push('| 指标 | 耗时 | 说明 |')
  lines.push('|---|---|---|')
  lines.push(`| 进程创建 → 插件 apply | ${fmtMs(record.processToApplyMs)} | 冷启动口径，宿主进程年龄计入；热重载时为 — |`)
  lines.push(`| 插件模块求值 → apply | ${fmtMs(record.moduleLoadToApplyMs)} | 本插件代码自身加载耗时 |`)
  lines.push(`| apply → 首个延后任务实际执行 | ${fmtMs(record.applyToFirstCheckMs)} | 含计划延迟 ${fmtMs(record.configuredDelayMs)} |`)
  lines.push(`| 定时器漂移（实际 − 计划） | ${fmtMs(record.timerDriftMs)} | 越大说明启动期主线程越繁忙 |`)
  lines.push(`| 进程创建 → 首个延后任务 | ${fmtMs(record.processToFirstCheckMs)} | 偏大的外部参考值，含计划延迟 |`)
  lines.push('')
  lines.push('> 口径说明：Node 的 `process.getCreationTime()` 是进程内核对象创建时间；在 Windows 上该对象可能在进程退出后短暂被复用，因此极端情况下值会早于本次真实启动。历史样本 ≥ 3 条后做回退判断，单次异常值可在 `history.jsonl` 中人工剔除。')
  lines.push('')
  lines.push('## 二、历史统计')
  lines.push('')
  lines.push(`- 冷启动样本：${stats.count} 条（不含热重载）`)
  lines.push(`- 中位数 P50：${fmtMs(stats.p50Ms)}；P95：${fmtMs(stats.p95Ms)}；最小：${fmtMs(stats.minMs)}；最大：${fmtMs(stats.maxMs)}`)
  if (regression) {
    lines.push(`- 回退检测：${regression.suspect ? '**疑似回退**' : '正常'} — ${regression.reason}` +
      (regression.baselineMs !== null ? `（基线 ${fmtMs(regression.baselineMs)}，历史 ${regression.samples} 条` +
      (regression.ratio !== null ? `，当前为基线 ${Math.round(regression.ratio * 100)}%` : '') + '）' : ''))
  }
  lines.push('')
  lines.push('## 三、MCP 连接（只读扫描）')
  lines.push('')
  if (mcp.length === 0) {
    lines.push('未读取到已启用的 MCP 连接（或配置文件不存在）。')
  } else {
    lines.push('| 连接 | 传输 | 启动命令 | 疑似 npx 冷启动 |')
    lines.push('|---|---|---|---|')
    for (const m of mcp) {
      lines.push(`| ${cell(m.name)} | ${cell(m.transport)} | \`${cell(m.command)}\` | ${m.slowStart ? '是' : '否'} |`)
    }
  }
  lines.push('')
  lines.push('## 四、插件目录体积')
  lines.push('')
  if (fatDirs.length === 0) {
    lines.push('没有超过阈值的插件目录。')
  } else {
    lines.push('| 目录 | 文件数 | 大小 | 最大子项 | 是否截断 |')
    lines.push('|---|---|---|---|---|')
    for (const d of fatDirs) {
      lines.push(`| ${cell(d.name)} | ${d.files} | ${d.mb} MB | ${cell(d.largestChild ? `${d.largestChild.name}（${d.largestChild.mb} MB）` : '—')} | ${d.truncated ? '是' : '否'} |`)
    }
  }
  lines.push('')
  lines.push('## 五、孤儿进程巡检')
  lines.push('')
  const g = orphanGuard
  if (!g) {
    lines.push('本次未执行巡检。')
  } else {
    lines.push(`- 策略：\`${g.policy}\`；结果：\`${g.action}\`；扫描进程 ${g.scannedProcesses ?? '—'} 个，其中 DSH 服务候选 ${g.managedCandidates ?? '—'} 个`)
    if (g.error) lines.push(`- 错误：${g.error}`)
    if (Array.isArray(g.orphans) && g.orphans.length > 0) {
      lines.push('')
      lines.push('| PID | 父 PID | 启动时间 | 已运行 | 判定依据 | 命令行 |')
      lines.push('|---|---|---|---|---|---|')
      for (const o of g.orphans) {
        lines.push(`| ${o.pid} | ${o.ppid ?? '—'} | ${o.startAt} | ${fmtMs(o.ageMs)} | ${o.reason} | \`${cell(o.cmd.slice(0, 160))}\` |`)
      }
    }
    if (Array.isArray(g.killed) && g.killed.length > 0) {
      lines.push(`- 已尝试回收：${g.killed.map((k) => k.pid + (k.alreadyGone ? '（已自行退出）' : '')).join('、')}`)
    }
    if (Array.isArray(g.failed) && g.failed.length > 0) {
      lines.push(`- 回收失败：${g.failed.map((f) => `${f.pid}（${f.error}）`).join('、')}`)
    }
    if (Number.isFinite(g.verifiedRemoved)) lines.push(`- 回收后复核：确认移除 ${g.verifiedRemoved} 个` + (g.remaining?.length ? `，仍存活 ${g.remaining.map((r) => r.pid).join('、')}` : '，无残留'))
    if (g.verifyError) lines.push(`- 回收后复核失败：${g.verifyError}`)
  }
  lines.push('')
  lines.push('## 六、启动优化（自动应用）')
  lines.push('')
  if (!optimization) {
    lines.push('本次未执行自动优化检查（旧版本报告或测试注入）。')
  } else {
    const label = {
      applied: '本次已写入优化补丁（下次冷启动生效）',
      'already-applied': '优化已生效（补丁已存在）',
      disabled: '自动优化已关闭（autoTune=false）',
      error: '优化未能自动生效',
    }[optimization.status] || String(optimization.status || '未知')
    lines.push(`- 状态：${label}`)
    if (optimization.detail) lines.push(`- 说明：${optimization.detail}`)
    if (optimization.file) lines.push(`- 目标补丁：\`${optimization.file}\``)
    if (optimization.backup) lines.push(`- 修改前备份：\`${optimization.backup}\``)
    lines.push('- 优化内容：`session-search-sqlite.config.warmup: false` —— 启动时不再后台全量预热搜索索引；首次搜索时按需建索引，搜索功能不受影响。')
  }
  lines.push('')
  lines.push('## 七、持续建议')
  lines.push('')
  if (advice.length === 0) lines.push('- 暂无异常，继续保持。')
  else for (const a of advice) lines.push(`- ${a}`)
  lines.push('')
  return lines.join('\n')
}
