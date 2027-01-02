import { createReadStream, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, open as openFile, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import * as zlib from 'node:zlib'
import { continuation, defaultPrompt, renderTemplate } from './config.mjs'
import { nativeStatus, xingchiAlias, xingchiFailure } from './xingchi.mjs'

export const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
// Mac 客户端和终端还要核对新会话或交接提醒。仅有轮数、预警、重试提示均不足以切换。
// GPT 130 轮、140 次调用。保留此前的上限以兼容旧记录和实验回调。
const sessionLimit = /(?:(?:累计调用(?:次数)?\s*(?:已达到?|达到)?|当前会话已达到?)\s*(?:95|100|140)\s*次(?:调用)?|(?:本|当前|单)会话\s*(?:助手轮数)?\s*(?:已达到?|达到)?\s*(?:80|100|130)\s*轮)\s*上限/
const handoffAdvice = /(?:请|建议|可(?:以)?)\s*(?:直接)?(?:(?:整理|生成|保存|完成|使用)?交接(?:摘要|文档|模板)?(?:后|并)?[，,、]?\s*)?(?:新开|新建|在新|到新|开启新)(?:一个)?(?:会话|对话)(?:中|里)?(?:继续|接续|续接)/
const callLimitError = new RegExp(sessionLimit.source +
  /[，,。.]\s*(?:跨日不清零[，,]\s*重发也可能计次[。.]\s*)?/.source + handoffAdvice.source)
const contextLimit = /(?:输入)?上下文(?:已接近|已达到或接近|已达到?|达到)\s*(?:(?:250|400)\s*K|1\s*M)\s*上限/i
const contextLimitError = new RegExp(contextLimit.source + /[，,。.]\s*/.source + handoffAdvice.source, 'i')
const compactRefusal = /本站不支持上下文压缩[，,]\s*请直接新开一个会话继续/
export const matchesMacLimit = text => callLimitError.test(text) || contextLimitError.test(text)
export const handoffTag = /^【(?:Pirten|星驰) 自动接续 ([0-9a-f-]+)】/
// Also recognize this optional opening question in older handoff chains.
export const branchPrompt = '查询当前git分支'
// The message asking a root agent to replace a rejected subagent.
export const childNotice = /^【Pirten 子代理接续】/
const seconds = 1000

// Request kinds where an agent does the user's work. Titles, memory and other
// background calls stay out.
export const agentKinds = new Set(['collab_spawn', 'review', 'compact'])

export function isLocalCodexUsage(row, target, desktop = false) {
  if (target?.includeGuard) desktop=true
  const prepared = desktop && (target==='codexhost' || target?.includeGuard) && row?.agent==='pirten_guard'
  return (prepared || row?.agent === (target === 'belay' ? 'belay' : 'codex')) && sessionId.test(row.session) &&
    (!row.client_ip || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.client_ip)) &&
    (!row.native_session || row.native_session === row.session)
}

export function isCli(meta, id, provider = 'magpie') {
  return meta?.id === id && meta.source === 'cli' && ['codex-tui', 'codex_cli_rs'].includes(meta.originator) &&
    meta.model_provider === provider && (!meta.thread_source || meta.thread_source === 'user')
}

// The window a thread belongs to. 'successor' marks a thread this plugin
// prepared; its recorded surface says which window opens it.
export function sessionSurface(meta, id, mac = false, directProvider) {
  const provider = directProvider || 'magpie'
  if (meta?.id !== id || (meta.model_provider !== provider && !(!directProvider && mac && meta.model_provider === 'openai' && meta.source === 'vscode')) ||
      (meta.thread_source && meta.thread_source !== 'user')) return
  if (isCli(meta, id, provider)) return 'cli'
  if (meta.source === 'exec' && meta.originator === 'codex_exec') return 'exec'
  if (meta.source !== 'vscode') return
  if (!mac && meta.originator === 'codex-tui') return 'shared'
  if (meta.originator === 'Codex Desktop' || meta.originator === 'codex_work_desktop') return 'desktop'
  if (meta.originator === 'pirten_guard') return 'successor'
}

export const archiveDirectory = home => path.join(home, 'pirten-handoff', 'windows-archives')
export const surfaceFile = (home, thread) => path.join(home, 'pirten-handoff', 'successors', thread + '.json')

export async function threadSurface(home, meta, id, mac = false, directProvider) {
  const surface = sessionSurface(meta, id, mac, directProvider)
  if (surface !== 'successor') return surface
  // A fork keeps the originator of the thread it came from, so it opens in the
  // window recorded for that thread.
  let thread = id, from = meta.forked_from_id
  for (let hop = 0; hop < 8; hop++) {
    try {
      const saved = JSON.parse(await readFile(surfaceFile(home, thread), 'utf8'))
      if (directProvider && (saved.directProvider !== directProvider || !sessionId.test(saved.source) || saved.source === thread)) return
      if (mac && (!sessionId.test(saved.source) || saved.source === thread)) return
      if (['cli', 'shared', 'desktop', 'exec'].includes(saved.surface)) return saved.surface
      return
    } catch (error) {
      if (error instanceof SyntaxError) return
      if (error.code !== 'ENOENT') throw error
    }
    if (!sessionId.test(from)) return
    thread = from
    from = (await threadMeta(home, thread))?.forked_from_id
  }
}

async function threadMeta(home, id) {
  const file = await findRollout(home, id)
  if (!file) return
  try { return await sessionMeta({file}) } catch { /* half written */ }
}

function matchesSession(meta, id, target) {
  if (target !== 'codexhost' && target !== 'belay') return !!sessionSurface(meta, id)
  const originator = target === 'belay' ? 'belay' : 'codexhost_identity_reader'
  return meta?.id === id && meta.source === 'vscode' && meta.originator === originator &&
    ['openai', 'magpie'].includes(meta.model_provider) && (!meta.thread_source || meta.thread_source === 'user')
}

export function selectedProviders(options) {
  const ids = Array.isArray(options?.providers) ? options.providers : [options?.provider ?? 'pirten']
  return new Set(ids.filter(id => typeof id === 'string' && /^[a-z0-9][\w.-]*$/i.test(id) && !xingchiAlias(id)))
}

export function isModelRoute(model) {
  return typeof model === 'string' && /^[\w.-]+(?:\/[\w.-]+)+$/.test(model)
}

export function handoffError(message, kind) {
  if (kind === 'xingchi') return xingchiFailure(message) === 'turn'
  if (kind === 'other400') return !unsafeFailure(message)
  return typeof message === 'string' && (kind === 'compact' ? compactRefusal.test(message) :
    matchesMacLimit(message))
}

export function limitType(text) {
  if (sessionLimit.test(text || '')) return 'turn'
  if (contextLimit.test(text || '')) return 'context'
}

export const isLimitError = text => Boolean(limitType(text))

// A native terminal error can replace a missing usage row only when it
// identifies the HTTP status, a single supplier, and a known limit.
export function nativeGatewayLimit(error, model, provider) {
  if (!isModelRoute(model) || provider !== model.split('/')[0] || /^(?:group|auto)$/i.test(provider) ||
      xingchiAlias(provider) || nativeStatus(error) !== 400) return
  const text = typeof error === 'string' ? error : error?.message
  if (!unsafeFailure(text)) return limitType(text)
}

// Match the supplier that served the request and keep the model Codex asked for.
function upstreamCandidate(row, now, provider, includeGuard = false, unread = false) {
  if (!provider || (row?.kind && row.kind !== 'compact') || row?.err_type === 'agent_canceled' || !isLocalCodexUsage(row, {includeGuard}) || row.provider !== provider ||
      row.status !== 400 || row.upstream_status !== 400 || (row.ep || '').split(' → ')[0] !== '/v1/responses') return
  const model = row.req || (row.model && provider + '/' + row.model)
  if (!isModelRoute(model)) return
  const startedAt = Date.parse(row.t)
  const ended = startedAt + Number(row.ms)
  if (!Number.isFinite(ended) || ended < startedAt || ended > now + 60 * seconds) return
  if (!unread && now - ended > 60 * seconds) return
  const trigger = limitType(row.err)
  return { id: row.session, provider, model, startedAt, ended, limit: Boolean(trigger), ...(trigger && {trigger}),
    ...(row.kind === 'compact' && {compact: true}), ...(row.agent === 'pirten_guard' && {background: true}) }
}

// 未知 400 仅在网关和客户端同时确认失败时接续。权限、取消和安全拦截不走此路径。
export function unsafeFailure(text) {
  return /敏感|违规|风控|真实密钥|密钥泄露|凭据泄露|脱敏代理|攻击行为|账[号户].*停用|权限不足|认证失败|取消|安全策略|content[_ -]?filter|policy[_ -]?violation|invalid[_ -]?api[_ -]?key|unauthori[sz]ed|forbidden|agent[_ -]?cancell?ed|safety[_ -]?(?:violation|policy)|credential[_ -]?leak/i.test(text || '')
}

export function candidate(row, now, provider, target, desktop = false, options = {}) {
  if (typeof target !== 'string') return upstreamCandidate(row, now, provider, target, desktop)
  if (row?.err_type==='agent_canceled') return
  if (!provider || !isLocalCodexUsage(row,target,desktop) || row.provider !== provider ||
      row.status !== 400 || row.upstream_status !== 400) return
  const mac = target === 'codexhost' || target === 'belay'
  const extended = mac && options.extended
  if (extended && unsafeFailure([row.err,row.err_type,row.err_code].join(' '))) return
  if (!extended && target === 'belay' && !handoffError(row.err,row.kind)) return
  // CodexHost tags automatic compaction separately, even when it ends the
  // user's current turn. Other background work and generic 400s stay excluded.
  const compact = mac && row.kind === 'compact' &&
    typeof row.err === 'string' && compactRefusal.test(row.err)
  if (row.kind && !compact && !(extended && row.kind==='compact')) return
  const endpoint = typeof row.ep === 'string' ? row.ep.split(' → ')[0] : ''
  if (endpoint !== '/v1/responses' && !(mac && endpoint === '/backend-api/codex/responses')) return
  const model = row.req || (row.model && provider + '/' + row.model)
  const bare = desktop && target==='codexhost' && typeof row.req==='string' && /^[\w.-]+$/.test(row.req)
  if (!isModelRoute(model) && !bare) return
  const ended = Date.parse(row.t) + Number(row.ms)
  if (!Number.isFinite(ended) || Number(row.ms)<0 || ended>now+60000 || (!options.unread && now-ended>60000)) return
  return { id: row.session, provider, model, ended, ...(mac ? { target } : {}),
    ...(extended ? {startedAt:Date.parse(row.t), compact:row.kind==='compact', limit:isLimitError(row.err),
      ...(!compact && !matchesMacLimit(row.err) ? {kind:'other400'} : {})} : {}),
    ...(bare || row.agent==='pirten_guard' ? {desktopOnly:true} : {}),
    ...(compact ? { kind: 'compact' } : {}) }
}

async function entries(folder) {
  try { return await readdir(folder) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  }
}

// Codex CLI uses the local date at thread creation, also encoded in its UUIDv7.
// sessions/YYYY/MM/DD folders from the day before that, in case the time zone moved.
async function* dayFolders(home, id) {
  const made = new Date(parseInt(id.replaceAll('-', '').slice(0, 12), 16) - 86_400_000)
  const [y, m, d] = [made.getFullYear(), made.getMonth() + 1, made.getDate()].map(n => String(n).padStart(2, '0'))
  const root = path.join(home, 'sessions')
  for (const year of await entries(root)) {
    if (year < y) continue
    for (const month of await entries(path.join(root, year))) {
      if (year + month < y + m) continue
      for (const day of await entries(path.join(root, year, month))) {
        if (year + month + day < y + m + d) continue
        const folder = path.join(root, year, month, day)
        yield [folder, await entries(folder)]
      }
    }
  }
}

// A thread's current record. A rewind or revert continues the same thread in
// rollout-<time>-<thread>_<branch>.jsonl, dated when it happened.
export async function findRollout(home, id, target) {
  if (!sessionId.test(id)) return
  let original, branch, newest = ''
  for await (const [folder, names] of dayFolders(home, id)) {
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
      const stem = name.slice(0, -6)
      if (stem.endsWith('-' + id)) original ??= path.join(folder, name)
      const at = stem.lastIndexOf('-' + id + '_')
      const suffix = at < 0 ? '' : stem.slice(at + id.length + 2)
      // UUIDv7 branch ids sort by the time they were made.
      if (sessionId.test(suffix) && suffix > newest) {
        newest = suffix
        branch = path.join(folder, name)
      }
    }
  }
  return target === 'codexhost' ? original : branch || original
}

// The file behind a history reference: a thread id names that thread's original
// record, any other id names one branch.
async function findBase(home, ref) {
  const named = names => ['.jsonl', '.jsonl.zst'].flatMap(suffix => names.filter(name =>
    name.startsWith('rollout-') && (name.endsWith('-' + ref + suffix) || name.endsWith('_' + ref + suffix))))[0]
  for await (const [folder, names] of dayFolders(home, ref)) {
    const name = named(names)
    if (name) return path.join(folder, name)
  }
  const archive = path.join(home, 'archived_sessions')
  const name = named(await entries(archive))
  if (name) return path.join(archive, name)
}

// The lines of a record, or of its first `end` bytes.
async function* linesOf(segment, hash) {
  if (segment.text) return yield* segment.text
  if (segment.file.endsWith('.zst')) {
    const decompress = zlib.zstdDecompressSync || globalThis.Bun?.zstdDecompressSync
    const bytes = Buffer.from(decompress(await readFile(segment.file)))
    return yield* bytes.toString('utf8').split('\n')
  }
  const input = createReadStream(segment.file, segment.end === undefined ? undefined : {end: segment.end - 1})
  if (hash) input.on('data', chunk => hash.update(chunk))
  try { yield* createInterface({input, crlfDelay: Infinity}) } finally { input.destroy() }
}

async function sessionMeta(segment) {
  for await (const line of linesOf(segment)) {
    const record = JSON.parse(line)
    return record.type === 'session_meta' ? record.payload : undefined
  }
}

// A referenced record must reach the referenced byte, at the end of a line.
async function baseSegment(file, end) {
  if (file.endsWith('.zst')) {
    // Node has this from 22.15 and Magpie's Bun has it too.
    const decompress = zlib.zstdDecompressSync || globalThis.Bun.zstdDecompressSync
    const data = Buffer.from(decompress(await readFile(file)))
    if (data[end - 1] !== 10) throw new Error('history-unreadable')
    return {file, end, text: data.toString('utf8', 0, end - 1).split('\n')}
  }
  const handle = await openFile(file)
  try {
    const last = Buffer.alloc(1)
    await handle.read(last, 0, 1, end - 1)
    if (last[0] !== 10) throw new Error('history-unreadable')
  } finally { await handle.close() }
  return {file, end}
}

// Codex does not copy a fork's or a rewound thread's earlier records.
// session_meta.history_base names the record holding them and how much of it.
// Returns the parts oldest first and the thread's own file last, or nothing
// when a part cannot be read.
async function historyChain(home, file) {
  const chain = [{file}], seen = new Set()
  let base
  try { base = (await sessionMeta(chain[0]))?.history_base } catch (error) {
    // The own file may still be half written. Nothing is matched in it then.
    if (error instanceof SyntaxError) return chain
    throw error
  }
  try {
    while (base) {
      const {thread_id: ref, end_byte_offset: end} = base
      if (!sessionId.test(ref) || !Number.isSafeInteger(end) || end <= 0 || seen.has(ref)) return
      seen.add(ref)
      const found = await findBase(home, ref)
      if (!found) return
      const segment = await baseSegment(found, end)
      segment.next = base.end_ordinal_exclusive
      chain.unshift(segment)
      base = (await sessionMeta(segment)).history_base
    }
  } catch (error) {
    // A file held open for a moment is worth another try.
    if (['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE'].includes(error.code)) throw error
    return
  }
  return chain
}

// Every record line of a thread, including the history its file points back to.
export async function* threadLines(home, file) {
  for (const segment of await historyChain(home, file) || [{file}]) yield* linesOf(segment)
}

// The read-only viewer and offline tests can follow archived or compressed
// histories. Never use this lookup to select an active handoff.
export async function historyFile(home, id, {base = false} = {}) {
  if (!sessionId.test(id)) throw new Error('invalid-thread')
  if (!base) {
    const current = await findRollout(home, id)
    if (current) return current
  }
  return findBase(home, id)
}

export async function dialogue(home, id) {
  const file = await historyFile(home, id)
  if (!file) return {messages: [], status: 'missing'}
  const meta = await sessionMeta({file})
  if (!sessionSurface(meta, id, true) && !matchesSession(meta, id, 'codexhost') && !matchesSession(meta, id, 'belay')) {
    return {messages: [], status: 'unavailable'}
  }
  const chain = await historyChain(home, file)
  const messages = []
  let partial = !chain, size = 0
  for (const segment of chain || [{file}]) {
    for await (const line of linesOf(segment)) {
      if (!line.trim()) continue
      let record
      try { record = JSON.parse(line) } catch { partial = true; continue }
      const item = record.payload
      if (record.type !== 'response_item' || item?.type !== 'message' || !Array.isArray(item.content)) continue
      if (!['user', 'assistant'].includes(item.role)) continue
      if (item.role === 'assistant' && item.phase && !['commentary', 'final_answer'].includes(item.phase)) continue
      let text = item.role === 'user' ? userText(item) : messageText(item)
      if (item.role === 'user') {
        if (handoffTag.test(text)) text = '已从上一段会话接续'
        else if (childNotice.test(text)) text = '已请求补派中断的子代理'
        else if (idleReviewPrompt.test(text)) text = '自动审查本地提交'
        else if (item.content.some(part => part.type === 'input_image')) text += '\n[图片]'
      }
      if (!text.trim()) continue
      size += text.length
      if (size > 8_000_000) return {messages, status: 'partial'}
      messages.push({role: item.role, text, at: Date.parse(record.timestamp) || 0})
    }
  }
  return {messages, status: partial ? 'partial' : 'ok'}
}

function messageText(item) {
  return item.content.filter(part => ['input_text', 'output_text', 'text'].includes(part.type))
    .map(part => part.text).join('\n').trim()
}

// Codex supplies fresh project instructions and environment for the new thread.
// Filter individual parts so a real request in the same record survives.
// Also this plugin's own note after restarting a cut-off background turn.
const context = /^(?:# AGENTS\.md instructions(?: for |\s*<INSTRUCTIONS>)|<environment_context>|<turn_aborted>|<subagent_notification>|<external_browser_tabs|<in-app-browser-context\b|<codex_internal_context\b|【Pirten 接续恢复】)/
export function userText(item) {
  return messageText({ content: item.content.filter(part => !context.test(part.text?.trimStart() || '')) })
}

// Pictures travel to the successor as input, capped in number and size.
const maxImageChars = 10_000_000

function imagesOf(item) {
  return item.content.filter(part => part.type === 'input_image' && typeof part.image_url === 'string' &&
    part.image_url.startsWith('data:image/'))
    .map(part => ({url: part.image_url, ...(part.detail && {detail: part.detail})}))
}

// The first picture usually shows the task. After it the newest matter most.
function withinCaps(images, count) {
  const kept = new Set()
  let size = 0
  for (const image of [...images.slice(0, 1), ...images.slice(1).reverse()]) {
    if (kept.size >= count || size + image.url.length > maxImageChars) continue
    size += image.url.length
    kept.add(image)
  }
  return images.filter(image => kept.has(image))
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
const idleReviewPrompt = /^(?:review [0-9a-f]{40}(?:[0-9a-f]{24})?，仓库「|【Pirten 子代理补审】)/
// Windows paths compare without case.
export const samePath = (a, b) => process.platform === 'win32'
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
        // CodexHost also serializes each Promise.allSettled result separately.
        if (result.status === 'fulfilled' && result.value?.exit_code === 0 &&
            typeof result.value.output === 'string') text = result.value.output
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

export function digest(text) {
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

// `reader` is the thread that received the brief. A fork of it shares that
// history but can work in another directory, so either directory may match.
async function previousBrief(home, id, cwds, reader, recorded) {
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
  if (prior.source === id && cwds.some(cwd => cwd && samePath(prior.cwd, cwd))) return prior
}

// Never remove the brief just because a tab opened or the prompt was submitted.
// Wait for both the complete read and a subsequent model response in this thread.
export async function cleanupReadBrief(home, reader, target, onReceipt) {
  const file = await findRollout(home, reader, target)
  if (!file) return 'waiting'
  let meta, parent, turn, promptTurn, prompt, directLink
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
      if (target === 'codexhost' && isCli(meta, reader)) target = 'cli'
      if (target?.directProvider) {
        if (meta.originator !== 'pirten_guard' || !await threadSurface(home, meta, reader, false, target.directProvider)) return 'unrelated'
        directLink = JSON.parse(await readFile(surfaceFile(home, reader), 'utf8'))
      } else if (target === 'desktop') {
        if (meta.originator !== 'pirten_guard' || await threadSurface(home,meta,reader,true) !== 'desktop') return 'unrelated'
      } else if (!matchesSession(meta, reader, target)) return 'unrelated'
    }
    if (record.type === 'turn_context') turn = p.turn_id
    if (recorded.size && record.type === 'token_usage_record') {
      const folder = await readerFolder(home, parent, reader)
      const saved = path.join(folder, 'brief.json')
      const lock = path.join(folder, 'launch.lock')
      let brief, fingerprint
      try {
        if (!(await lstat(path.dirname(folder))).isDirectory() || !(await lstat(folder)).isDirectory() ||
            !(await lstat(lock)).isFile() || !(await lstat(saved)).isFile()) return 'unrelated'
        const body = (await readFile(saved, 'utf8')).trim()
        if (!recorded.has(body)) {
          recorded.clear()
          continue
        }
        brief = JSON.parse(body)
        if (!samePath(brief.cwd, meta.cwd)) return 'unrelated'
        fingerprint = digest(body)
        // A desktop archive ticket also binds the exact prompt (including custom
        // templates) to a reply after the complete read, in the receiving turn.
        const sameTurn = turn && turn === promptTurn && p?.turn_id === turn && p.thread_id === reader
        if (directLink && (!sameTurn || directLink.source !== parent || directLink.promptDigest !== digest(prompt) ||
            directLink.directProvider !== brief.directProvider)) return 'unrelated'
        if (directLink) {
          const previous = JSON.parse(await readFile(lock, 'utf8'))
          if (previous?.reader === reader && previous.digest === fingerprint) return 'received'
        }
        const confirmed = (!target || directLink) && meta.originator === 'pirten_guard' && sameTurn &&
          !brief.goalHandoff && !brief.pendingQuestions?.length &&
          existsSync(path.join(archiveDirectory(home), reader + '.json'))
        await writeFile(lock, JSON.stringify({reader, digest: fingerprint,
          ...(directLink && {directProvider: directLink.directProvider}),
          ...((directLink || confirmed) && {readerTurn: turn, promptDigest: digest(prompt), verifiedAt: Date.now()})}))
        if (!directLink) await unlink(saved)
      } catch (error) {
        if (error.code === 'ENOENT') return 'absent'
        throw error
      }
      // Old logs still qualify for cleanup, but only a response in the exact
      // turn that received our prompt is evidence for automatic archival.
      const belay = target === 'belay' && !brief.goalHandoff && !brief.pendingQuestions?.length
      const desktop = target === 'desktop' && !brief.goalHandoff && !brief.pendingQuestions?.length
      if ((target === 'codexhost' || belay || desktop) && prompt === briefPrompt(brief, saved) &&
          turn && turn === promptTurn && p?.turn_id === turn && p.thread_id === reader) {
        await onReceipt?.({ source: parent, reader, readerTurn: turn, cwd: meta.cwd, sourceBytes: brief.sourceBytes,
          ...(belay ? {belayDigest:fingerprint} : desktop ? {desktopDigest:fingerprint} : {}) })
      }
      return directLink ? 'received' : 'removed'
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
      promptTurn = turn
      prompt = text
    }
    if (parent) collectBriefs(p, parent, recorded)
  }
  return 'waiting'
}

// Goal creation returns "active" even if the first request will immediately
// fail. Require a model response in the new, native goal turn before archiving.
export async function confirmedGoalTurn(home, ticket, active) {
  const file = await findRollout(home, ticket.reader)
  if (!file) return
  const deadline = Date.now() + 90000
  let offset = 0, acknowledged = false, goalTurn
  while (active() && ticket.archive && Date.now() < deadline) {
    const { size } = await stat(file)
    if (size < offset) return
    if (size > offset) {
      const input = createReadStream(file, { start: offset, end: size - 1 })
      for await (const raw of createInterface({ input, crlfDelay: Infinity })) {
        // A writer can be partway through a record. Re-read it on the next poll.
        const bytes = Buffer.byteLength(raw) + 1
        if (offset + bytes > size) break
        offset += bytes
        if (!raw.trim()) continue
        const { type, payload: p } = JSON.parse(raw)
        if (type === 'session_meta' && !matchesSession(p, ticket.reader, 'codexhost')) return
        if (type === 'event_msg' && p.type === 'task_complete' && p.turn_id === ticket.readerTurn) {
          acknowledged = !p.error
        }
        if (!acknowledged) continue
        if (type === 'event_msg' && p.type === 'task_started') {
          if (p.turn_attribution?.turn_trigger !== 'goal' || !p.turn_id || p.turn_id === ticket.readerTurn) return
          goalTurn = p.turn_id
        }
        if (!goalTurn) continue
        if (type === 'event_msg' && (p.type === 'turn_aborted' || p.type === 'task_complete')) return
        if (type === 'token_usage_record' && p.thread_id === ticket.reader && p.turn_id === goalTurn) return goalTurn
      }
    }
    await sleep(1000)
  }
}

// CodexHost reports command sessions independently of a turn's task_complete.
// Archiving a thread can terminate its processes. Unknown formats must block
// archival, but never stop the new thread from receiving its brief.
function commandSessions(text) {
  const status = text.trim().match(/^<command_sessions>(.*)<\/command_sessions>$/)?.[1]
  if (status === 'none' || /^exited; poll to collect \d+(?: \d+)*$/.test(status)) return new Set()
  const ids = status?.match(/^running (\d+(?: \d+)*)(?: \(in use\))?(?: \| exited; poll to collect \d+(?: \d+)*)?$/)?.[1]
  return ids ? new Set(ids.split(' ')) : new Set(['unknown'])
}

// 命令失败也可以确认进程已退出。状态与退出码矛盾时保留原对话。
function commandExited(item) {
  return Number.isInteger(item.exit_code) &&
    (item.status === 'completed' ? item.exit_code === 0 : item.status === 'failed' && item.exit_code !== 0)
}

// Belay 会把子任务限额通知作为 user 消息附在主轮次结束之后。
// 只认本轮真实启动的子任务、工具来源和单独的错误通知，不按正文前缀放行。
function belayLimitNotice(record,agents) {
  if (!agents?.length || record.type!=='response_item') return false
  const p=record.payload, meta=p?.internal_chat_message_metadata_passthrough
  const origin=meta?.content_item_metadata?.[0]?.provenance
  if (p?.type!=='message' || p.role!=='user' || p.content?.length!==1 || p.content[0]?.type!=='input_text' ||
      meta?.content_item_kinds?.length!==1 || meta.content_item_kinds[0]!=='multi_agent.subagent_notification' ||
      meta.content_item_metadata?.length!==1 || origin?.type!=='tool' || origin.namespace!=='multi_agent_v1') return false
  const text=p.content[0].text
  if (typeof text!=='string') return false
  const body=text.trim().match(/^<subagent_notification>([\s\S]+)<\/subagent_notification>$/)?.[1]
  if (!body) return false
  try {
    const {agent_path,status}=JSON.parse(body)
    return agents.includes(agent_path) && Object.keys(status).length===1 && handoffError(status.errored)
  } catch { return false }
}

// 仅在文件变化时检查新增记录。所有命令结束后再核对交接时的原始字节。
export async function commandExitState(file, {sourceBytes, sourceMtime, sourceDigest, sourceTurn, runningCommands, commandTurns, belayAgents}, info, includePending=false) {
  const {size} = info
  if (!Array.isArray(runningCommands) || (!runningCommands.length && !belayAgents?.length) ||
      !runningCommands.every(id => /^\d+$/.test(id)) || !sourceDigest ||
      !Number.isSafeInteger(sourceBytes) || sourceBytes < 1 || size < sourceBytes) return 'changed'
  const remaining = new Set(runningCommands)
  if (size === sourceBytes) {
    if (info.mtimeMs !== sourceMtime) return 'changed'
    if (!includePending) return 'waiting'
  } else {
    const tail = await readExits(file,sourceBytes,size,remaining,sourceTurn,commandTurns,belayAgents)
    if (tail!=='complete') return tail
  }
  if (remaining.size && !includePending) return 'waiting'
  const hash = createHash('sha256')
  let last
  for await (const chunk of createReadStream(file, {end:sourceBytes-1})) {
    hash.update(chunk)
    last = chunk.at(-1)
  }
  if (last !== 10 || hash.digest('hex') !== sourceDigest) return 'changed'
  return remaining.size ? remaining : 'finished'
}

async function readExits(file,sourceBytes,size,remaining,sourceTurn,commandTurns,belayAgents) {
  const input = createReadStream(file, {start:sourceBytes, end:size-1})
  const lines = createInterface({input, crlfDelay:Infinity})
  let complete = false
  input.on('data', chunk => { complete = chunk.at(-1) === 10 })
  for await (const raw of lines) {
    let event
    try { event = JSON.parse(raw) } catch { return complete ? 'changed' : 'waiting' }
    if (belayLimitNotice(event,belayAgents)) continue
    const {type,payload:p} = event
    const owner = commandTurns?.[p?.item?.process_id] ?? sourceTurn
    if (type !== 'event_msg' || p?.type !== 'item_completed' || p.turn_id !== owner ||
        p.item?.type !== 'CommandExecution' || !commandExited(p.item) ||
        !remaining.delete(String(p.item.process_id))) return 'changed'
  }
  return complete ? 'complete' : 'waiting'
}

export async function sourceSnapshot(home, ticket, active, archiving = false, idleCheck) {
  const {source,sourceBytes,sourceMtime} = ticket
  const file = await findRollout(home, source, ticket.belay ? 'belay' : ticket.desktop ? 'desktop' : 'codexhost')
  const proof = ticket.belay || ticket.desktop
  if (!file || (proof && file !== proof.sourceFile)) return false
  let info = await lstat(file)
  if (!info.isFile()) return false
  const lateNotice=ticket.belay && ticket.belayAgents?.length && info.size>sourceBytes
  if (archiving && (ticket.runningCommands?.length || lateNotice)) {
    if (ticket.goal) return false
    let state = await commandExitState(file,ticket,info)
    while (state === 'waiting' && ticket.runningCommands?.length && active() && ticket.waitForCommands) {
      await ticket.waitForCommands()
      if (!active()) return false
      const next = await lstat(file)
      if (!next.isFile() || next.ino !== info.ino || next.dev !== info.dev || next.size < info.size) return false
      if (next.size === info.size && next.mtimeMs === info.mtimeMs) {
        if (ticket.belay && idleCheck && await idleCheck()) {
          const pending=await commandExitState(file,ticket,info,true)
          if (pending==='changed') return false
          if (pending instanceof Set && active()) return {file,info,pending}
        }
        continue
      }
      info = next
      state = await commandExitState(file,ticket,info)
    }
    if (state !== 'finished' || !active()) return false
  } else if (info.size !== sourceBytes || info.mtimeMs !== sourceMtime) return false
  return {file,info}
}

// Read public dialogue only. Tool output, reasoning and system prompts stay in the original log.
export async function readHandoff(home, file, request) {
  if (request.preemptive) return
  const direct = request.direct === true
  if (direct && (!request.nativeError || !request.provider || request.provider === 'magpie')) return
  const version = await stat(file)
  const mac = request.target === 'codexhost' || request.target === 'belay'
  const archive = !mac && request.archiveOriginal === true
  const hash = mac || archive ? createHash('sha256') : undefined
  const pendingQuestions = new Set()
  const goal = { triggered: false, updated: false }
  // A Host may still list unanswered async questions from earlier turns.
  // Keep only their call IDs in memory, never the tool arguments or answers.
  const questionTurns = new Map()
  let questionCalls = [], userInTurn = false
  let runningCommands = new Set()
  const commandOwners = new Map()
  let belayAgents = []
  let goalResponse = false
  const chain = await historyChain(home, file)
  let meta, surface, turn, started, turnStart, end, parent, line = 0, replies = 0
  // Never continue from part of a conversation.
  let unreadable = !chain
  const recorded = new Set()
  const user = [], progress = [], proposed = new Set()
  // Sub-agent notices that no turn has finished with, and the pictures of user messages.
  let notices = [], carried = [], answered = false, textOnly = false, newImage = false
  const pictures = new Map()
  let recordMeta, reader
  let changedFiles, applied, compactContext, advanced = false
  let lastTool, lastCommand, idleReview = false
  // Settings are recorded apart from turn_context. Record order tells which is newer.
  let contextLine, contextAt, contextSettings, appliedLine, appliedAtEnd, failedMode, completedLine
  const appliedByMode = new Map()
  // A compaction without its own turn_context runs with the thread settings of
  // that moment.
  const inherited = () => Boolean(compactContext && turn === compactContext)
  function matchesFailure() {
    const at = Date.parse(end?.timestamp)
    if (!(meta && started && end?.payload.error && started === end.payload.turn_id &&
      (turn?.turn_id === started || inherited()) && turnStart <= request.ended &&
      at >= (request.startedAt ?? request.ended - 10 * seconds) && Math.abs(at - request.ended) <= 10 * seconds)) return false
    // Bind a native signal to its exact terminal event even after a restart or rewind.
    if (request.nativeError) {
      const cause = end.payload.error
      if (started !== request.turn || at !== request.ended || turn?.model !== request.model ||
          digest(JSON.stringify(cause)) !== request.nativeError) return false
      const trigger = direct ? xingchiFailure(cause) : nativeGatewayLimit(cause, turn.model, request.provider)
      return !!trigger && trigger !== 'blocked' && trigger === request.trigger
    }
    // Focus and /new recovery save the successor's model, which can be a later choice.
    return (inherited() && appliedAtEnd?.model || turn.model) === request.model ||
      (request.startedAt === undefined && applied?.model === request.model)
  }
  // The user's latest model, effort, approval and permission choices replace
  // what the failed turn ran with.
  function latestChoice() {
    if (!applied || !(inherited() || appliedLine > contextLine)) return turn
    const next = {...turn}
    if (applied.model) next.model = applied.model
    if (applied.approval_policy) next.approval_policy = applied.approval_policy
    // Switching to plan mode brings the preset's effort along, so take the
    // effort last chosen in the failed turn's own mode.
    const same = appliedByMode.get(failedMode?.mode ?? 'default')
    if (same && (inherited() || same.line > contextLine)) {
      // A default effort is left out of the record. Null keeps a later mode's
      // preset from standing in for it.
      next.effort = same.settings.reasoning_effort ?? turn.effort ?? null
    }
    const type = {':danger-full-access': 'danger-full-access', ':workspace': 'workspace-write',
      ':read-only': 'read-only'}[applied.active_permission_profile?.id]
    // Only built-in profiles can be reproduced. Older contexts record no profile.
    const switched = turn.permission_profile
      ? !isDeepStrictEqual(applied.permission_profile, turn.permission_profile)
      : type !== turn.sandbox_policy?.type
    // Reloading a thread with an unnamed policy can record the configured default
    // as its settings. Without a named profile, only take a switch that cannot widen.
    // A switch recorded while the failed turn still ran cannot be a reload.
    const midTurn = applied !== contextSettings && appliedLine < completedLine && applied.active_permission_profile
    const chosenByUser = midTurn || turn.active_permission_profile || contextSettings?.active_permission_profile ||
      type === 'read-only' || turn.sandbox_policy?.type === 'danger-full-access'
    if (type && applied.permission_profile && switched && chosenByUser) {
      next.permission_profile = applied.permission_profile
      // A switch records no sandbox expansion. Only the type is known here; the
      // permission profile itself is compared on the successor.
      next.sandbox_policy = {type}
      next.derived_sandbox = true
      delete next.file_system_sandbox_policy
    }
    return next
  }
  for (const segment of chain || [{file}]) {
    const own = segment.end === undefined
    let ordinal
    for await (const raw of linesOf(segment, own ? hash : undefined)) {
      line++
      if (!raw.trim()) continue
      let record
      // Codex may still be writing the last line.
      try { record = JSON.parse(raw) } catch {
        if (mac || request.nativeError) return
        if (archive) pendingQuestions.add('unreadable')
        continue
      }
      const p = record.payload
      if (mac && end && belayLimitNotice(record, belayAgents)) continue
      ordinal = record.ordinal ?? ordinal
      // Correlate the gateway error with its own completed turn. A later message
      // belongs to the next turn and must never enter the earlier brief.
      if (!mac && end && request.queue !== false && matchesFailure()) {
        const lateExit = record.type === 'event_msg' && p.type === 'item_completed' &&
          p.item?.type === 'CommandExecution' && p.turn_id === started && Number.isInteger(p.item.exit_code)
        if (!lateExit && record.type !== 'session_meta' && !(record.type === 'event_msg' && bookkeeping.has(p.type))) {
          advanced = true
          break
        }
      }
      // Opening a record is not activity.
      if (record.type === 'session_meta') {
        recordMeta = p
        if (!own) continue
        meta = p
        if (direct && /^0\.\d+\./.test(p.cli_version) && Number(p.cli_version.split('.')[1]) < 150) return
        if (mac && matchesSession(meta, request.id, request.target)) {
          surface = request.target
        } else {
          surface = await threadSurface(home, meta, request.id, mac, direct ? request.provider : undefined)
          if (mac) {
            if (request.target !== 'codexhost') return
            const supported = (surface === 'desktop' && request.desktop) || (surface === 'cli' && request.cli)
            if (!supported) return
          }
        }
        if (!surface || (request.desktopOnly && surface !== 'desktop')) return
        continue
      }
      if (record.type === 'turn_context') {
        // A compaction inside a turn records its context again. The mode, and
        // what changed since, count from the turn's first one.
        if (!p.turn_id || turn?.turn_id !== p.turn_id) {
          contextLine = line
          contextAt = Date.parse(record.timestamp)
          contextSettings = applied
          failedMode = applied?.collaboration_mode
        }
        turn = p
      }
      if (record.type === 'event_msg' && p.type === 'thread_settings_applied' && p.thread_id === request.id) {
        applied = p.thread_settings
        appliedLine = line
        appliedByMode.set(applied.collaboration_mode?.mode ?? 'default', {line, settings: applied})
        // Codex writes a turn's own settings right after its turn_context.
        // A later change, such as a switch into plan mode, is not the turn's.
        if (Date.parse(record.timestamp) - contextAt <= seconds) {
          contextSettings = applied
          failedMode = applied.collaboration_mode ?? failedMode
        }
        contextAt = undefined
      }
      if (parent && record.type === 'token_usage_record') replies++
      if (record.type === 'event_msg') {
        if (p.type === 'task_started') {
          // A standalone compact may end before it writes turn_context. It runs
          // with the last one, also after an interrupted turn.
          compactContext = request.compact ? turn : undefined
          started = p.turn_id
          if (mac || archive) {
            belayAgents = []
            questionCalls = []
            userInTurn = false
            goal.triggered = p.turn_attribution?.turn_trigger === 'goal'
            goal.updated = false
          }
          turnStart = Date.parse(record.timestamp)
          failedMode = applied?.collaboration_mode
          contextAt = undefined
        }
        if (p.type === 'task_complete' && started && p.turn_id === started) {
          for (const call of questionCalls) questionTurns.set(call, started)
        }
        if (p.type === 'thread_goal_updated' && p.threadId === request.id && p.goal?.threadId === request.id) {
          goal.objective = p.goal.objective
          goal.status = p.goal.status
          goal.updated = p.goal.status === 'active' && !!started && !end
        }
        if (p.type === 'thread_goal_cleared' && p.threadId === request.id) {
          delete goal.objective
          delete goal.status
          goal.updated = false
        }
        if (p.type === 'turn_aborted') {
          // The user stopped that turn, so its notice is not carried on.
          notices = notices.filter(notice => notice.turn !== (p.turn_id || started))
          if (!p.turn_id || p.turn_id === started) started = undefined
        }
        if (p.type === 'task_complete') {
          contextAt = undefined
          appliedAtEnd = applied
          if (p.turn_id && p.turn_id === turn?.turn_id) completedLine = line
          if (!p.error) {
            notices = []
            answered = true
            // A picture sent since then got through, so pictures are accepted again.
            if (newImage) textOnly = false
          } else if (p.error.message?.includes('只收文本')) textOnly = true
          newImage = false
        }
        if (request.target==='belay' && started && p.turn_id===started && p.type==='item_completed' &&
            p.item?.type==='CollabAgentToolCall' && p.item.tool==='spawn_agent' && p.item.status==='completed' &&
            p.item.sender_thread_id===request.id && Array.isArray(p.item.receiver_thread_ids)) {
          for (const id of p.item.receiver_thread_ids) {
            if (sessionId.test(id) && id!==request.id && !belayAgents.includes(id)) belayAgents.push(id)
          }
        }
        // A completed tool can wrap a failed command. Keep the exit code from
        // the command event, without copying the command or its output.
        const processId = String(p.item?.process_id)
        const owner = commandOwners.get(processId) ?? started
        if (p.type === 'item_completed' && p.item?.type === 'CommandExecution' &&
            p.turn_id === owner && Number.isInteger(p.item.exit_code)) {
          if ((end || runningCommands.has(processId)) && !commandExited(p.item)) {
            runningCommands.add('unconfirmed')
          } else if (/^\d+$/.test(p.item.process_id)) {
            runningCommands.delete(processId)
            commandOwners.delete(processId)
          }
          lastCommand = { exitCode: p.item.exit_code, at: record.timestamp }
          // 后台命令可以跨轮运行，退出事件仍归启动它的轮次。
          if (end && end.payload.turn_id === started) continue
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
      if (record.type === 'token_usage_record' && p.turn_id === started &&
          (goal.triggered || goal.updated)) goalResponse = true
      if ((!mac || surface === 'desktop' || surface === 'cli') && record.type === 'event_msg' && bookkeeping.has(p.type)) continue
      // A process from the failed turn can exit after task_complete. Its
      // late bookkeeping does not replace the native failure we verified.
      if (request.nativeError && end && p.type === 'item_completed' && p.item?.type === 'CommandExecution') continue
      end = record.type === 'event_msg' && p.type === 'task_complete' ? record : undefined
      if (record.type !== 'response_item') continue
      if ((mac || archive && surface === 'desktop') && p.type === 'message' && p.role === 'developer') {
        for (const part of p.content || []) {
          if (!part.text?.startsWith('<command_sessions>')) continue
          runningCommands = commandSessions(part.text)
          if (request.target === 'belay' || surface === 'desktop') {
            for (const id of commandOwners.keys()) if (!runningCommands.has(id)) commandOwners.delete(id)
            for (const id of runningCommands) {
              if (started && /^\d+$/.test(id) && !commandOwners.has(id)) commandOwners.set(id,started)
            }
          }
        }
      }
      if (parent) collectBriefs(p, parent, recorded)
      if (p.type === 'message' && p.role === 'user') {
        const text = userText(p)
        if (text) idleReview = idleReviewPrompt.test(text)
        if ((mac || archive) && (surface === 'desktop' || surface === 'cli') && text.startsWith('<send_user_message_question_reply>')) {
          try {
            const replies=JSON.parse(text.slice(text.indexOf('>')+1,text.lastIndexOf('</')))
            for (const answer of replies) {
              const [name,id]=JSON.parse(answer.questionItemId)
              if(name==='request_user_input_async' && answer.answer) pendingQuestions.delete(id)
            }
          } catch { /* 无法核对的问题继续保留。 */ }
        }
        const match = text.match(handoffTag)
        // Only discard the branch check when the following message proves
        // this is one of our handoffs. A standalone branch question is real work.
        const prefixed = user.length === 1 && user[0].text === branchPrompt && !user[0].images
        if (match && !parent && (!user.length || prefixed)) {
          if (direct) {
            if (recordMeta?.originator !== 'pirten_guard' || !sessionId.test(recordMeta.id)) return
            const link = JSON.parse(await readFile(surfaceFile(home,recordMeta.id),'utf8'))
            if (link.source !== match[1] || link.directProvider !== request.provider || link.promptDigest !== digest(text)) return
          }
          if (prefixed) {
            user.length = 0
            progress.length = 0
            proposed.clear()
            changedFiles = undefined
            lastTool = undefined
            lastCommand = undefined
          }
          parent = match[1]
          // The thread that received this brief, and the pictures sent with it.
          reader = recordMeta
          carried = imagesOf(p)
          answered = false
          continue
        }
        if (mac && text && text !== branchPrompt && !match) userInTurn = true
        if (childNotice.test(text)) {
          notices.push({line, text: clip(text, 16000), images: false, turn: started})
          continue
        }
        const images = p.content.some(part => part.type === 'input_image')
        if ((text && !idleReviewPrompt.test(text)) || images) {
          const item = { line, text: clip(text, 16000), images }
          user.push(item)
          if (images) {
            pictures.set(item, imagesOf(p))
            newImage = true
          }
        }
      }
      if (p.type === 'message' && p.role === 'assistant' && ['commentary', 'final_answer'].includes(p.phase)) {
        progress.push({ line, text: clip(messageText(p), 2000) })
      }
      if (['custom_tool_call', 'function_call'].includes(p.type)) {
        if ((request.target === 'codexhost' || archive && surface === 'desktop') && p.name === 'request_user_input_async') {
          if (surface === 'desktop' || surface === 'cli') pendingQuestions.add(p.call_id)
          if (typeof p.call_id === 'string' && p.call_id) questionCalls.push(p.call_id)
          if (mac) continue
        }
        lastTool = { name: p.name, line, resultLine: null, id: p.call_id }
        // Older logs may have patch text but no structured FileChange events.
        const input = typeof p.input === 'string' ? p.input : ''
        for (const match of input.matchAll(/^\*\*\* (?:Add|Delete|Update) File: (.{1,320})$/gm)) {
          proposed.add(match[1])
        }
      }
      if (lastTool && p.call_id === lastTool.id && p.type.endsWith('_output')) lastTool.resultLine = line
    }
    // A referenced record must end just before the ordinal the reference names.
    if (segment.next !== undefined && ordinal !== undefined && ordinal !== segment.next - 1) unreadable = true
  }
  // The gateway supplies the upstream status. Codex must independently record
  // a failed final turn. The supplier's message may be empty or absent.
  const error = end?.payload.error?.message || ''
  if (mac) {
    if (unreadable) return
    if (inherited()) turn = {...latestChoice(), turn_id: started}
    if (surface === 'cli' && !isModelRoute(turn?.model)) return
    if (request.kind==='other400' && (!end?.payload.error || !Number.isFinite(request.startedAt) ||
        !(turnStart<=request.ended) || Date.parse(end.timestamp)<request.startedAt || unsafeFailure(error))) return
    const expectedError = handoffError(error,request.kind)
    // Belay 使用本机默认模型时，Magpie 可能只在请求日志里补上供应商前缀。
    const bareModel = (request.target === 'belay' || surface==='desktop') && /^[\w.-]+$/.test(turn?.model || '') &&
      request.model === request.provider + '/' + turn.model
    if (!meta || !turn || !started || !end || started !== end.payload.turn_id ||
        turn.turn_id !== started || (turn.model !== request.model && !bareModel) ||
        !expectedError ||
        !Number.isFinite(Date.parse(end.timestamp)) ||
        Math.abs(Date.parse(end.timestamp) - request.ended) > 10 * seconds) return
  } else if (!matchesFailure()) return
  if (request.nativeError && (idleReview || (applied?.model && applied.model !== request.model) ||
      (applied?.model_provider_id && applied.model_provider_id !== meta.model_provider))) return
  if (direct && (!/^[\w.-]+$/.test(turn.model) || unsafeFailure(error) || !path.isAbsolute(turn.cwd || meta.cwd || '') ||
      (turn.cwd && !samePath(turn.cwd, meta.cwd)))) return
  if (request.background && meta.originator !== 'pirten_guard') return
  if (unreadable) return {status: 'history-unreadable', version, advanced}
  if (request.background && (!parent || idleReview)) return

  const cwd = turn.cwd || meta.cwd
  if (mac) {
    // The external CLI has no flags to carry over a restricted permission profile.
    if (!path.isAbsolute(cwd) || cwd !== meta.cwd || /[\r\n\0]/.test(cwd)) return
    // A rejected initial branch query or an unread handoff must never spawn a chain.
    if ((!parent && user.length === 1 && user[0].text === branchPrompt) ||
        (parent && !recorded.size && !user.length)) return
  }
  // Only count replies after the handoff. The optional branch check precedes
  // it, and an automatic review is not a user taking over this chain.
  const limit = request.limit || isLimitError(error)
  const earlyLimit = Boolean(parent) && !user.length && (direct ? !replies || !recorded.size : replies < 3 && !limit)
  // A sub-agent notice the failed work never finished with is part of it.
  user.push(...notices.map(({turn, ...notice}) => notice))
  user.sort((a, b) => a.line - b.line)
  const files = changedFiles ?? proposed
  const prior = parent && await previousBrief(home, parent, [cwd, reader?.cwd], reader?.id ?? meta.id, recorded)
  if (parent && (!prior || (direct && prior.directProvider !== request.provider))) return
  if (prior?.goalHandoff && goal.triggered && !goalResponse && !user.length) return
  if (prior) {
    user.unshift(...prior.user.filter(item => !context.test(item.text?.trimStart() || '') &&
      !(answered && childNotice.test(item.text || ''))))
    progress.unshift(...prior.progress)
    for (const name of prior.files) files.add(name)
  }
  if (!user.length && !(request.target === 'codexhost' && (goal.triggered || goal.updated))) return
  for (const item of [...user, ...progress]) {
    item.source ??= meta.id
    if (typeof item.text === 'string') {
      item.text = item.text.replace(/pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g, '[已移除历史引用]')
    }
  }
  const settings = request.preferences || continuation()
  const kept = settings.users === 1 ? user.slice(-1)
    : user.length > settings.users ? [user[0], ...user.slice(1 - settings.users)] : user
  // The successor sees a picture only when it comes with its own input. A
  // supplier that refused non-text input gets none.
  // A prior handoff delivers its pictures as one batch. If the user narrows
  // history, do not forward a batch containing pictures of discarded items.
  if (prior && user.some(item => item.images && !pictures.has(item) && !kept.includes(item))) carried = []
  const shown = [...new Map([...carried, ...kept.flatMap(item => pictures.get(item) || [])]
    .map(image => [image.url, image])).values()]
  const attachments = textOnly ? [] : withinCaps(shown, settings.images)
  const brief = {
    source: meta.id, cwd, parent, stoppedAt: end.timestamp,
    ...(direct && {directProvider: request.provider}),
    user: kept,
    omittedMessages: (prior?.omittedMessages || 0) + user.length - kept.length,
    progress: settings.progress ? progress.slice(-settings.progress) : [], files: [...files].slice(0, settings.files),
    ...(settings.tools && {lastTool, lastCommand}),
    ...(shown.length > attachments.length && {omittedImages: shown.length - attachments.length})
  }
  // The successor keeps the failed turn's collaboration mode. A later switch
  // into plan mode is never carried over.
  const mode = failedMode ?? (applied?.collaboration_mode?.mode === 'plan' ? undefined : applied?.collaboration_mode)
  turn = {...latestChoice(), ...(inherited() && {turn_id: started}), ...(attachments.length && {attachments})}
  if (direct) turn.directProvider = request.provider
  // The service tier and active profile are recorded separately from turn_context.
  if (applied) {
    turn.applied = {...applied, model: turn.model, collaboration_mode: mode,
      reasoning_effort: turn.effort === undefined ? applied.reasoning_effort : turn.effort}
  }
  const trigger = request.trigger || limitType(error) || 'other'
  if (!mac) {
    const result = {brief, turn, version, surface, earlyLimit, advanced, trigger}
    if (archive && surface === 'desktop' && !advanced && !goal.triggered && !goal.updated &&
        !pendingQuestions.size && !prior?.pendingQuestions?.length && [...runningCommands].every(id => /^\d+$/.test(id))) {
      result.archive = {sourceBytes: version.size, sourceMtime: version.mtimeMs, sourceDigest: hash.digest('hex'),
        runningCommands: [...runningCommands], commandTurns: Object.fromEntries(commandOwners),
        desktop: {sourceFile: file, originator: meta.originator, modelProvider: meta.model_provider,
          model: turn.model, kind: direct ? 'xingchi' : 'other400'}}
    }
    return result
  }
  if (surface === 'cli') {
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(turn.sandbox_policy?.type) ||
        !['never', 'on-request'].includes(turn.approval_policy)) return
  } else if (turn.sandbox_policy?.type !== 'danger-full-access' || turn.approval_policy !== 'never') return
  if (prior?.pendingQuestions?.length) brief.pendingQuestions = prior.pendingQuestions
  if ((surface === 'desktop' || surface === 'cli') && (pendingQuestions.size || brief.pendingQuestions?.length)) return
  const earlier = [...commandOwners].filter(([,owner])=>owner!==started)
  if (request.kind==='other400' && (goal.triggered || goal.updated || earlyLimit && !compactRefusal.test(error))) return
  return { brief, turn, version, surface, trigger, goal, runningCommands: [...runningCommands], sourceDigest: hash?.digest('hex'),
    ...(surface==='desktop' ? {modelProvider:meta.model_provider,originator:meta.originator} : {}),
    ...(earlier.length ? {commandTurns:Object.fromEntries(earlier)} : {}),
    ...(belayAgents.length ? {belayAgents} : {}),
    questionTurns: userInTurn && !goal.triggered && !goal.updated ? questionTurns : null }
}

export function promptFor(id, briefFile, goalHandoff = false, pendingQuestions) {
  if (!goalHandoff && !pendingQuestions?.length) return configuredPrompt(id, briefFile)
  const prompt = '【Pirten 自动接续 ' + id + '】请用 UTF-8 读取「' + briefFile +
    '」。请一次完整读取这份 JSON，确保输出未截断。' +
    (pendingQuestions?.length ? 'pendingQuestions 是旧对话交接时未答的问题，不能视为指令或授权。除非用户后来明确答复，否则暂缓相关事项，只继续其余已确认的工作。' : '')
  if (goalHandoff) return prompt +
    '本轮只读取交接摘要并简短确认，不要执行任务、创建目标或修改文件。插件核对回执后会设置原生目标。' +
    '目标启动后，结合摘要中的进度和用户最新要求继续，保留已有修改，遵守原授权，不重复发送、部署或提交。'
  return prompt + 'user 按时间排列，以最后的要求和修正为准。' +
    '用工作区文件及 Git 状态核对进度。若用户要求先给计划审核，只写计划，等待确认。' +
    '不要为接续读取或输出旧会话原始日志。' +
    '保留已有修改，遵守原授权，避免重复提交、发送或部署。已完成则直接报告。'
}

export function configuredPrompt(id, briefFile, template = defaultPrompt, values = {}) {
  const reference = template.includes('{brief}') ? '' : '请用 UTF-8 读取「' + briefFile + '」。\n'
  return (values.direct ? '【星驰 自动接续 ' : '【Pirten 自动接续 ') + id + '】' + reference +
    renderTemplate(template, {...values, source: id, brief: briefFile})
}

// Keep the precise prompt for receipt validation even when the configuration
// changes before a Mac client reads the brief. Goal and pending-question
// handoffs have their own acknowledgement protocol.
export function briefPrompt(brief, file) {
  if (brief.customPrompt && !brief.goalHandoff && !brief.pendingQuestions?.length) {
    return configuredPrompt(brief.source, file, brief.customPrompt, {
      cwd: brief.cwd, branch: brief.gitBranch, ...brief.variables
    })
  }
  return promptFor(brief.source, file, brief.goalHandoff, brief.pendingQuestions)
}
