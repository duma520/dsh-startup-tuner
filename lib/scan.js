/**
 * 低开销只读扫描：MCP 连接配置、插件目录体积。全部异步，失败只影响对应建议。
 */
import fs from 'node:fs'
import path from 'node:path'
import { analyzeMcpConnections } from './core.js'

export function mcpStoragePath(home) {
  return path.join(home, '.dsh', 'storages', 'mcp_connector.json')
}

export async function readMcpConnections(home) {
  try {
    const text = await fs.promises.readFile(mcpStoragePath(home), 'utf8')
    return analyzeMcpConnections(JSON.parse(text))
  } catch {
    return []
  }
}

/** 扫描单个插件目录：统计文件数、总字节、最大文件、最大子目录，限制遍历深度与总量。 */
export async function measurePluginDir(dir, { maxDepth = 2, limitBytes = 200 * 1024 * 1024 } = {}) {
  let files = 0
  let bytes = 0
  let truncated = false
  let largestFile = null
  const perChild = new Map()
  const stack = [{ p: dir, depth: 0, top: null }]
  while (stack.length > 0) {
    const { p, depth, top } = stack.pop()
    let entries
    try {
      entries = await fs.promises.readdir(p, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = path.join(p, e.name)
      if (e.isSymbolicLink()) continue
      const childTop = top ?? e.name
      if (e.isDirectory()) {
        if (depth < maxDepth) stack.push({ p: full, depth: depth + 1, top: childTop })
        continue
      }
      if (!e.isFile()) continue
      let st
      try {
        st = await fs.promises.stat(full)
      } catch {
        continue
      }
      files++
      bytes += st.size
      if (!largestFile || st.size > largestFile.bytes) {
        largestFile = { name: path.relative(dir, full), bytes: st.size }
      }
      const c = perChild.get(childTop) || { name: childTop, files: 0, bytes: 0 }
      c.files++
      c.bytes += st.size
      perChild.set(childTop, c)
      if (bytes > limitBytes) {
        truncated = true
        break
      }
    }
    if (truncated) break
  }
  const children = [...perChild.values()]
    .map((c) => ({
      name: c.name,
      files: c.files,
      bytes: c.bytes,
      mb: Math.round((c.bytes / 1048576) * 10) / 10,
    }))
    .sort((a, b) => b.bytes - a.bytes)
  return {
    name: path.basename(dir),
    files,
    bytes,
    mb: Math.round((bytes / 1048576) * 10) / 10,
    truncated,
    largestFile: largestFile
      ? { name: largestFile.name, bytes: largestFile.bytes, mb: Math.round((largestFile.bytes / 1048576) * 10) / 10 }
      : null,
    largestChild: children[0] || null,
  }
}

/** 扫描插件根目录，返回超过阈值的目录（按字节降序），最多 maxResults 个。 */
export async function scanFatPluginDirs(pluginsRoot, { thresholdMB = 200, maxResults = 5 } = {}) {
  let entries
  try {
    entries = await fs.promises.readdir(pluginsRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const threshold = Math.max(1, Number(thresholdMB) || 200) * 1048576
  const flagged = []
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue
    const m = await measurePluginDir(path.join(pluginsRoot, e.name))
    if (m.bytes >= threshold) flagged.push(m)
  }
  flagged.sort((a, b) => b.bytes - a.bytes)
  return flagged.slice(0, Math.max(1, Number(maxResults) || 5))
}
