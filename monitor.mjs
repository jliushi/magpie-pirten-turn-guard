import { open, rename, unlink, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { acceptUsage, historyMs, newIndex, summarize, updateIndex } from './quality.mjs'

const page = fileURLToPath(new URL('./page/', import.meta.url))
const maxSessions = 80

// The Magpie desktop page can load its own static scripts, but cannot fetch
// files or call external services. Publish only the small, typed view model.
export async function publish(snapshot, dir = page) {
  const tmp = path.join(dir, 'session-data.' + process.pid + '.' + Date.now() + '.tmp')
  const data = JSON.stringify(snapshot).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
  try {
    await writeFile(tmp, 'window.showSessionData(' + data + ')\n', {flag:'wx', mode:0o600})
    await rename(tmp, path.join(dir, 'session-data.js'))
  } catch (error) {
    if (error.code !== 'EEXIST') await unlink(tmp).catch(() => {})
    throw error
  }
}

export function notify(title, text) {
  if (process.platform !== 'win32') return
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$icon = New-Object System.Windows.Forms.NotifyIcon',
    '$icon.Icon = [System.Drawing.SystemIcons]::Information',
    '$icon.Visible = $true',
    'try { $icon.ShowBalloonTip(6000, $env:GUARD_TITLE, $env:GUARD_TEXT, [System.Windows.Forms.ToolTipIcon]::Info)',
    'Start-Sleep -Seconds 7 } finally { $icon.Dispose() }'
  ].join('\n')
  const child = spawn(exe, ['-NoProfile','-NonInteractive','-Command',script],
    { windowsHide:true, stdio:'ignore', env:{...process.env, GUARD_TITLE:title, GUARD_TEXT:text} })
  child.on('error', () => console.warn('[pirten-handoff] notification-unavailable'))
  child.unref()
}

export function reminder(row) {
  if (row.state === 'near') return '已收到 ' + row.replies + ' 次回复，请及时核对剩余任务和交接进度。'
  if (row.state === 'limited') return '供应商限流，请等额度恢复后继续原会话。'
  if (row.state === 'interrupted') return '会话中断，请在原会话核对最后一步，再继续工作。'
  if (row.state === 'missing') return row.gaps.join('，') + '。有后续需求时请在原会话继续。'
  if (row.state === 'working' && row.replies && !row.tools) return '未检测到工具定义，请检查 Codex CLI 的工具设置。'
}

export function createMonitor(home, providers, send = notify) {
  const groups = new Map()
  const indexes = new Map()
  const dirty = new Set()
  const background = new Map()
  const pendingMemory = new Map()
  const views = new Map()
  const notified = new Map()
  let changed = true

  function recordBackground(entry, live) {
    const { provider, kind, time } = entry
    const key = provider + '/' + kind
    const item = background.get(key) || { provider, kind, time, count:0 }
    item.time = Math.max(item.time, time)
    item.count++
    background.set(key, item)
    changed = true
    if (live && kind === 'memory_consolidation' && !notified.has(key)) {
      notified.set(key, time)
      send('Pirten百轮守护 · ' + provider, '检测到后台记忆请求，请在 Magpie 的 Codex 记忆设置中选择其他模型。')
    }
  }

  function add(row, now, live = true) {
    const entry = acceptUsage(row, providers, now)
    if (!entry) return
    const {id, provider, kind, time} = entry
    if (kind) {
      if (entry.status !== 200) return
      // Titles use a separate ID and never cause alerts. Memory work can use
      // a different provider from its parent, so check the actual CLI file.
      if (kind === 'thread_title') recordBackground(entry, false)
      else pendingMemory.set(entry.key || id + time, {entry, live})
      return
    }
    const key = provider + '/' + id
    const group = groups.get(key) || { id, rows:new Map() }
    const identity = entry.key || time + '/' + entry.status
    if (group.rows.has(identity)) return
    group.rows.set(identity, entry)
    group.time = Math.max(group.time || 0, time)
    group.live ||= live && now - time < 60000
    group.retries = 0
    groups.set(key, group)
    dirty.add(key)
  }

  async function seed(file, now, endOffset) {
    // Read a bounded tail once. Never feed old rows to the terminal launcher.
    const handle = await open(file, 'r')
    try {
      let buffer = Buffer.alloc(0)
      const size = endOffset ?? (await handle.stat()).size
      if (!size) return
      const start = Math.max(0, size - 16 * 1024 * 1024)
      for await (const chunk of handle.createReadStream({start, end:size-1, autoClose:false})) {
        // The ordinary writer terminates each record with LF.
        buffer = Buffer.concat([buffer, chunk])
        const boundary = buffer.lastIndexOf(10) + 1
        for (const line of buffer.subarray(0,boundary).toString('utf8').split('\n')) {
          if (!line.includes('"codex"')) continue
          try { add(JSON.parse(line), now, false) } catch { /* partial first line */ }
        }
        buffer = buffer.subarray(boundary)
      }
    } finally {
      await handle.close()
    }
  }
  async function refresh(now) {
    if (!dirty.size && !changed && !pendingMemory.size) return
    for (const [key, {entry,live}] of pendingMemory) {
      pendingMemory.delete(key)
      const id = entry.id
      try {
        if (!indexes.has(id)) indexes.set(id, await updateIndex(home, newIndex(id)))
        if (indexes.get(id).cli) recordBackground(entry, live)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    const recent = [...groups].sort((a,b) => b[1].time - a[1].time)
    for (const [key] of recent.slice(maxSessions)) {
      groups.delete(key)
      views.delete(key)
      dirty.delete(key)
      notified.delete(key)
      changed = true
    }
    for (const key of [...dirty]) {
      const group = groups.get(key)
      dirty.delete(key)
      const {id} = group
      let index
      try {
        index = await updateIndex(home, indexes.get(id) || newIndex(id))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (index) indexes.set(id, index)
      if (!index?.cli) {
        if (index?.cli !== false && group.live && ++group.retries < 5) dirty.add(key)
        continue
      }
      const entries = [...group.rows.values()].sort((a,b) => a.time - b.time)
      const view = summarize(index, entries)
      if (JSON.stringify(views.get(key)) !== JSON.stringify(view)) {
        views.set(key, view)
        changed = true
      }
      // File writes can arrive after the gateway event, particularly the final task_complete.
      if (group.live && ['waiting','working'].includes(view.state) && ++group.retries < 20) dirty.add(key)
      const message = reminder(view)
      const retrying = ['interrupted','limited'].includes(view.state) && now - view.time <= 10000
      if (group.live && message && !retrying) {
        const prior = notified.get(key)
        if (!prior || prior.state !== view.state || now - prior.time > 600000) {
          send('Pirten百轮守护 · ' + view.provider + ' · ' + id.slice(0,13), message)
          notified.set(key, {state:view.state, time:now})
        }
      }
      if (group.live && retrying) dirty.add(key)
      if (!dirty.has(key)) group.live = false
    }
    if (!changed) return
    changed = false
    const ids = new Set([...groups.values()].map(g => g.id))
    for (const id of indexes.keys()) if (!ids.has(id)) indexes.delete(id)
    return { time:now, providers:[...providers],
      sessions:[...views.values()].filter(x => x.time > now - historyMs).sort((a,b) => b.time - a.time),
      background:[...background.values()].filter(x => x.time > now - historyMs) }
  }
  return { add, seed, refresh }
}
