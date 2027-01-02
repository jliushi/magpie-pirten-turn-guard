import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { continuation, inScope } from './config.mjs'
import { isModelRoute, samePath, selectedProviders } from './handoff.mjs'
import { protect } from './privacy.middleware.mjs'
import { assignReview, childIdle, reviewStatus } from './review.mjs'
import { isStopped } from './stop.mjs'
import { commitReplacement } from './subagent.mjs'
import { connect, logPosition, measure, permission, Sessions } from './worker-session.mjs'
import { watchWorker } from './worker-gateway.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const active = state => ['starting','running','cancelling','continuing','review-wait'].includes(state)
const questionPrefix = '【请主代理确认】'
const textInput = text => [{type:'text', text, text_elements:[]}]
const validId = id => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[47][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
const clean = text => protect(text, true, true, true)
const maxWorkers = 8
const day = 86_400_000

export class WorkerError extends Error {}
const refuse = message => { throw new WorkerError(message) }
function message(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 24000 || text.includes('\0')) refuse('任务内容需为 1 至 24000 个字符')
  return clean(text.trim())
}

function view(job) {
  const {id, thread, state, model, write, progress, result, counts, previous, issue, pending} = job
  return {id, thread, state, model, write, progress, result, counts, previous, issue,
    turn:job.turn, revision:job.revision ?? 0, updatedAt:job.updatedAt ?? job.at,
    ...(job.question && {question:job.question}),
    ...(job.changes?.length && {lastRequestId:job.changes.at(-1).id}),
    ...(job.reviews && {reviews:job.reviews}),
    ...(pending && {delivery:'unconfirmed'})}
}

// Only sanitize and retain public Codex messages. No command output, reasoning or tool arguments.
function collect(job, item) {
  if (item?.type !== 'agentMessage' || !item.text?.trim()) return
  const text = clean(item.text)
  if (item.phase === 'commentary') job.progress = text.slice(-2000)
  else if (job.reviewTask) job.reviewResult = text.slice(0, 48000)
  else job.result = text.slice(0, 48000)
}

// Keep a bounded public transcript even when several updates arrive between
// polls. The completed turn may also contain items already seen in notifications.
function remember(job, kind, text, id) {
  if (!text) return
  job.messages ??= []
  if (id && job.messages.some(entry => entry.id === id)) return
  job.messages.push({id, kind, text:text.slice(0,2000), truncated:text.length > 2000,
    turn:job.turn, at:Date.now()})
  if (job.messages.length > 20) job.messages.shift()
}

export class Workers {
  constructor({home, usage, settings, open = connect, metrics = measure, change = () => {}, idleMs = 120000}) {
    Object.assign(this, {home, usage, settings, open, metrics, change, idleMs})
    this.folder = path.join(home, 'pirten-handoff', 'workers')
    this.busy = new Map()
    this.bound = new Map()
    this.live = new Set()
    this.reviewTimers = new Map()
    this.waiters = new Set()
  }

  file(id) {
    if (!validId(id)) refuse('任务编号须为小写 UUID v4 或 v7')
    return path.join(this.folder, id + '.json')
  }

  async read(id) {
    try {
      const job = JSON.parse(await readFile(this.file(id), 'utf8'))
      if (job.id !== id) refuse('任务记录不匹配')
      return job
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }

  async save(job, {claim = false, refresh = false} = {}) {
    const file = this.file(job.id)
    const tmp = claim ? file : file + '.' + randomUUID() + '.tmp'
    job.at = Date.now()
    if (!refresh) {
      job.updatedAt = job.at
      job.revision = (job.revision ?? 0) + 1
    }
    await mkdir(this.folder, {recursive:true, mode:0o700})
    await writeFile(tmp, JSON.stringify(job), {mode:0o600, flag:'wx'})
    if (!claim) await commitReplacement(tmp, file)
    if (active(job.state)) this.live.add(job.id)
    else this.live.delete(job.id)
    if (job.state !== 'review-wait') this.clearReview(job.id)
    if (!refresh) for (const wake of this.waiters) wake(job.id)
    this.change(job)
    return view(job)
  }

  // A completion can precede turn/start's reply. Serialize just that job, never its siblings.
  async locked(id, action) {
    this.file(id)
    const work = (this.busy.get(id) || Promise.resolve()).catch(() => {}).then(action)
    this.busy.set(id, work)
    try { return await work } finally {
      if (this.busy.get(id) === work) this.busy.delete(id)
      if (!this.busy.size && !this.live.size && this.pool) {
        clearTimeout(this.timer)
        this.timer = setTimeout(() => { void this.close() }, this.idleMs)
        this.timer.unref?.()
      }
    }
  }

  async allowed(job) {
    const options = await this.settings()
    if (!options?.workerRoot || !path.isAbsolute(options.workerRoot)) refuse('请在百轮守护的独立子代理设置里指定允许的项目目录')
    if (!isModelRoute(job.model) || !selectedProviders(options).has(job.model.split('/')[0])) refuse('请选择已勾选的供应商和完整模型名')
    if (job.write && options.workerWrite !== true) refuse('当前仅允许只读任务')
    if (!path.isAbsolute(job.cwd) || !samePath(job.cwd, await realpath(job.cwd)) ||
        !(await stat(job.cwd)).isDirectory()) refuse('工作目录无效')
    const root = await realpath(options.workerRoot)
    const relative = path.relative(root, job.cwd)
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
        samePath(root, path.parse(root).root)) refuse('工作目录超出允许的项目范围')
    if (options.stopOnRejection !== false && await isStopped(this.home, options.resumeAfterStop)) refuse('平台限制，已暂停派遣')
    return options
  }

  async sessions() {
    clearTimeout(this.timer)
    if (!this.pool) {
      const pending = this.open(this.home).then(server => {
        const pool = new Sessions(server)
        server.onEvent((method, params) => {
          if (this.pool !== pending || !['turn/completed','item/completed','turn/started'].includes(method)) return
          const id = this.bound.get(params?.threadId)?.id
          if (id) void this.locked(id, () => this.event(id, method, params)).catch(() => this.live.delete(id))
        })
        server.exited.then(() => {
          if (this.pool !== pending) return
          this.pool = undefined
          this.unbindAll()
          this.live.clear()
        })
        return pool
      })
      this.pool = pending
      pending.catch(() => { if (this.pool === pending) this.pool = undefined })
    }
    return this.pool
  }

  async close() {
    clearTimeout(this.timer)
    for (const id of this.reviewTimers.keys()) this.clearReview(id)
    const current = this.pool
    this.pool = undefined
    this.unbindAll()
    this.live.clear()
    if (current) await (await current).server.close()
  }

  reserve(id) {
    if (this.live.has(id)) return
    if (this.live.size >= maxWorkers) refuse('已有 8 项任务在运行')
    this.live.add(id)
  }

  unbind(thread) {
    this.bound.get(thread)?.close()
    this.bound.delete(thread)
  }

  unbindAll() {
    for (const thread of this.bound.keys()) this.unbind(thread)
  }

  bind(job, pool) {
    const {id, thread} = job
    const route = watchWorker(job, async () => {
      // A gateway failure can be followed by an internal Codex retry. Read
      // only the bound server, and deliver only a verified terminal turn.
      const saved = await this.read(id)
      if (saved?.thread !== thread || this.bound.get(thread) !== route) return
      if (saved.state === 'starting' || (saved.state === 'running' && saved.pending)) return true
      if (!saved.turn || !['running','cancelling'].includes(saved.state)) return
      const {thread:current} = await pool.server.call('thread/read', {threadId:thread, includeTurns:true})
      const turn = current?.turns?.at(-1)
      if (current?.id !== thread || current.sessionId !== thread || current.attachedToThreadId !== saved.parent ||
          current.threadSource !== 'pirten_worker' || turn?.id !== saved.turn) return
      if (turn.status === 'inProgress') return true
      if (!['completed','failed','interrupted'].includes(turn.status)) return
      await this.locked(id, async () => {
        if (this.bound.get(thread) === route) await this.event(id, 'turn/completed', {threadId:thread, turn})
      })
    })
    // Each binding lives for one worker turn. Keep its scan state in memory
    // only, so a restart can replay from the original job cursor.
    route.metrics = {}
    this.bound.set(thread, route)
  }

  async spawn({id, task, cwd, model, write = false}, signal) {
    return this.locked(id, async () => {
      if (typeof write !== 'boolean' || typeof cwd !== 'string' || !path.isAbsolute(cwd)) refuse('请指定项目绝对路径和读写方式')
      const job = {id, model, write, cwd:await realpath(cwd), task:message(task), changes:[], state:'starting'}
      job.signature = digest([job.model, job.write, job.cwd, job.task])
      const found = await this.read(id)
      if (found) {
        if (found.signature !== job.signature) refuse('此任务编号已经用于另一项任务')
        return this.statusLocked(found)
      }
      await this.allowed(job)
      this.reserve(id)
      try {
        await this.save(job, {claim:true})
        return await this.begin(job, job.task, signal)
      } catch (error) { this.live.delete(id); throw error }
    })
  }

  async begin(job, text, signal) {
    try {
      const pool = await this.sessions()
      const created = await pool.create(job)
      Object.assign(job, created, {state:'starting', turn:null, cursor:await logPosition(this.usage)})
      return await this.start(job, pool, text, signal)
    } catch (error) {
      return this.save({...job, state:'interrupted', issue:error instanceof WorkerError ? error.message :
        '创建或校验独立会话失败，未确认启动'})
    }
  }

  // Write intent before sending. On a timeout, look up the same turn; never resend automatically.
  async start(job, pool, text, signal) {
    await this.allowed(job)
    if (signal?.aborted) refuse('已取消派遣')
    this.reserve(job.id)
    Object.assign(job, {started:Date.now(), state:'starting', pending:randomUUID(), turn:null, measured:undefined,
      progress:undefined, issue:undefined, reviewAt:undefined, reviewResult:undefined, question:undefined})
    if (!job.reviewTask) job.result = undefined
    try { await this.save(job) } catch (error) { this.live.delete(job.id); throw error }
    this.bind(job, pool)
    try {
      const {turn} = await pool.server.call('turn/start', {threadId:job.thread, clientUserMessageId:job.pending,
        input:textInput(text), model:job.model, approvalPolicy:'never',
        permissions:job.reviewTask ? ':read-only' : permission(job)})
      if (!turn?.id) throw new Error('missing-turn')
      Object.assign(job, {turn:turn.id, state:'running', pending:undefined})
      if (['completed','failed','interrupted'].includes(turn.status)) return this.finish(job, turn)
    } catch {
      job.state = 'interrupted'
      job.issue = '未确认是否送达，请先查询进度，不要重发'
    }
    return this.save(job)
  }

  async event(id, method, params) {
    const job = await this.read(id)
    if (!job || job.thread !== params.threadId) return
    const turn = params.turn
    if (!job.turn && job.pending && turn?.id && ['turn/started','turn/completed'].includes(method)) {
      job.turn = turn.id
      job.pending = job.issue = undefined
      job.state = 'running'
    }
    if (!active(job.state) || job.state === 'review-wait' || !job.turn || job.turn !== (turn?.id || params.turnId)) return
    if (method === 'turn/completed') return this.finish(job, turn)
    if (params.item?.type === 'agentMessage') {
      collect(job, params.item)
      if (params.item.phase === 'commentary') remember(job, 'progress', job.progress, params.item.id)
    }
    else if (method !== 'turn/started') return
    await this.save(job)
  }

  async count(job) {
    const route = this.bound.get(job.thread)
    job.firstRequest ??= route?.first
    const info = await this.metrics(this.home, this.usage, job, route?.metrics).catch(() => undefined)
    if (info?.counts) job.counts = info.counts
    else if (job.counts) job.counts = {...job.counts, confirmed:false, met:false}
    return info
  }

  async finish(job, turn, {allowContinuation = true} = {}) {
    for (const item of turn.items || []) collect(job, item)
    const stopping = job.state === 'cancelling'
    job.state = turn.status === 'completed' ? 'completed' :
      turn.status === 'interrupted' ? 'cancelled' : 'failed'
    job.issue = job.state === 'failed' ? 'Codex 本轮失败' : undefined
    let info = await this.count(job)
    job.measured = info?.review && info.counts?.confirmed ? Date.now() : undefined
    const route = this.bound.get(job.thread)
    route?.close()
    if (route) route.metrics = undefined
    const answer = job.reviewTask ? job.reviewResult : job.result
    if (!stopping && !job.pending && job.state === 'completed' && answer?.trimStart().startsWith(questionPrefix)) {
      const question = answer.trimStart().slice(questionPrefix.length).trim()
      if (question) {
        job.state = 'needs-input'
        job.question = question
        remember(job, 'question', question, job.turn)
        if (job.reviewTask) job.reviewResult = undefined
        else job.result = undefined
        return this.save(job)
      }
    }
    if (job.state === 'completed') remember(job, job.reviewTask ? 'review' : 'result', answer, job.turn)
    if (allowContinuation && !stopping && job.state === 'failed' && !job.previous && !job.pending) {
      if (!info?.limit) {
        await sleep(600)
        info = await this.count(job)
      }
      const options = await this.allowed(job).catch(() => undefined)
      if (info?.limit && info.counts?.replies && options?.enabled !== false && options &&
          inScope(continuation(options), {child:true, trigger:info.trigger, compact:info.compact})) {
        remember(job, 'continuation', '会话已达上限，正在接续', job.thread)
        this.unbind(job.thread)
        void this.release(job.thread)
        job.previous = {thread:job.thread, counts:job.counts}
        job.state = 'continuing'
        job.firstRequest = undefined
        job.thread = job.turn = job.parent = job.counts = undefined
        await this.save(job)
        const text = ['原任务因供应商返回会话上限而中断。先核对工作区和 Git 状态，保留已有修改，完成剩余工作。已完成则直接报告，不重复执行。',
          ...(job.reviewTask ? [job.reviewTask] : [job.task, ...job.changes.map(change => change.text)]),
          job.progress && '最近进度\n' + job.progress, job.reviewTask ? job.reviewResult : job.result].filter(Boolean).join('\n\n')
        return this.begin(job, text)
      }
    }
    if (job.reviewTask) {
      if (job.reviewResult) {
        job.reviews ??= []
        job.reviews.push(job.reviewResult)
      }
      job.reviewTask = job.reviewResult = undefined
    }
    if (!stopping && !job.pending && job.state === 'completed' && !info?.counts?.met) {
      const options = await this.reviewSettings(job)
      if (options && job.started >= options.reviewSince) {
        job.state = 'review-wait'
        job.reviewAt = Date.now() + childIdle
        this.scheduleReview(job)
      }
    }
    return this.save(job)
  }

  async reviewSettings(job) {
    const options = await this.allowed(job).catch(() => undefined)
    if (options?.idleReview !== true || !Number.isSafeInteger(options.reviewSince) || options.reviewSince <= 0) return
    const repo = options.reviewRepo?.trim() || job.cwd
    // Only assign commits from the project explicitly delegated to this worker.
    if (!samePath(repo, job.cwd)) return
    return {reviewSince:options.reviewSince, providers:[...selectedProviders(options)]}
  }

  clearReview(id) {
    clearTimeout(this.reviewTimers.get(id))
    this.reviewTimers.delete(id)
  }

  scheduleReview({id, turn, reviewAt}) {
    this.clearReview(id)
    const timer = setTimeout(() => {
      this.reviewTimers.delete(id)
      void this.locked(id, () => this.review(id, turn)).catch(() => this.live.delete(id))
    }, Math.max(0, reviewAt - Date.now()))
    timer.unref?.()
    this.reviewTimers.set(id, timer)
  }

  async review(id, turn) {
    const job = await this.read(id)
    if (job?.state !== 'review-wait' || job.turn !== turn) return
    const settings = await this.reviewSettings(job)
    const info = await this.count(job)
    let status = settings && info?.review ? reviewStatus(info.review, job, settings, Date.now()) : 'unavailable'
    if (status === 'waiting') {
      // The Codex completion timestamp can be later than the notification.
      job.reviewAt = info.review.finished + childIdle
      this.scheduleReview(job)
      return this.save(job, {refresh:true})
    }
    if (status === 'due') {
      const ledger = path.join(this.home, 'pirten-handoff', 'reviews')
      const current = async () => {
        const saved = await this.read(id)
        return saved?.state === 'review-wait' && saved.turn === turn &&
          (await this.reviewSettings(job))?.reviewSince === settings.reviewSince
      }
      try {
        const pool = await this.attach(job)
        await mkdir(ledger, {recursive:true, mode:0o700})
        const submit = async (prompt, claim) => {
          if (!await claim()) return 'changed'
          job.reviewTask = prompt
          return this.start(job, pool, prompt)
        }
        // Siblings may pick the same commit before either writes its receipt.
        // Only retry a lost claim, never a turn that may have been submitted.
        for (let attempt = 0; attempt < maxWorkers; attempt++) {
          status = await assignReview(info.review, job.cwd, ledger, current, submit)
          if (typeof status !== 'string') return status
          if (status !== 'changed' || !await current()) break
        }
      } catch {
        if (job.state !== 'review-wait') return view(job)
        status = 'unavailable'
      }
    }
    job.state = 'completed'
    job.reviewAt = undefined
    if (!info?.counts?.met) job.issue = status === 'no-commit' ? '未达标，项目中没有待审提交' : '未达标，补审条件无法核实'
    return this.save(job)
  }

  async release(threadId) {
    const server = await this.pool?.then(pool => pool.server).catch(() => undefined)
    if (server && threadId) await server.call('thread/unsubscribe', {threadId}).catch(() => {})
  }

  // Only a previously acknowledged running turn can continue after host reload.
  // Reconciling a missing receipt or attaching for a user action cannot retry it.
  async attach(job, {cancelling = false, recovering = false} = {}) {
    const bound = this.bound.get(job.thread)?.id === job.id
    if (!cancelling || !bound) await this.allowed(job)
    const pool = await this.sessions()
    if (bound && this.bound.has(job.thread) && !job.pending) return pool
    const thread = bound && this.bound.has(job.thread)
      ? (await pool.server.call('thread/read', {threadId:job.thread, includeTurns:true})).thread
      : await pool.restore(job)
    if (thread.id !== job.thread || thread.sessionId !== job.thread ||
        thread.attachedToThreadId !== job.parent || thread.threadSource !== 'pirten_worker') refuse('原会话身份不匹配')
    if (!bound || !this.bound.has(job.thread)) this.bind(job, pool)
    const last = thread.turns.at(-1)
    const received = job.pending && last?.items?.some(item => item.type === 'userMessage' && item.clientId === job.pending)
    if (received) {
      job.turn = last.id
      job.pending = job.issue = undefined
    }
    if (last?.id && last.id === job.turn && !job.pending) {
      if (job.state === 'review-wait' && last.status === 'completed') return pool
      if (last.status === 'inProgress' && thread.status.type === 'active') {
        if (job.state !== 'cancelling') job.state = 'running'
        await this.save(job)
        return pool
      }
      if (['completed','failed','interrupted'].includes(last.status)) {
        if (received || active(job.state) || job.state === 'interrupted') {
          const allowContinuation = recovering && job.state === 'running' && !received
          await this.finish(job, last, {allowContinuation})
        }
        return pool
      }
    }
    if (last?.id === job.turn && job.pending && last.status === 'inProgress' && thread.status.type === 'active') {
      // An unacknowledged steer must not prevent the owner from stopping this turn.
      if (cancelling) return pool
      refuse('无法确认追加指令是否送达')
    }
    this.unbind(job.thread)
    job.state = 'interrupted'
    job.issue = '原任务已中断或送达情况不明，未重发'
    await this.save(job)
    refuse(job.issue)
  }

  async statusLocked(job, {recovering = false} = {}) {
    if (job.state === 'review-wait') return view(job)
    if (job.thread && (active(job.state) || job.pending) && (!this.bound.has(job.thread) || job.pending)) {
      try { await this.attach(job, {recovering}) } catch {
        return {...view(job), state:'interrupted', issue:'暂时无法核实任务状态，未重发'}
      }
    }
    if (!job.thread && active(job.state)) {
      job.state = 'interrupted'
      job.issue = '创建时中断，未重发'
      return this.save(job)
    }
    if (job.thread && job.state !== 'closed' && (!job.measured || !job.counts?.confirmed ||
        job.counts.firstTurnReplies == null || active(job.state)) &&
        Date.now() - (job.measured || 0) > 5000) {
      job.measured = Date.now()
      const info = await this.count(job)
      await this.save(job, {refresh:true})
      // Either event channel can be lost during a host restart. A matched
      // terminal record warrants a local read, never a new model request.
      const route = this.bound.get(job.thread)
      if (active(job.state) && info && job.turn && route?.metrics?.terminalTurn === job.turn) {
        route.recheck()
      }
    }
    return view(job)
  }

  async act(id, action, args = {}, signal) {
    return this.locked(id, async () => {
      const job = await this.read(id)
      if (!job) refuse('未找到该任务')
      if (action === 'status' || job.state === 'closed') {
        const snapshot = await this.statusLocked(job)
        if (args.history === true) snapshot.messages = job.messages ?? []
        return snapshot
      }
      if (job.state === 'review-wait' && ['cancel','close'].includes(action)) {
        job.state = 'completed'
        job.reviewAt = undefined
        await this.save(job)
        if (action === 'cancel') return view(job)
      }
      if (action === 'close') {
        if (active(job.state) || job.pending) await this.statusLocked(job)
        if (active(job.state) || job.pending) refuse('请先等待结束或取消任务，并核实送达状态')
        this.unbind(job.thread)
        await this.release(job.thread)
        return this.save({id, signature:job.signature, state:'closed', revision:job.revision})
      }
      if (action === 'cancel' && job.state === 'needs-input') {
        job.state = 'cancelled'
        job.question = job.reviewTask = undefined
        return this.save(job)
      }
      if (action === 'cancel' && !active(job.state) && !job.pending) return view(job)
      if (!job.thread) refuse('没有已创建的工作会话')
      const pool = await this.attach(job, {cancelling:action === 'cancel'})
      if (action === 'cancel') {
        if (!active(job.state) || job.state === 'cancelling') return view(job)
        if (!job.turn) refuse('无法确认活动轮次')
        await pool.server.call('turn/interrupt', {threadId:job.thread, turnId:job.turn})
        job.state = 'cancelling'
        const saved = await this.save(job)
        this.bound.get(job.thread)?.recheck()
        return saved
      }
      if (action !== 'send' || job.pending || job.state === 'cancelling') refuse('当前状态无法追加指令')
      const text = message(args.text)
      if (!validId(args.requestId)) refuse('请给这条追加指令提供唯一编号')
      const prior = job.changes.find(change => change.id === args.requestId)
      if (prior) {
        if (prior.text !== text) refuse('该追加编号已用于其他指令')
        return view(job)
      }
      if (args.replyTo && (job.state !== 'needs-input' || job.turn !== args.replyTo)) {
        refuse('待答问题已变化，请重新查看任务状态')
      }
      if (signal?.aborted) refuse('已取消追加')
      if (job.changes.reduce((n, c) => n + c.text.length, text.length) > 48000) refuse('追加内容过长')
      job.changes.push({id:args.requestId, text})
      remember(job, 'input', text, args.requestId)
      if (!active(job.state) || job.state === 'review-wait') return this.start(job, pool, text, signal)
      job.pending = args.requestId
      await this.save(job)
      try {
        const response = await pool.server.call('turn/steer', {threadId:job.thread, expectedTurnId:job.turn,
          input:textInput(text), clientUserMessageId:job.pending})
        if (response?.turnId !== job.turn) throw new Error('unconfirmed-steer')
        job.pending = undefined
      } catch { job.issue = '未确认追加是否送达，未重发' }
      return this.save(job)
    })
  }

  // Keep the calling Codex tool open until a child needs attention. The caller
  // owns this return channel, even when the host supplies no session ID.
  async run(jobs, timeout = 45000, signal) {
    if (!Array.isArray(jobs) || jobs.length < 1 || jobs.length > maxWorkers ||
        !Number.isInteger(timeout) || timeout < 0 || timeout > 120000) {
      refuse('请选择 1 至 8 项任务，最多等待 120000 毫秒')
    }
    const ids = new Set()
    for (const job of jobs) {
      if (!validId(job?.id) || ids.has(job.id)) refuse('每项任务需要一个不同的 UUID')
      ids.add(job.id)
      if (Object.keys(job).length === 1) continue
      if (job.task !== undefined) {
        if (typeof job.cwd !== 'string' || !path.isAbsolute(job.cwd) || !isModelRoute(job.model) ||
            job.text !== undefined || job.requestId !== undefined || job.replyTo !== undefined) refuse('新任务需要目录、模型和任务内容')
        message(job.task)
      } else {
        if (!validId(job.replyTo) || !validId(job.requestId) || job.cwd !== undefined ||
            job.write !== undefined || job.model !== undefined) refuse('答复需要原问题的轮次和新的追加编号')
        message(job.text)
      }
    }
    // Preserve successful siblings if another task is rejected or its receipt is lost.
    const initial = await Promise.all(jobs.map(async job => {
      try {
        if (job.task !== undefined) return await this.spawn(job, signal)
        if (job.replyTo) return await this.act(job.id, 'send', job, signal)
        const saved = await this.read(job.id)
        if (!saved) refuse('未找到该任务')
        return view(saved)
      } catch (error) {
        return {id:job.id, error:error instanceof WorkerError ? error.message : '执行状态待核实，请用原编号查询'}
      }
    }))
    const result = initial.some(job => job.error || job.delivery === 'unconfirmed')
      ? {jobs:initial, timedOut:false}
      : await this.wait([...ids], timeout, signal, {mode:'any'})
    result.waitingIds = result.jobs.filter(job => active(job.state)).map(job => job.id)
    return result
  }

  async wait(ids, timeout = 30000, signal, {mode = 'all', revisions} = {}) {
    if (!Array.isArray(ids) || !ids.length || ids.length > maxWorkers || !Number.isInteger(timeout) ||
        timeout < 0 || timeout > 120000) refuse('请选择 1 至 8 项任务，最多等待 120000 毫秒')
    if (!['all','any','update'].includes(mode)) refuse('等待方式无效')
    if (mode === 'update' && (!Array.isArray(revisions) || revisions.length !== ids.length ||
        revisions.some(n => !Number.isSafeInteger(n) || n < 0))) refuse('请按任务顺序传入各自的 revision')
    const until = Date.now() + timeout
    const unique = [...new Set(ids)]
    const snapshot = async id => {
      // A steer or review may be waiting for Codex while holding this job's
      // lock. Use its last atomic snapshot so siblings can still wake us.
      if (this.busy.has(id)) {
        const job = await this.read(id)
        if (job && active(job.state) && (timeout > 0 || job.pending)) return view(job)
      }
      return this.act(id, 'status')
    }
    // Subscribe before reading to catch even a completion during the snapshot.
    // A slower periodic check covers restarts and writers in another process.
    for (;;) {
      const change = new AbortController()
      const wake = id => { if (unique.includes(id)) change.abort() }
      this.waiters.add(wake)
      try {
        const jobs = await Promise.all(unique.map(snapshot))
        const ready = jobs.filter(job => !active(job.state))
        const changed = mode === 'update' && jobs.some(job => job.revision !== revisions[ids.indexOf(job.id)])
        if (changed || ready.length === jobs.length || (mode === 'any' && ready.length) ||
            ready.some(job => job.state === 'needs-input')) return {jobs, timedOut:false}
        if (Date.now() >= until || signal?.aborted) return {jobs, timedOut:true}
        const listener = signal ? AbortSignal.any([signal, change.signal]) : change.signal
        try { await sleep(Math.min(5000, until - Date.now()), undefined, {signal:listener}) }
        catch (error) {
          if (signal?.aborted) return {jobs, timedOut:true}
          if (!change.signal.aborted) throw error
        }
      } finally { this.waiters.delete(wake) }
    }
  }

  async expire() {
    for (const name of await readdir(this.folder).catch(() => [])) {
      const id = name.slice(0,-5)
      if (!name.endsWith('.json') || !validId(id) || this.live.has(id) || this.busy.has(id)) continue
      await this.locked(id, async () => {
        const job = await this.read(id)
        if (job && !active(job.state) && Date.now() - job.at > day) await rm(this.file(id), {force:true})
      })
    }
  }

  async recover() {
    const names = await readdir(this.folder).catch(() => [])
    for (const name of names) {
      if (!name.endsWith('.json') || !validId(name.slice(0,-5))) continue
      const id = name.slice(0,-5)
      await this.locked(id, async () => {
        const job = await this.read(id)
        if (!job) return
        if (job.state === 'review-wait') {
          this.live.add(id)
          this.scheduleReview(job)
          this.change(job)
          return
        }
        if (active(job.state)) {
          const current = await this.statusLocked(job, {recovering:true})
          if (current.state !== 'interrupted') return
          this.change(current)
        } else if (Date.now() - job.at > day) await rm(this.file(id), {force:true})
        else {
          // Recheck the previous version's cached totals for the status page.
          // Recovery must not extend retention or reopen a finished task.
          if (job.thread && job.counts && job.counts.firstTurnReplies == null) await this.count(job)
          this.change(job)
        }
      }).catch(() => {})
    }
  }
}
