import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { findRollout, isCli, isLocalCodexUsage, isModelRoute } from './handoff.mjs'

export const historyMs = 7 * 86400000
const hiddenInput = /^(?:# AGENTS\.md instructions|【Pirten 自动接续 |Sent by Codex from task |<(?:environment_context|permissions instructions|turn_aborted|subagent_notification|collaboration_mode|send_user_message|send_user_message_async|codex_delegation|system_reminder|image name=))/i

function question(item) {
  return Array.isArray(item.content) && item.content.some(part => {
    const text = part?.text?.trim()
    return ['input_text', 'text'].includes(part?.type) && text && !hiddenInput.test(text)
  })
}

// Only keep counts, identifiers and phase markers. A user message or a tool result
// belongs to the supplier that actually replied to the next request.
export function recordEvent(index, event) {
  const p = event?.payload
  if (!p) return
  if (event.type === 'session_meta') {
    index.cli = isCli(p, index.id)
    index.project = path.basename(p.cwd || '').slice(0, 48)
  }
  if (!index.cli) return
  if (event.type === 'event_msg') {
    if (p.type === 'task_started') {
      index.phase = 'working'
      index.pendingQuestions = 0
      index.forwarded = 0
    }
    if (p.type === 'task_complete' || p.type === 'turn_aborted') {
      index.phase = p.error || p.type === 'turn_aborted' ? 'interrupted' : 'finished'
      if (index.lastReply) index.lastReply.phase = index.phase
      index.lastReply = undefined
    }
  }
  if (event.type === 'response_item') {
    if (p.type === 'message' && p.role === 'user') {
      if (question(p)) index.pendingQuestions++
      else if (p.content?.some(part => /^(?:Sent by Codex from task |【Pirten 自动接续 )/.test(part?.text))) index.forwarded++
    }
    if (p.call_id && ['function_call', 'custom_tool_call'].includes(p.type)) {
      index.pendingCalls.push(p.call_id)
    }
    if (p.call_id && ['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
      const source = index.calls.get(p.call_id)
      if (source) {
        index.returns.push(source)
        index.calls.delete(p.call_id)
      }
    }
  }
  if (event.type === 'token_usage_record') {
    if (p.response_id && !index.replies.has(p.response_id)) {
      index.lastReply = { questions: index.pendingQuestions, forwarded: index.forwarded, returns: index.returns }
      index.replies.set(p.response_id, index.lastReply)
      for (const id of index.pendingCalls) index.calls.set(id, p.response_id)
    }
    index.pendingQuestions = 0
    index.forwarded = 0
    index.pendingCalls = []
    index.returns = []
  }
}

export function newIndex(id) {
  return { id, offset: 0, calls: new Map(), replies: new Map(), pendingQuestions: 0,
    pendingCalls: [], returns: [], forwarded: 0, phase: 'working' }
}

// Do not consume the trailing bytes of a line Codex is still writing.
export async function updateIndex(home, index) {
  const file = index.file || await findRollout(home, index.id)
  if (!file) return index
  const info = await stat(file)
  if (info.size < index.offset || (index.file && info.ino !== index.ino)) index = newIndex(index.id)
  index.file = file
  index.ino = info.ino
  if (info.size <= index.offset) return index
  let fragment = Buffer.alloc(0)
  for await (const chunk of createReadStream(file, { start: index.offset, end: info.size - 1 })) {
    const data = fragment.length ? Buffer.concat([fragment, chunk]) : chunk
    let start = 0
    for (let end; (end = data.indexOf(10, start)) !== -1; start = end + 1) {
      try { recordEvent(index, JSON.parse(data.toString('utf8', start, end))) } catch { /* malformed line */ }
      if (index.cli === false) return index
    }
    fragment = data.subarray(start)
    index.offset += start
  }
  return index
}

export function acceptUsage(row, providers, now) {
  if (!isLocalCodexUsage(row) || !providers.has(row.provider) || row.ep !== '/v1/responses') return
  if (row.kind && row.kind !== 'memory_consolidation' && row.kind !== 'thread_title') return
  const time = Date.parse(row.t) + Number(row.ms || 0)
  if (!Number.isFinite(time) || time < now - historyMs || time > now + 60000) return
  const error = row.err || row.error || ''
  const limit = row.status === 400 && /会话.{0,15}已达\s*100\s*(次|轮)上限/.test(error)
  return { time, provider: row.provider, id: row.session, key: row.response_id || row.rid || row.route_id,
    response: row.response_id, status: row.status, kind: row.kind, limit, tools: row.up_parts?.tools > 0,
    system: row.up_parts?.system > 0, model: isModelRoute(row.req) ? row.req : '' }
}

export function summarize(index, entries) {
  if (!index.cli) return
  const last = entries.at(-1)
  const ids = new Set(entries.filter(x => x.status === 200 && x.response).map(x => x.response))
  let questions = 0, forwarded = 0, replies = 0, pairs = 0, tools = false, system = false
  for (const entry of entries) {
    if (entry.status !== 200) continue
    const reply = index.replies.get(entry.response)
    if (!reply) continue
    replies++
    questions += reply.questions
    forwarded += reply.forwarded
    pairs += reply.returns.filter(id => ids.has(id)).length
    tools ||= entry.tools
    system ||= entry.system
  }
  const gaps = []
  if (questions < 2) gaps.push('还差 ' + (2 - questions) + ' 次提问')
  if (replies < 15) gaps.push('还差 ' + (15 - replies) + ' 次回复')
  if (!tools) gaps.push('缺工具定义')
  if (!pairs) gaps.push('缺工具调用与返回')
  if (!system) gaps.push('未检测到系统指令')
  let state = 'ready'
  const phase = index.replies.get(last.response)?.phase || index.phase
  if (last.limit) state = 'limit'
  else if (last.status === 429) state = 'limited'
  else if (last.status !== 200 || phase === 'interrupted') state = 'interrupted'
  else if (!index.replies.has(last.response)) state = 'waiting'
  else if (replies > 100) state = 'over'
  else if (replies >= 90) state = 'near'
  else if (phase === 'working') state = 'working'
  else if (gaps.length) state = 'missing'
  return { id: index.id, provider: last.provider, model: last.model, time: last.time,
    project: index.project, state, questions, forwarded, replies, pairs, tools, system, gaps }
}
