import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'

const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
export const handoffTag = /^【Pirten 自动接续 ([0-9a-f-]+)】/
// Also recognize this optional opening question in older handoff chains.
export const branchPrompt = '查询当前git分支'
const seconds = 1000

export function isLocalCodexUsage(row, {includeGuard = false} = {}) {
  return (row?.agent === 'codex' || (includeGuard && row?.agent === 'pirten_guard')) && sessionId.test(row.session) &&
    (!row.client_ip || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.client_ip)) &&
    (!row.native_session || row.native_session === row.session)
}

export function isCli(meta, id) {
  return meta?.id === id && meta.source === 'cli' && meta.originator === 'codex-tui' &&
    meta.model_provider === 'magpie' && (!meta.thread_source || meta.thread_source === 'user')
}

// The window a thread belongs to. 'successor' marks a thread this plugin
// prepared; its recorded surface says which window opens it.
export function sessionSurface(meta, id) {
  if (meta?.id !== id || meta.model_provider !== 'magpie' ||
      (meta.thread_source && meta.thread_source !== 'user')) return
  if (meta.source === 'cli' && meta.originator === 'codex-tui') return 'cli'
  if (meta.source !== 'vscode') return
  if (meta.originator === 'codex-tui') return 'shared'
  if (meta.originator === 'Codex Desktop' || meta.originator === 'codex_work_desktop') return 'desktop'
  if (meta.originator === 'pirten_guard') return 'successor'
}

export const surfaceFile = (home, thread) => path.join(home, 'pirten-handoff', 'successors', thread + '.json')

export async function threadSurface(home, meta, id) {
  const surface = sessionSurface(meta, id)
  if (surface !== 'successor') return surface
  try {
    const saved = JSON.parse(await readFile(surfaceFile(home, id), 'utf8'))
    if (['cli', 'shared', 'desktop'].includes(saved.surface)) return saved.surface
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
}

export function selectedProviders(options) {
  const ids = Array.isArray(options?.providers) ? options.providers : [options?.provider]
  return new Set(ids.filter(id => typeof id === 'string' && /^[a-z0-9][\w.-]*$/i.test(id)))
}

export function isModelRoute(model) {
  return typeof model === 'string' && /^[\w.-]+(?:\/[\w.-]+)+$/.test(model)
}

function isLimitError(text) {
  return /(?:累计调用已达|当前会话已达)\s*100\s*(?:次|轮)上限|上下文已接近\s*250\s*K\s*上限/i.test(text || '')
}

// Match the supplier that served the request and keep the model Codex asked for.
export function candidate(row, now, provider, includeGuard = false) {
  if (!provider || row?.kind || row?.err_type === 'agent_canceled' || !isLocalCodexUsage(row, {includeGuard}) || row.provider !== provider ||
      row.status !== 400 || row.upstream_status !== 400 || (row.ep || '').split(' → ')[0] !== '/v1/responses') return
  const model = row.req || (row.model && provider + '/' + row.model)
  if (!isModelRoute(model)) return
  const startedAt = Date.parse(row.t)
  const ended = startedAt + Number(row.ms)
  if (!Number.isFinite(ended) || ended < startedAt || Math.abs(now - ended) > 60 * seconds) return
  return { id: row.session, provider, model, startedAt, ended, limit: isLimitError(row.err),
    ...(row.agent === 'pirten_guard' && {background: true}) }
}

// Codex CLI uses the local date at thread creation, also encoded in its UUIDv7.
export async function findRollout(home, id) {
  if (!sessionId.test(id)) return
  const created = new Date(parseInt(id.replaceAll('-', '').slice(0, 12), 16))
  const date = [created.getFullYear(), created.getMonth() + 1, created.getDate()]
    .map(n => String(n).padStart(2, '0'))
  const folder = path.join(home, 'sessions', ...date)
  let names
  try { names = await readdir(folder) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  const file = names.find(name => name.startsWith('rollout-') && name.endsWith('-' + id + '.jsonl'))
  if (file) return path.join(folder, file)
}

function messageText(item) {
  return item.content.filter(part => ['input_text', 'output_text', 'text'].includes(part.type))
    .map(part => part.text).join('\n').trim()
}

// Codex supplies fresh project instructions and environment for the new thread.
// Filter individual parts so a real request in the same record survives.
const context = /^(?:# AGENTS\.md instructions(?: for |\s*<INSTRUCTIONS>)|<environment_context>|<turn_aborted>|<subagent_notification>|<external_browser_tabs)/
export function userText(item) {
  return messageText({ content: item.content.filter(part => !context.test(part.text?.trimStart() || '')) })
}

function clip(text, max) {
  if (text.length <= max) return text
  // Never cut a surrogate pair in half.
  let head = max / 2, tail = text.length - max / 2
  if (/[\uD800-\uDBFF]/.test(text[head - 1])) head--
  if (/[\uDC00-\uDFFF]/.test(text[tail])) tail++
  return text.slice(0, head) + '\n…中间内容已省略…\n' + text.slice(tail)
}

// Codex can write settings bookkeeping right after the failed turn. It is not activity.
const bookkeeping = new Set(['thread_settings_applied', 'token_count', 'thread_name_updated'])
// The idle review this plugin sends is not a requirement of the user's.
const idleReviewPrompt = /^review [0-9a-f]{40}(?:[0-9a-f]{24})?，仓库「/
// Windows paths compare without case.
const samePath = (a, b) => process.platform === 'win32'
  ? path.resolve(a || '').toLowerCase() === path.resolve(b || '').toLowerCase()
  : a === b

// A complete copy in the receiving session's existing tool result can be used
// for the next handoff. Keep only its digest in the duplicate-launch guard.
function briefBody(text, source) {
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

// exec can return the entire result object as one text part, with the file
// inside its escaped output field. Keep the original bytes for the receipt.
function collectBriefs(item, source, copies) {
  if (!['custom_tool_call_output', 'function_call_output'].includes(item.type)) return
  const parts = Array.isArray(item.output) ? item.output : [{type: 'text', text: item.output}]
  const lines = []
  for (const part of parts) {
    if (!['input_text', 'output_text', 'text'].includes(part?.type)) continue
    let text = part.text
    if (typeof text !== 'string') continue
    if ((text.trimStart().startsWith('{') && text.includes('"output"')) ||
        (text.trimStart().startsWith('[') && text.includes(source))) {
      try {
        const result = JSON.parse(text)
        if (typeof result.output === 'string') text = result.output
        // Parallel exec results are also printed as [exitCode, stdout, sessionId].
        if (Array.isArray(result) && result.length === 3 && result[0] === 0 &&
            typeof result[1] === 'string' && result[2] === null) text = result[1]
      } catch { /* A normal tool result can also have text after the JSON. */ }
    }
    lines.push(text)
  }
  const text = lines.join('\n')
  if (!text.includes(source)) return
  const body = briefBody(text, source)
  if (body) copies.add(body)
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

// The same source may hit the limit in multiple turns. The receiving thread
// keeps the key of its own immutable snapshot, even after a later handoff.
export function handoffFolder(home, source, key) {
  if (!sessionId.test(source) || (key !== undefined && !/^[a-f0-9]{24}$/.test(key))) throw new Error('bad-handoff')
  return path.join(home, 'pirten-handoff', key ? source + '.' + key : source)
}

export async function turnKey(home, source, turn) {
  // An upgrade must recognize a thread the old host already prepared.
  try {
    const prior = JSON.parse(await readFile(path.join(handoffFolder(home, source), 'successor.json'), 'utf8'))
    if (prior.turn === turn && sessionId.test(prior.thread)) return
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return digest(turn).slice(0, 24)
}

async function readerFolder(home, source, reader) {
  try {
    const link = JSON.parse(await readFile(surfaceFile(home, reader), 'utf8'))
    if (link.key !== undefined && link.source !== source) throw new Error('bad-handoff')
    return handoffFolder(home, source, link.key)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return handoffFolder(home, source)
  }
}

async function previousBrief(home, id, cwd, reader, recorded) {
  if (!sessionId.test(id)) return
  const folder = await readerFolder(home, id, reader)
  let body
  try {
    body = await readFile(path.join(folder, 'brief.json'), 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (!recorded.size) return
    let receipt
    try { receipt = JSON.parse(await readFile(path.join(folder, 'launch.lock'), 'utf8')) } catch (failure) {
      if (failure.code === 'ENOENT' || failure instanceof SyntaxError) return
      throw failure
    }
    if (receipt.reader !== reader) return
    body = [...recorded].find(copy => digest(copy) === receipt.digest)
    if (!body) return
  }
  const prior = JSON.parse(body)
  if (prior.source === id && samePath(prior.cwd, cwd)) return prior
}

// Never remove the brief just because a tab opened or the prompt was submitted.
// Wait for both the complete read and a subsequent model response in this thread.
export async function cleanupReadBrief(home, reader) {
  const file = await findRollout(home, reader)
  if (!file) return 'waiting'
  let meta, parent
  const recorded = new Set()
  let first = true
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
  for await (const raw of lines) {
    if (!raw.trim()) continue
    let record
    try { record = JSON.parse(raw) } catch { return 'waiting' }
    const p = record.payload
    if (record.type === 'session_meta') {
      meta = p
      if (!sessionSurface(meta, reader)) return 'unrelated'
    }
    if (recorded.size && record.type === 'token_usage_record') {
      const folder = await readerFolder(home, parent, reader)
      const saved = path.join(folder, 'brief.json')
      const lock = path.join(folder, 'launch.lock')
      try {
        if (!(await lstat(path.dirname(folder))).isDirectory() || !(await lstat(folder)).isDirectory() ||
            !(await lstat(lock)).isFile() || !(await lstat(saved)).isFile()) return 'unrelated'
        const body = (await readFile(saved, 'utf8')).trim()
        if (!recorded.has(body)) {
          recorded.clear()
          continue
        }
        if (!samePath(JSON.parse(body).cwd, meta.cwd)) return 'unrelated'
        await writeFile(lock, JSON.stringify({reader, digest: digest(body)}))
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
      if (first && text === branchPrompt) {
        first = false
        continue
      }
      parent = text.match(handoffTag)?.[1]
      if (!meta || !sessionId.test(parent) || parent === reader) return 'unrelated'
    }
    if (parent) collectBriefs(p, parent, recorded)
  }
  return 'waiting'
}

// Read public dialogue only. Tool output, reasoning and system prompts stay in the original log.
export async function readHandoff(home, file, request) {
  const version = await stat(file)
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
  let meta, surface, turn, started, turnStart, end, parent, line = 0, replies = 0
  const recorded = new Set()
  const user = [], progress = [], proposed = new Set()
  let changedFiles, applied, advanced = false
  let lastTool, lastCommand, idleReview = false
  function matchesFailure() {
    const at = Date.parse(end?.timestamp)
    return Boolean(meta && started && end?.payload.error && started === end.payload.turn_id &&
      turn?.turn_id === started && turn.model === request.model && turnStart <= request.ended &&
      at >= (request.startedAt ?? request.ended - 10 * seconds) && Math.abs(at - request.ended) <= 10 * seconds)
  }
  for await (const raw of lines) {
    line++
    if (!raw.trim()) continue
    let record
    // Codex may still be writing the last line.
    try { record = JSON.parse(raw) } catch { continue }
    const p = record.payload
    // Correlate the gateway error with its own completed turn. A later message
    // belongs to the next turn and must never enter the earlier brief.
    if (end && request.queue !== false && matchesFailure()) {
      const lateExit = record.type === 'event_msg' && p.type === 'item_completed' &&
        p.item?.type === 'CommandExecution' && p.turn_id === started && Number.isInteger(p.item.exit_code)
      if (!lateExit && !(record.type === 'event_msg' && bookkeeping.has(p.type))) {
        advanced = true
        break
      }
    }
    if (record.type === 'session_meta') {
      meta = p
      surface = await threadSurface(home, meta, request.id)
      if (!surface) return
    }
    if (record.type === 'turn_context') turn = p
    if (record.type === 'event_msg' && p.type === 'thread_settings_applied' && p.thread_id === request.id) {
      applied = p.thread_settings
    }
    if (parent && record.type === 'token_usage_record') replies++
    if (record.type === 'event_msg') {
      if (p.type === 'task_started') {
        started = p.turn_id
        turnStart = Date.parse(record.timestamp)
      }
      if (p.type === 'turn_aborted' && (!p.turn_id || p.turn_id === started)) started = undefined
      // A completed tool can wrap a failed command. Keep the exit code from
      // the command event, without copying the command or its output.
      if (p.type === 'item_completed' && p.item?.type === 'CommandExecution' &&
          p.turn_id === started && Number.isInteger(p.item.exit_code)) {
        lastCommand = { exitCode: p.item.exit_code, at: record.timestamp }
        // An outstanding command can exit after task_complete. Only the
        // very same turn may append this bookkeeping without cancelling.
        if (end && end.payload.turn_id === p.turn_id) continue
      }
      if (p.type === 'item_completed' && p.item?.type === 'FileChange') {
        changedFiles ??= new Set()
        if (p.item.status === 'completed') {
          for (const [name, change] of Object.entries(p.item.changes || {})) {
            changedFiles.add(name)
            if (typeof change?.move_path === 'string' && change.move_path) changedFiles.add(change.move_path)
          }
        }
      }
    }
    if (record.type === 'event_msg' && bookkeeping.has(p.type)) continue
    end = record.type === 'event_msg' && p.type === 'task_complete' ? record : undefined
    if (record.type !== 'response_item') continue
    if (parent) collectBriefs(p, parent, recorded)
    if (p.type === 'message' && p.role === 'user') {
      const text = userText(p)
      if (text) idleReview = idleReviewPrompt.test(text)
      const match = text.match(handoffTag)
      // Only discard the branch check when the following message proves
      // this is one of our handoffs. A standalone branch question is real work.
      const prefixed = user.length === 1 && user[0].text === branchPrompt && !user[0].images
      if (match && !parent && (!user.length || prefixed)) {
        if (prefixed) {
          user.length = 0
          progress.length = 0
          proposed.clear()
          changedFiles = undefined
          lastTool = undefined
          lastCommand = undefined
        }
        parent = match[1]
        continue
      }
      const images = p.content.some(part => part.type === 'input_image')
      if ((text && !idleReviewPrompt.test(text)) || images) user.push({ line, text: clip(text, 16000), images })
    }
    if (p.type === 'message' && p.role === 'assistant' && ['commentary', 'final_answer'].includes(p.phase)) {
      progress.push({ line, text: clip(messageText(p), 2000) })
    }
    if (['custom_tool_call', 'function_call'].includes(p.type)) {
      lastTool = { name: p.name, line, resultLine: null, id: p.call_id }
      // Older logs may have patch text but no structured FileChange events.
      const input = typeof p.input === 'string' ? p.input : ''
      for (const match of input.matchAll(/^\*\*\* (?:Add|Delete|Update) File: (.{1,320})$/gm)) {
        proposed.add(match[1])
      }
    }
    if (lastTool && p.call_id === lastTool.id && p.type.endsWith('_output')) lastTool.resultLine = line
  }
  // The gateway supplies the upstream status. Codex must independently record
  // a failed final turn. The supplier's message may be empty or absent.
  if (!matchesFailure()) return
  if (request.background && (meta.originator !== 'pirten_guard' || !parent || idleReview)) return

  const cwd = turn.cwd || meta.cwd
  // Only count replies after the handoff. The optional branch check precedes
  // it, and an automatic review is not a user taking over this chain.
  const limit = request.limit || isLimitError(end.payload.error.message)
  const earlyLimit = Boolean(parent) && !user.length && replies < 3 && !limit
  const files = changedFiles ?? proposed
  const prior = parent && await previousBrief(home, parent, cwd, meta.id, recorded)
  if (parent && !prior) return
  if (prior) {
    user.unshift(...prior.user.filter(item => !context.test(item.text?.trimStart() || '')))
    progress.unshift(...prior.progress)
    for (const name of prior.files) files.add(name)
  }
  if (!user.length) return
  for (const item of [...user, ...progress]) {
    item.source ??= meta.id
    if (typeof item.text === 'string') {
      item.text = item.text.replace(/pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g, '[已移除历史引用]')
    }
  }
  const brief = {
    source: meta.id, cwd, parent, stoppedAt: end.timestamp,
    user: user.length > 24 ? [user[0], ...user.slice(-23)] : user,
    omittedMessages: (prior?.omittedMessages || 0) + Math.max(0, user.length - 24),
    progress: progress.slice(-12), files: [...files].slice(0, 80), lastTool, lastCommand
  }
  // The service tier and active profile are recorded separately from turn_context.
  if (applied) turn = {...turn, applied}
  return { brief, turn, version, surface, earlyLimit, advanced }
}

export function promptFor(id, briefFile) {
  return '【Pirten 自动接续 ' + id + '】请用 UTF-8 读取「' + briefFile +
    '」。按 user 的要求和最新修正继续，用工作区文件及 Git 状态核对进度。' +
    '不要为接续读取或输出旧会话原始日志。' +
    '保留已有修改，遵守原授权，避免重复提交、发送或部署。已完成则直接报告。'
}
