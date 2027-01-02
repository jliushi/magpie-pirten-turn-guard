import { existsSync } from 'node:fs'
import path from 'node:path'
import { threadId } from './successor.mjs'

const supported = "(model_provider='magpie' OR (model_provider='openai' AND " +
  "originator IN ('Codex Desktop','codex_work_desktop','pirten_guard')))"

// Magpie runs hooks in Bun. Keep the database read-only and close the
// connection between passes so Codex can checkpoint or replace it.
export async function indexedThreads(home, since, childrenOnly = false, archive) {
  const file = path.join(home, 'state_5.sqlite')
  if (!existsSync(file)) return []
  const {Database} = await import('bun:sqlite')
  const db = new Database(file, {readonly: true})
  try {
    if (childrenOnly) {
      return db.query("SELECT id, source FROM threads WHERE archived=0 AND thread_source='subagent' AND " + supported).all()
    }
    // This per-connection read window avoids copying the same index pages on
    // every pass. SQLite falls back to ordinary reads outside the window.
    db.exec('PRAGMA mmap_size=67108864')
    let liveOnly = false
    if (archive) {
      // Compare all archived IDs and update times using the covering index.
      // Read the inventory and the live rows from the same SQLite snapshot.
      db.exec('BEGIN')
      archive.seen = db.query("SELECT group_concat(id || ':' || ifnull(updated_at_ms,'')) AS version " +
        'FROM threads WHERE archived=1').get().version
      liveOnly = archive.seen === archive.complete
      if (!liveOnly) archive.complete = undefined
    }
    const rows = db.query("SELECT id, rollout_path, archived, updated_at_ms, source, thread_source, originator FROM threads " +
      "WHERE " + (liveOnly ? 'archived=0 AND ' : '') + supported +
      " AND (thread_source='subagent' OR source LIKE '%\"thread_spawn\"%' OR " +
      "(archived=0 AND updated_at_ms>=? AND source IN ('cli','vscode'))) ORDER BY updated_at_ms").all(since)
    if (archive) db.exec('COMMIT')
    return rows
  } finally {
    db.close()
  }
}

// Include only user conversations. The rollout is authoritative for the last
// turn and provider. The index limits how many files a quiet guard touches.
export async function recentCodexThreads(home, since, changed = []) {
  const file = path.join(home, 'state_5.sqlite')
  if (!existsSync(file)) return
  const {Database} = await import('bun:sqlite')
  const db = new Database(file, {readonly: true})
  try {
    const columns = 'SELECT id, rollout_path, model, model_provider, source, originator, thread_source FROM threads '
    const ordinary = "WHERE archived=0 AND source IN ('cli','vscode','exec') AND (thread_source IS NULL OR thread_source='user') AND "
    const rows = db.query(columns + ordinary + 'updated_at_ms>=? ORDER BY updated_at_ms').all(since)
    if (changed.length) {
      const lookup = db.query(columns + ordinary + 'id=? AND updated_at_ms<?')
      for (const id of changed) {
        const row = lookup.get(id, since)
        if (row) rows.push(row)
      }
    }
    return rows
  } finally { db.close() }
}

// App Server owns every write. Its thread/read response does not expose
// all sidebar flags, so read the source row again just before archiving.
export async function archiveRow(home, id) {
  if (!threadId.test(id)) return
  const {Database} = await import('bun:sqlite')
  const db = new Database(path.join(home, 'state_5.sqlite'), {readonly: true})
  try {
    return db.query('SELECT id,cwd,rollout_path,archived,is_pinned,thread_section_id,thread_source,source,originator ' +
      'FROM threads WHERE id=?').get(id)
  } finally { db.close() }
}

function object(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}

export function parentOf(row) {
  const parent = object(row.source)?.subagent?.thread_spawn?.parent_thread_id
  if (threadId.test(parent) && parent !== row.id) return parent
}

// The gateway's usage row names the root. Capture only IDs in the request
// hook, before a fast child can finish ahead of its parent's spawn event.
const recent = new Map()
export function observeChild(body, ctx, now = Date.now()) {
  for (const raw of [body?.client_metadata, body?.metadata]) {
    const client = object(raw)
    const turn = object(client?.['x-codex-turn-metadata'])
    const thread = turn?.thread_id || client?.thread_id
    const root = turn?.session_id || client?.session_id || ctx.session || body?.prompt_cache_key
    if (!threadId.test(thread) || !threadId.test(root) || root === thread || (ctx.session && ctx.session !== root)) continue
    recent.delete(thread)
    const item = {root, at: now, kind: ctx.kind, turn: turn?.turn_id || client?.turn_id}
    if (ctx.state) ctx.state.guardChild = item
    recent.set(thread, item)
    if (recent.size > 512) recent.delete(recent.keys().next().value)
    return true
  }
  return false
}

export function recentChildren(request) {
  const ids = []
  for (const [thread, {root, at}] of recent) {
    if (root === request.id && at >= request.startedAt - 10_000 && at <= request.ended + 1000) ids.push(thread)
  }
  return ids
}

// Some client requests only carry the child identity inside the turn
// metadata (e.g. compaction). Require a unique child AND turn before
// considering this fallback for an otherwise unmatched gateway row.
export function childHint(request) {
  const matches = []
  for (const [thread, item] of recent) {
    if (item.root !== request.id || !threadId.test(item.turn) || Math.abs(item.at - request.startedAt) > 2000) continue
    if (request.child) {
      if (item.kind !== 'collab_spawn' || !(Math.abs(item.failedAt - request.ended) <= 2000)) continue
    } else if (request.compact ? item.kind !== 'compact' : item.kind) continue
    matches.push({thread, turn: item.turn})
  }
  if (matches.length === 1) return matches[0]
}
