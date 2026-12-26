import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'

const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const callLimitError = /(?:本会话累计调用已达\s*100\s*次|当前会话已达\s*100\s*轮)上限[，,]\s*请新开会话继续/
const contextLimitError = /当前会话上下文已接近\s*250\s*K\s*上限[，,]\s*请直接新开一个会话继续/i
const handoffTag = /^【Pirten 自动接续 ([0-9a-f-]+)】/
// Older releases sent a separate branch question before the handoff.
const legacyBranchPrompt = '查询当前git分支'
const seconds = 1000

export function isLocalCodexUsage(row) {
  return row?.agent === 'codex' && sessionId.test(row.session) &&
    (!row.client_ip || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.client_ip)) &&
    (!row.native_session || row.native_session === row.session)
}

export function isCli(meta, id) {
  return meta?.id === id && meta.source === 'cli' && meta.originator === 'codex-tui' &&
    meta.model_provider === 'magpie' && (!meta.thread_source || meta.thread_source === 'user')
}

export function selectedProviders(options) {
  const ids = Array.isArray(options?.providers) ? options.providers : [options?.provider]
  return new Set(ids.filter(id => typeof id === 'string' && /^[a-z0-9][\w.-]*$/i.test(id)))
}

export function isModelRoute(model) {
  return typeof model === 'string' && /^[\w.-]+(?:\/[\w.-]+)+$/.test(model)
}

// Match the supplier that served the request and keep the model Codex asked for.
export function candidate(row, now, provider) {
  if (!provider || row?.kind || !isLocalCodexUsage(row) || row.provider !== provider ||
      row.status !== 400 || row.upstream_status !== 400 || row.ep !== '/v1/responses') return
  const model = row.req || (row.model && provider + '/' + row.model)
  if (!isModelRoute(model)) return
  const ended = Date.parse(row.t) + Number(row.ms)
  if (!Number.isFinite(ended) || Math.abs(now - ended) > 60 * seconds) return
  return { id: row.session, provider, model, ended }
}

// Codex CLI uses the local date at thread creation, also encoded in its UUIDv7.
export async function findRollout(home, id) {
  if (!sessionId.test(id)) return
  const created = new Date(parseInt(id.replaceAll('-', '').slice(0, 12), 16))
  const date = [created.getFullYear(), created.getMonth() + 1, created.getDate()]
    .map(n => String(n).padStart(2, '0'))
  const folder = path.join(home, 'sessions', ...date)
  const names = await readdir(folder)
  const file = names.find(name => name.startsWith('rollout-') && name.endsWith('-' + id + '.jsonl'))
  if (file) return path.join(folder, file)
}

function messageText(item) {
  return item.content.filter(part => ['input_text', 'output_text', 'text'].includes(part.type))
    .map(part => part.text).join('\n').trim()
}

// Codex supplies fresh project instructions and environment for the new thread.
// Filter individual parts so a real request in the same record survives.
function userText(item) {
  const context = /^(?:# AGENTS\.md instructions for |<environment_context>|<turn_aborted>|<subagent_notification>)/
  return messageText({ content: item.content.filter(part => !context.test(part.text?.trimStart() || '')) })
}

function clip(text, max, line) {
  if (text.length <= max) return text
  return text.slice(0, max / 2) + '\n…中间内容见原记录第 ' + line + ' 行…\n' + text.slice(-max / 2)
}

// A complete copy in the receiving session's existing tool result can be used
// for the next handoff. Keep only its digest in the duplicate-launch guard.
function recordedBrief(item, source) {
  if (!['custom_tool_call_output', 'function_call_output'].includes(item.type)) return
  const text = Array.isArray(item.output) ? messageText({content: item.output}) : item.output
  if (typeof text !== 'string') return
  const output = text.replaceAll('\r\n', '\n')
  const start = output.indexOf('{\n  "source": "' + source + '"')
  if (start < 0) return
  const end = output.indexOf('\n}', start)
  if (end < 0) return
  const body = output.slice(start, end + 2)
  try {
    const brief = JSON.parse(body)
    if (brief.source === source && Array.isArray(brief.user) && Array.isArray(brief.progress)) return body
  } catch {
    // A truncated tool result may be followed by a complete second read.
    return
  }
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

async function previousBrief(home, id, cwd, reader, recorded) {
  if (!sessionId.test(id)) return
  const folder = path.join(home, 'pirten-handoff', id)
  let body
  try {
    body = await readFile(path.join(folder, 'brief.json'), 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT' || !recorded) throw error
    const receipt = JSON.parse(await readFile(path.join(folder, 'launch.lock'), 'utf8'))
    if (receipt.reader !== reader || receipt.digest !== digest(recorded)) return
    body = recorded
  }
  const prior = JSON.parse(body)
  if (prior.source === id && prior.cwd === cwd) return prior
}

// Never remove the brief just because a tab opened or the prompt was submitted.
// Wait for both the complete read and a subsequent model response in this thread.
export async function cleanupReadBrief(home, reader) {
  const file = await findRollout(home, reader)
  if (!file) return 'waiting'
  let meta, parent, recorded
  let first = true
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
  for await (const raw of lines) {
    if (!raw.trim()) continue
    let record
    try { record = JSON.parse(raw) } catch { return 'waiting' }
    const p = record.payload
    if (record.type === 'session_meta') {
      meta = p
      if (!isCli(meta, reader)) return 'unrelated'
    }
    if (recorded && record.type === 'token_usage_record') {
      const folder = path.join(home, 'pirten-handoff', parent)
      const saved = path.join(folder, 'brief.json')
      const lock = path.join(folder, 'launch.lock')
      const brief = JSON.parse(recorded)
      if (brief.source !== parent || brief.cwd !== meta.cwd) return 'unrelated'
      try {
        if (!(await lstat(path.dirname(folder))).isDirectory() || !(await lstat(folder)).isDirectory() ||
            !(await lstat(lock)).isFile() || !(await lstat(saved)).isFile()) return 'unrelated'
        if ((await readFile(saved, 'utf8')).trim() !== recorded) return 'waiting'
        await writeFile(lock, JSON.stringify({reader, digest: digest(recorded)}))
        await unlink(saved)
      } catch (error) {
        if (error.code === 'ENOENT') return 'absent'
        throw error
      }
      return 'removed'
    }
    if (record.type !== 'response_item') continue
    if (!parent && p.type === 'message' && p.role === 'user') {
      const text = userText(p)
      if (!text && !p.content.some(part => part.type === 'input_image')) continue
      if (first && text === legacyBranchPrompt) {
        first = false
        continue
      }
      parent = text.match(handoffTag)?.[1]
      if (!meta || !sessionId.test(parent) || parent === reader) return 'unrelated'
    }
    if (parent && !recorded) recorded = recordedBrief(p, parent)
  }
  return 'waiting'
}

// Read public dialogue only. Tool output, reasoning and system prompts stay in the original log.
export async function readHandoff(home, file, request) {
  const version = await stat(file)
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
  let meta, turn, started, end, parent, recorded, line = 0
  const user = [], progress = [], files = new Set()
  let lastTool
  for await (const raw of lines) {
    line++
    if (!raw.trim()) continue
    const record = JSON.parse(raw)
    const p = record.payload
    if (record.type === 'session_meta') {
      meta = p
      if (!isCli(meta, request.id)) return
    }
    if (record.type === 'turn_context') turn = p
    if (record.type === 'event_msg') {
      if (p.type === 'task_started') started = p.turn_id
      if (p.type === 'turn_aborted' && (!p.turn_id || p.turn_id === started)) started = undefined
    }
    end = record.type === 'event_msg' && p.type === 'task_complete' ? record : undefined
    if (record.type !== 'response_item') continue
    if (parent && !recorded) recorded = recordedBrief(p, parent)
    if (p.type === 'message' && p.role === 'user') {
      const text = userText(p)
      const match = text.match(handoffTag)
      // Only discard the branch check when the following message proves
      // this is one of our handoffs. A standalone branch question is real work.
      const prefixed = user.length === 1 && user[0].text === legacyBranchPrompt && !user[0].images
      if (match && !parent && (!user.length || prefixed)) {
        if (prefixed) {
          user.length = 0
          progress.length = 0
          files.clear()
          lastTool = undefined
        }
        parent = match[1]
        continue
      }
      const images = p.content.some(part => part.type === 'input_image')
      if (text || images) user.push({ line, text: clip(text, 16000, line), images })
    }
    if (p.type === 'message' && p.role === 'assistant' && ['commentary', 'final_answer'].includes(p.phase)) {
      progress.push({ line, text: clip(messageText(p), 2000, line) })
    }
    if (['custom_tool_call', 'function_call'].includes(p.type)) {
      lastTool = { name: p.name, line, resultLine: null, id: p.call_id }
      // These are paths mentioned in edits, not a claim that a patch succeeded.
      const input = typeof p.input === 'string' ? p.input : ''
      for (const match of input.matchAll(/^\*\*\* (?:Add|Delete|Update) File: (.{1,320})$/gm)) {
        files.add(match[1])
      }
    }
    if (lastTool && p.call_id === lastTool.id && p.type.endsWith('_output')) lastTool.resultLine = line
  }
  const error = end?.payload.error?.message || ''
  if (!meta || !turn || !started || !end || started !== end.payload.turn_id ||
      turn.turn_id !== started || turn.model !== request.model ||
      !(callLimitError.test(error) || contextLimitError.test(error)) ||
      !Number.isFinite(Date.parse(end.timestamp)) ||
      Math.abs(Date.parse(end.timestamp) - request.ended) > 10 * seconds) return

  const cwd = turn.cwd || meta.cwd
  const prior = parent && await previousBrief(home, parent, cwd, meta.id, recorded)
  if (parent && !prior) return
  if (prior) {
    user.unshift(...prior.user)
    progress.unshift(...prior.progress)
    for (const name of prior.files) files.add(name)
  }
  if (!user.length) return
  for (const item of [...user, ...progress]) item.source ??= meta.id
  const brief = {
    source: meta.id, cwd, rollout: file, parent, stoppedAt: end.timestamp,
    user: user.length > 24 ? [user[0], ...user.slice(-23)] : user,
    omittedMessages: (prior?.omittedMessages || 0) + Math.max(0, user.length - 24),
    progress: progress.slice(-12), files: [...files].slice(0, 80), lastTool
  }
  return { brief, turn, version }
}

export function promptFor(id, briefFile) {
  return '【Pirten 自动接续 ' + id + '】请用 UTF-8 读取「' + briefFile +
    '」，核对工作区、分支和最后操作结果，按 user 中的要求和最新修正继续。' +
    '保留已有修改，遵守原授权，避免重复提交、发送或部署。已完成则直接报告。'
}
