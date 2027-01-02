// Only for an exclusive Windows writer. A child can request permission for
// one edit and one confirmation. Closing Magpie closes both permission gates.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { environment } from './successor.mjs'

async function visibleTitle(home, id) {
  const {Database} = await import('bun:sqlite')
  const db = new Database(path.join(home, 'state_5.sqlite'), {readonly: true})
  try {
    const row = db.query('SELECT title FROM threads WHERE id=? AND archived=0 AND NOT EXISTS ' +
      '(SELECT 1 FROM threads t WHERE t.id<>threads.id AND t.archived=0 AND t.title=threads.title)').get(id)
    if (row?.title?.trim() && row.title.length <= 240) return row.title
  } finally { db.close() }
}

export async function windowAction(home, {id, surface, model, owner}, file, text, authorize, signal) {
  if (process.platform !== 'win32' || !['desktop', 'cli'].includes(surface)) return 'unavailable'
  const job = {id, model, owner, file, text, bytes: (await stat(file)).size}
  const windows = process.env.SystemRoot || 'C:\\Windows'
  let binary, args
  if (surface === 'cli') {
    binary = path.join(windows, 'py.exe')
    args = ['-3', '-I', '-B', fileURLToPath(new URL('./same_tab.py', import.meta.url))]
  } else {
    job.title = await visibleTitle(home, id)
    if (!job.title) return 'unavailable'
    binary = path.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = await readFile(new URL('./xingchi-desktop.ps1', import.meta.url), 'utf8')
    args = ['-NoProfile', '-NonInteractive', '-Command', script]
  }
  if (!existsSync(binary) || signal?.aborted) return 'unavailable'
  const child = spawn(binary, args, {env: {...environment(home), PIRTEN_GUARD_COMPACT: '1'},
    windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore']})
  const exit = new Promise(resolve => {
    child.once('error', () => resolve(10))
    child.once('close', resolve)
  })
  const lines = createInterface({input: child.stdout})
  const cancel = () => child.stdin.end()
  signal?.addEventListener('abort', cancel, {once: true})
  const limit = setTimeout(() => child.kill(), 25_000)
  child.stdin.on('error', () => {})
  child.stdin.write(JSON.stringify(job) + '\n')
  let allowed = 0, pinned = owner
  try {
    for await (const line of lines) {
      const match = /^(ready|confirm) ([1-9]\d{0,14})$/.exec(line)
      if (!match || signal?.aborted || allowed >= 2 || match[1] !== (allowed ? 'confirm' : 'ready')) break
      const target = Number(match[2])
      if ((pinned && target !== pinned) || !await authorize(match[1], target) || signal?.aborted) break
      pinned = target
      allowed++
      child.stdin.write('ok\n')
    }
  } finally {
    cancel()
    await exit
    clearTimeout(limit)
    signal?.removeEventListener('abort', cancel)
  }
  const code = await exit
  if (code === 0 && allowed === 2) return 'submitted'
  if (allowed) return 'unconfirmed'
  return code === 10 ? 'unavailable' : 'busy'
}
