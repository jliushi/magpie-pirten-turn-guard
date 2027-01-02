import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { assignReview, deliver, directReview, finishReviews, indexResponse, responseIndex, reviewScanner, summarize } from '../review.mjs'
import { scanLog, usageArchives } from '../logs.mjs'

const uuid = n => '01a22222-aaaa-7000-8000-' + String(n).padStart(12, '0')
const root = uuid(1), id = uuid(2), turn = uuid(3)
const model = 'pirten/model'
const time = Date.now() - 3600_000
const event = (type, payload) => ({timestamp: new Date(time).toISOString(), type, payload})
const usage = i => ({session:root, agent:'codex', kind:'collab_spawn', status:200, ep:'/v1/responses',
  provider:'pirten', req:model, response_id:'reply-' + i, up_parts:{tools:1}})
const token = i => event('token_usage_record', {session_id:root, thread_id:id, turn_id:turn,
  response_id:'reply-' + i, model})
const context = {cwd: 'C:/work', turn_id:turn, model, approval_policy:'on-request', sandbox_policy:{type:'workspace-write'}}
const source = {subagent:{thread_spawn:{parent_thread_id:root}}}
const events = [
  event('session_meta', {id, session_id:root, source, thread_source:'subagent', originator:'codex-tui', model_provider:'magpie'}),
  event('event_msg', {type:'task_started', turn_id:turn}),
  event('turn_context', context),
  event('response_item', {type:'message', role:'user', content:[{text:'检查支付'}]}),
  event('response_item', {type:'function_call', call_id:'a'}),
  token(1),
  event('response_item', {type:'function_call_output', call_id:'a'}),
  token(2),
  event('event_msg', {type:'task_complete', turn_id:turn})
]
const lines = items => items.map(item => JSON.stringify(item) + '\n').join('')
function index() {
  const map = new Map()
  for (const row of [usage(1), usage(2)]) indexResponse(map, row)
  return map
}

async function repo(t) {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pirten-native-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  const git = (...args) => execFileSync('git', ['-C', home, '-c', 'core.hooksPath=NUL',
    '-c', 'user.name=Offline', '-c', 'user.email=offline@example.invalid', ...args], {windowsHide:true, stdio:'ignore'})
  git('init')
  git('commit', '--allow-empty', '--no-gpg-sign', '-m', 'offline')
  return home
}

test('live review index matches full replay across appends, conflicts, partial writes and rotation', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-log-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const file = path.join(dir, 'usage.jsonl'), cache = {keepOpen: true}
  t.after(() => cache.reader?.close())
  async function check() {
    const expected = new Map(), limits = new Set()
    for (const name of [...await usageArchives(file), file]) {
      await scanLog(name, row => indexResponse(expected, row, limits))
    }
    const actual = await responseIndex(file, cache)
    assert.deepEqual(actual, expected)
    assert.deepEqual(cache.exhausted, limits)
    return actual
  }
  await writeFile(file, '\0' + lines([usage(1)]))
  const first = await check()
  const limit = {...usage(2), status:400, upstream_status:400, err:'本会话累计调用已达 140 次上限'}
  const tail = Buffer.from(lines([{...usage(4), note:'中文'}]))
  await appendFile(file, lines([limit, usage(3), {...usage(3), session:id}]))
  await appendFile(file, tail.subarray(0,-4))
  assert.equal(await check(), first)
  assert.equal(first.get('reply-3'), null)
  assert.equal(cache.exhausted.size, 1)
  assert.equal(first.has('reply-4'), false)
  await appendFile(file, tail.subarray(-4))
  await appendFile(file, lines([{...usage(1), req:'pirten/other'}]))
  assert.equal(await check(), first)
  assert.equal(first.get('reply-1'), null)
  await writeFile(file, lines(Array.from({length:10}, (_,i) => usage(i+10))))
  await check()
  assert.equal(cache.exhausted.size, 0)
  await writeFile(file, lines([usage(8)]))
  await check()
  const archive = path.join(dir, 'usage-archive')
  await mkdir(archive)
  await rename(file, path.join(archive, 'usage-1.jsonl'))
  await writeFile(file, lines([{...usage(8), session:id}, usage(9)]))
  assert.equal((await check()).get('reply-8'), null)
  await rm(file)
  assert.deepEqual([...(await responseIndex(file, cache)).keys()], ['reply-8'])
})

test('a truncated archive cannot contribute partial replies or a session limit to idle review', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-truncated-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const file = path.join(dir,'usage.jsonl'), archive = path.join(dir,'usage-archive')
  await mkdir(archive)
  await writeFile(file,lines([usage(1)]))
  const refusal = {...usage(3),status:400,upstream_status:400,err:'本会话累计调用已达 140 次上限'}
  const bytes = gzipSync(lines([usage(2),refusal,{note:'z'.repeat(65536)}]))
  const name = path.join(archive,'usage-1.jsonl.gz')
  await writeFile(name,bytes.subarray(0,-4))
  const cache = {}
  assert.deepEqual([...(await responseIndex(file,cache)).keys()],['reply-1'])
  assert.equal(cache.exhausted.size,0)
  await writeFile(name,bytes)
  assert.deepEqual([...(await responseIndex(file,cache)).keys()].sort(),['reply-1','reply-2'])
  assert.equal(cache.exhausted.size,1)
})

test('the archive inventory is reusable only after missing files return and tracking is saved', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'review-archive-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  const folder = path.join(home,'archived_sessions')
  await mkdir(folder)
  const file = path.join(folder,'rollout-test-'+id+'.jsonl'), log = path.join(home,'usage.jsonl')
  const tracking = path.join(home,'pirten-handoff','subagents.json')
  await writeFile(path.join(home,'state_5.sqlite'),'')
  await writeFile(log,lines([usage(1),usage(2)]))
  let updated = time, visits = 0
  const lookup = async (_home,_since,_children,archive) => {
    archive.seen = id + ':' + updated
    if (archive.seen === archive.complete) return []
    visits++
    return [{id,rollout_path:file,archived:1,updated_at_ms:updated,thread_source:'subagent',source:JSON.stringify(source)}]
  }
  const scan = reviewScanner(home,log,{lookup,send:async () => assert.fail('archived child')})
  async function check(active = true) {
    await scan({reviewSince:1,providers:['pirten']},[['offline']],()=>active)
    return JSON.parse(await readFile(tracking,'utf8')).threads[id]
  }
  assert.equal((await check()).review,'missing')
  await writeFile(file,lines(events))
  assert.equal((await check(false)).review,'missing')
  assert.equal((await check()).review,'archived')
  assert.equal((await check()).byProvider.pirten.replies,2)
  assert.equal(visits,3)
  updated++
  assert.equal((await check()).updatedAt,updated)
  assert.equal(visits,4)
})

test('a failed child waits for late usage, then skips unchanged history until the next turn', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'review-failed-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  const folder = path.join(home,'sessions')
  await mkdir(folder)
  const file = path.join(folder, 'rollout-test-' + id + '.jsonl'), log = path.join(home,'usage.jsonl')
  const tracking = path.join(home,'pirten-handoff','subagents.json')
  const lookup = async () => [{id, rollout_path:file, updated_at_ms:time, thread_source:'subagent', source:JSON.stringify(source)}]
  const cache = {}
  const scan = reviewScanner(home,log,{lookup,cache})
  const check = async () => {
    await scan({reviewSince:1,providers:['pirten']},[],()=>true)
    return JSON.parse(await readFile(tracking,'utf8')).threads[id]
  }
  await writeFile(path.join(home,'state_5.sqlite'),'')
  // A newly opened child can have metadata before its first task.
  await writeFile(file,lines([events[0]]))
  assert.equal((await check()).review,'waiting')
  const failed = structuredClone(events)
  failed.at(-1).payload.error = {message:'HTTP 400'}
  await writeFile(file,lines(failed))
  await writeFile(log,lines([usage(1)]))
  assert.equal((await check()).unmatchedReplies,1)
  await appendFile(log,lines([usage(2)]))
  const complete = await check()
  assert.equal(complete.review,'error')
  assert.equal(complete.byProvider.pirten.replies,2)
  const cursor = cache.cursor
  await appendFile(log,lines([usage(3)]))
  assert.deepEqual(await check(),complete)
  assert.equal(cache.cursor,cursor)
  // The file can grow before the thread index gets a new timestamp.
  await appendFile(file,lines([...events.slice(1,4),token(3),events.at(-1)]).replaceAll(turn,uuid(11)))
  const next = await check()
  assert.equal(next.review,'due')
  assert.equal(next.byProvider.pirten.replies,3)
})

test('a root waiting for its last response can defer earlier arrivals until that response is available', async () => {
  const main = [event('session_meta',{id:root,source:'cli',originator:'codex-tui',model_provider:'magpie'}),
    ...events.slice(1,4), ...[1,2,3].map(i => event('token_usage_record',{...token(i).payload,thread_id:root})),
    events.at(-1)]
  const map = new Map(), dependencies = {}
  indexResponse(map,{...usage(1),kind:undefined})
  assert.equal(await summarize(main,root,map,{},undefined,dependencies),undefined)
  assert.deepEqual(dependencies,{finalResponse:'reply-3'})
  indexResponse(map,{...usage(2),kind:undefined})
  assert.equal(await summarize(main,root,map),undefined)
  indexResponse(map,{...usage(3),kind:undefined})
  const target = await summarize(main,root,map)
  assert.equal(target.replies,3)
  assert.equal(target.turn,turn)
  const child = {}
  await summarize(events,id,new Map(),{},undefined,child)
  assert.deepEqual([...child.replies.keys()],['reply-1','reply-2'])
})

test('a late root response must match the actual selected provider before idle review', async t => {
  const home = await repo(t), folder = path.join(home,'sessions')
  await mkdir(folder)
  const file = path.join(folder,'rollout-test-'+root+'.jsonl'), log = path.join(home,'usage.jsonl')
  const main = [event('session_meta',{id:root,source:'cli',originator:'codex-tui',model_provider:'magpie'}),
    ...events.slice(1,4),event('token_usage_record',{...token(1).payload,thread_id:root}),events.at(-1)]
  await writeFile(path.join(home,'state_5.sqlite'),'')
  await writeFile(log,'')
  await writeFile(file,lines(main))
  await utimes(file,new Date(time),new Date(time))
  const lookup = async () => [{id:root,rollout_path:file,updated_at_ms:time,thread_source:'user'}]
  const sent = []
  const scan = reviewScanner(home,log,{lookup,send:async (_home,_commands,target) => {
    sent.push(target.provider)
    return 'submitted'
  }})
  const check = () => scan({reviewSince:1,reviewRepo:home,providers:['pirten']},[['offline']],()=>true)
  await check()
  await appendFile(log,lines([{...usage(1),kind:undefined,provider:'myag'}]))
  await check()
  assert.deepEqual(sent,[])
  await writeFile(log,lines([{...usage(1),kind:undefined}]))
  await check()
  assert.deepEqual(sent,['pirten'])
})

test('Windows review counts a desktop openai child only with matched Magpie responses', async () => {
  const history = structuredClone(events)
  const meta = history[0].payload
  Object.assign(meta, {model_provider:'openai', originator:'codex_work_desktop'})
  const map = new Map()
  const ep = '/backend-api/codex/responses → /v1/responses'
  indexResponse(map, {...usage(1), ep})
  assert.equal(await summarize(history, id, map), undefined)
  indexResponse(map, {...usage(2), ep})
  const target = await summarize(history, id, map)
  assert.equal(target?.modelProvider, 'openai')
  assert.equal(target.provider, 'pirten')
  assert.equal(target.replies, 2)
  meta.originator = 'codex-tui'
  assert.equal(await summarize(history, id, map), undefined)
})

test('native review counts only correlated responses and a complete tool round trip', async () => {
  const record = {}
  const map = index()
  const target = await summarize(events, id, map, record)
  assert.equal(target.parent, root)
  assert.deepEqual(record.byProvider.pirten, {replies:2, questions:1, missingQuestions:1, missingReplies:13,
    tools:true, pair:true})
  assert.deepEqual(target.permissions, {approvalPolicy:'on-request', permissions:':workspace'})
  assert.doesNotMatch(JSON.stringify(record), /检查支付/)
  indexResponse(map, {...usage(1), provider:'other'})
  assert.equal(await summarize(events, id, map), undefined)
  assert.equal(await summarize([...events, event('event_msg', {type:'turn_aborted'})], id, index()), undefined)
  assert.equal(await summarize(events, id, index(), {parent:uuid(9)}), undefined)
  const v2 = structuredClone(events)
  v2[0].payload.multi_agent_version = 'v2'
  assert.equal((await summarize(v2, id, index())).direct, false)
})

test('desktop reviews require an activity guard and unknown successors still need an owner', async t => {
  const home = await repo(t)
  const folder = path.join(home, 'sessions'), links = path.join(home, 'pirten-handoff', 'successors')
  await mkdir(folder)
  await mkdir(links, {recursive:true})
  const file = path.join(folder, 'rollout-test-' + root + '.jsonl')
  const log = path.join(home, 'usage.jsonl')
  await writeFile(path.join(home, 'state_5.sqlite'), '')
  const replies = Array.from({length:83}, (_,i) => ({...usage(i+1), kind:undefined}))
  await writeFile(log, lines(replies))
  const map = new Map()
  for (const row of replies) indexResponse(map, row)
  const lookup = async () => [{id:root, rollout_path:file, updated_at_ms:time, thread_source:'user'}]
  const unexpected = () => assert.fail('review must not claim, resume, or start a desktop thread')
  for (const [originator, surface] of [['Codex Desktop'], ['codex_work_desktop'], ['pirten_guard'],
    ['pirten_guard','desktop'], ['pirten_guard','cli']]) {
    if (surface) await writeFile(path.join(links, root+'.json'), JSON.stringify({surface}))
    const history = [event('session_meta',{id:root, originator, source:'vscode', model_provider:'magpie'}),
      ...events.slice(1,4), ...replies.map((_,i) => event('token_usage_record', {...token(i+1).payload, thread_id:root})),
      events.at(-1)]
    await writeFile(file, lines(history))
    await utimes(file, new Date(time), new Date(time))
    const target = await summarize(history, root, map, {}, home)
    assert.equal(target.replies, 83)
    assert.equal(target.questions, 1)
    const unknown = originator === 'pirten_guard' && !surface
    assert.equal(target.desktop, !unknown && surface !== 'cli')
    let calls = 0
    const send = async (...args) => {
      calls++
      if (surface === 'cli') return 'submitted'
      return deliver(...args, {availability:async () => () => false, open:unexpected})
    }
    await reviewScanner(home, log, {lookup,send})({reviewSince:1,reviewRepo:home,providers:['pirten']},[['offline']],()=>true)
    assert.equal(calls, unknown ? 0 : 1, originator + '/' + surface)
    if (surface === 'cli') continue
    assert.equal(await directReview({call:unexpected},false,target,file,'review',unexpected),
      unknown ? 'owner-required' : 'desktop-busy')
    const methods = []
    const proxy = {call: async method => {
      methods.push(method)
      if (method === 'thread/queue/list') return {data:[]}
      if (method === 'thread/read') return {thread:{status:{type:'notLoaded'}}}
      unexpected()
    }}
    assert.equal(await directReview(proxy,true,target,file,'review',unexpected),'not-writable')
    assert.deepEqual(methods, ['thread/queue/list','thread/read'])
  }
  assert.deepEqual(await readdir(path.join(home,'pirten-handoff','reviews')), [])
})

test('an idle desktop retries after 30 seconds, submits once and yields its own turn when the user returns', async t => {
  const home = await repo(t)
  const folder = path.join(home, 'sessions'), ledger = path.join(home, 'pirten-handoff', 'reviews')
  await mkdir(folder)
  const file = path.join(folder, 'rollout-test-' + root + '.jsonl'), log = path.join(home, 'usage.jsonl')
  const fake = path.join(home, 'local.mjs'), calls = path.join(home, 'calls')
  const next = uuid(6)
  const replies = Array.from({length:83}, (_,i) => ({...usage(i+1), kind:undefined}))
  await writeFile(path.join(home, 'state_5.sqlite'), '')
  await writeFile(log, lines(replies))
  await writeFile(file, lines([event('session_meta',{id:root, originator:'Codex Desktop', source:'vscode', model_provider:'magpie'}),
    ...events.slice(1,4), ...replies.map((_,i) => event('token_usage_record', {...token(i+1).payload,thread_id:root})),
    events.at(-1)]))
  await utimes(file, new Date(time), new Date(time))
  await writeFile(fake, `
    import {createInterface} from 'node:readline'
    import {appendFileSync} from 'node:fs'
    const {file,calls,root,model,turn,next} = JSON.parse(process.argv[2])
    const send = message => console.log(JSON.stringify(message))
    const thread = {id:root, sessionId:root, model, modelProvider:'magpie', status:{type:'idle'}, canAcceptDirectInput:true}
    let latest = turn
    createInterface({input:process.stdin}).on('line', line => {
      const {method,id,params} = JSON.parse(line)
      appendFileSync(calls, JSON.stringify({method,params})+'\\n')
      if (!id) return
      let result = {}
      if (method === 'thread/queue/list') result = {data:[]}
      if (method === 'thread/resume' || method === 'thread/read') result = {thread}
      if (method === 'thread/turns/list') result = {data:[{id:latest,status:latest === turn ? 'completed':'interrupted'}]}
      if (method === 'turn/start') {
        latest = next
        appendFileSync(file,JSON.stringify({type:'turn_context',payload:{turn_id:next,model,approval_policy:'never',
          sandbox_policy:{type:'read-only'}}})+'\\n')
        result = {turn:{id:next}}
        send({method:'turn/started',params:{threadId:root,...result}})
      }
      if (method === 'turn/interrupt') send({method:'turn/completed',params:{threadId:root,turn:{id:next}}})
      send({id,result})
    })
  `)
  let clock = Date.now(), free = false
  const lookup = async () => [{id:root, rollout_path:file, updated_at_ms:time, thread_source:'user'}]
  const scan = reviewScanner(home, log, {lookup, now:()=>clock,
    send:(...args)=>deliver(...args, {availability:async () => () => free})})
  const run = () => scan({reviewSince:1,reviewRepo:home,providers:['pirten']},
    [[process.execPath, fake, JSON.stringify({file,calls,root,model,turn,next})]],()=>true)
  await run()
  assert.deepEqual(await readdir(ledger), [])
  free = true
  clock += 30_000
  await run()
  free = false
  await finishReviews()
  const history = (await readFile(calls, 'utf8')).trim().split('\n').map(JSON.parse)
  const params = method => history.filter(x=>x.method===method).map(x=>x.params)
  assert.equal(params('thread/resume').length, 1)
  assert.equal(params('thread/queue/list').length, 2)
  assert.equal(params('turn/start').length, 1)
  assert.deepEqual(params('turn/start')[0].sandboxPolicy, {type:'readOnly', networkAccess:false})
  assert.deepEqual(params('turn/interrupt'), [{threadId:root,turnId:next}])
  assert.deepEqual(params('thread/settings/update'), [{threadId:root,approvalPolicy:'on-request',permissions:':workspace'}])
  assert.equal((await readdir(ledger)).length, 2)
})

test('a new writer or user queue between preflight and submission wins without consuming a review', async t => {
  const home = await repo(t)
  const ledger = path.join(home,'reviews')
  await mkdir(ledger)
  const target = {...await summarize(events, id, index()), desktop:true, parent:undefined, thread:root}
  const thread = {id:root, sessionId:root, modelProvider:'magpie', model, status:{type:'idle'}, canAcceptDirectInput:true}
  for (const scenario of ['changed','queued','active','claim']) {
    const calls = []
    let free = true
    const open = async (_command,_env,work) => work({close:async()=>{}, call:async method=>{
      calls.push(method)
      if (method === 'thread/queue/list') {
        if (calls.length > 1 && scenario === 'active') free = false
        return {data:calls.length > 1 && scenario === 'queued' ? [{}] : []}
      }
      if (method === 'thread/resume') return {thread}
      if (method === 'thread/turns/list') return {data:[{id:turn,status:'completed'}]}
      assert.fail(method)
    }})
    let checks = 0
    const status = await assignReview(target, home, ledger, () => {
      if (scenario === 'claim' && ++checks === 2) free = false
      return true
    }, (...args) =>
      deliver(home,[['fake']],target,'',...args,()=>scenario !== 'changed',{open,availability:async()=>()=>free}))
    assert.equal(status, scenario === 'queued' ? 'queued-pending' : 'desktop-busy')
    if (scenario === 'changed') assert.ok(!calls.includes('thread/resume'))
    assert.ok(!calls.includes('turn/start'))
    assert.deepEqual(await readdir(ledger), [])
  }
})

test('review receipts are shared across workers, released on cancellation and retained after an ambiguous send', async t => {
  const home = await repo(t)
  const ledger = path.join(home, 'reviews')
  await mkdir(ledger)
  const target = {thread:id, turn}
  let checks = 0
  await assignReview(target, home, ledger, () => ++checks < 2, async (_, claim) => assert.equal(await claim(), false))
  assert.deepEqual(await readdir(ledger), [])
  let claimed = 0
  const send = async (_, claim) => {
    if (await claim()) claimed++
    return 'unconfirmed'
  }
  await Promise.all([id, uuid(5)].map(thread => assignReview({thread, turn}, home, ledger, () => true, send)))
  assert.equal(claimed, 1)
  assert.equal((await readdir(ledger)).length, 2)
  await assignReview(target, home, ledger, () => true, send)
  assert.equal(claimed, 1)
})

test('a native review requires an idle writable thread and restores only that completed read-only turn', async t => {
  const home = await repo(t)
  const file = path.join(home, 'rollout.jsonl')
  const target = await summarize(events, id, index())
  const next = uuid(4)
  const thread = {id, modelProvider:'magpie', model, sessionId:root, parentThreadId:root,
    status:{type:'idle'}, canAcceptDirectInput:true}
  let queued = true, started = false, restored
  const server = {
    holdForTurn() { this.finished = Promise.resolve() },
    async call(method, params) {
      if (method === 'thread/queue/list') return {data:queued ? [{}] : []}
      if (method === 'thread/read') return {thread}
      if (method === 'thread/turns/list') return {data:[{id:started ? next : turn, status:'completed'}]}
      if (method === 'turn/start') {
        assert.deepEqual(params.sandboxPolicy, {type:'readOnly', networkAccess:false})
        assert.equal(params.approvalPolicy, 'never')
        started = true
        await writeFile(file, lines([event('turn_context', {turn_id:next, model, approval_policy:'never',
          sandbox_policy:{type:'read-only'}})]))
        return {turn:{id:next}}
      }
      if (method === 'thread/settings/update') restored = params
      else assert.fail(method)
    }
  }
  const submit = () => directReview(server, true, target, file, 'review', () => true)
  assert.equal(await submit(), 'queued-pending')
  queued = false
  thread.canAcceptDirectInput = false
  assert.equal(await submit(), 'not-writable')
  thread.canAcceptDirectInput = true
  assert.equal(await submit(), 'submitted')
  await server.finished
  assert.deepEqual(restored, {threadId:id, ...target.permissions})
})

for (const upstream of ['gpt-6.3-astra', 'Gemini-3-pro', 'other-model', undefined])
test('after two child turns the tool-only shortfall reserves ten replies for ' + (upstream || 'an unknown route'), async t => {
  const home = await repo(t)
  const pathRoot = path.join(home, 'sessions')
  await mkdir(pathRoot)
  const file = path.join(pathRoot, 'rollout-test-' + id + '.jsonl')
  const log = path.join(home, 'usage.jsonl')
  await writeFile(path.join(home, 'state_5.sqlite'), '')
  await writeFile(log, lines(Array.from({length:100}, (_,i) => ({...usage(i+1),model:upstream,up_parts:{}}))))
  const lookup = async () => [{id, rollout_path:file, updated_at_ms:time, thread_source:'subagent', source:JSON.stringify(source)}]
  for (const [count, status] of [
    [90,'due'],[91,'near-limit'],[99,'near-limit'],[100,'limit']
  ]) {
    const first = JSON.parse(JSON.stringify(events).replaceAll(turn,uuid(7)))
    await writeFile(file, lines([...first, ...events.slice(1,4), ...Array.from({length:count-2}, (_,i) => token(i+3)), events.at(-1)]))
    await utimes(file, new Date(time), new Date(time))
    await reviewScanner(home,log,{lookup})({reviewSince:1,reviewRepo:home,providers:['pirten']},[],()=>true)
    const state = JSON.parse(await readFile(path.join(home,'pirten-handoff','subagents.json'),'utf8'))
    assert.equal(state.threads[id].review, status)
  }
})

const rules = event('response_item', {type:'message', role:'user',
  content:[{type:'input_text', text:'# AGENTS.md instructions for C:/work\n<INSTRUCTIONS>\nproject rules\n</INSTRUCTIONS>'}]})

test('AGENTS.md and a completed task with 15 replies stop child review without sending', async t => {
  const home = await repo(t), folder = path.join(home,'sessions')
  await mkdir(folder)
  const file = path.join(folder,'rollout-test-'+id+'.jsonl'), log = path.join(home,'usage.jsonl')
  await writeFile(path.join(home,'state_5.sqlite'),'')
  await writeFile(log, lines(Array.from({length:15},(_,i)=>usage(i+1))))
  const history = [...events.slice(0,3),rules,rules,...events.slice(3,-1),
    ...Array.from({length:13},(_,i)=>token(i+3)),events.at(-1)]
  await writeFile(file,lines(history))
  await utimes(file,new Date(time),new Date(time))
  const lookup = async () => [{id,rollout_path:file,updated_at_ms:time,thread_source:'subagent',source:JSON.stringify(source)}]
  let sends = 0
  const scan = reviewScanner(home,log,{lookup,send:async () => { sends++; return 'submitted' }})
  await scan({reviewSince:1,reviewRepo:home,providers:['pirten']},[['offline']],()=>true)
  const state = JSON.parse(await readFile(path.join(home,'pirten-handoff','subagents.json'),'utf8')).threads[id]
  assert.deepEqual([sends,state.review,state.localQuestions,state.localReplies],[0,'complete',2,15])
  assert.deepEqual(state.byProvider.pirten,{questions:2,replies:15,missingQuestions:0,missingReplies:0,tools:true,pair:true})
  assert.doesNotMatch(JSON.stringify(state), /project rules/)
})

test('AGENTS.md counts once alongside a real task in the root and v2, never from a prior parent turn', async () => {
  const main = [event('session_meta',{id:root,source:'cli',originator:'codex-tui',model_provider:'magpie'}),
    ...events.slice(1,3),rules,events[3],event('token_usage_record',{...token(1).payload,thread_id:root}),events.at(-1)]
  assert.equal((await summarize(main,root,index())).questions,2)
  const child = structuredClone(events)
  child[0].payload.multi_agent_version = 'v2'
  child[0].payload.source.subagent.thread_spawn.agent_path = '/root/worker'
  child[3] = event('response_item',{type:'agent_message',recipient:'/root/worker',
    content:[{type:'input_text',text:'Message Type: NEW_TASK\n'},{type:'encrypted_content'}]})
  child.splice(1,0,...main)
  assert.equal((await summarize(child,id,index())).questions,1)
  child.splice(-6,0,event('response_item',{type:'message',role:'user',content:'# AGENTS.md instructions\n\n<INSTRUCTIONS>rules</INSTRUCTIONS>'}))
  const record = {}
  assert.equal((await summarize(child,id,index(),record)).questions,2)
  assert.equal(record.byProvider.pirten.missingQuestions,0)
  child.at(-1).payload.error = {message:'failed'}
  const failed = {}
  assert.equal(await summarize(child,id,index(),failed),undefined)
  assert.equal(failed.byProvider.pirten.questions,0)
})

test('AGENTS.md is provider-specific and ordinary mentions, tools and duplicate headers cannot replace a task', async () => {
  const map = index()
  const history = [...events.slice(0,3),rules,rules,...events.slice(4)]
  assert.equal((await summarize(history,id,map)).questions,1)
  const mention = event('response_item',{type:'message',role:'user',content:'请阅读 AGENTS.md 后审查代码'})
  const tool = event('response_item',{type:'function_call_output',call_id:'x',output:rules.payload.content[0].text})
  assert.equal((await summarize([...events.slice(0,3),mention,tool,...events.slice(4)],id,map)).questions,1)
  const more = JSON.parse(JSON.stringify([...events.slice(1,3),rules,events[3],token(3),events.at(-1)]).replaceAll(turn,uuid(8)))
  indexResponse(map,usage(3))
  assert.equal((await summarize([...history,...more],id,map)).questions,2)
  const rerouted = new Map()
  indexResponse(rerouted,usage(1))
  indexResponse(rerouted,{...usage(2),provider:'other'})
  const observation = {}
  await summarize([...events.slice(0,3),rules,...events.slice(3)],id,rerouted,observation)
  assert.equal(observation.byProvider.pirten.questions,2)
  assert.equal(observation.byProvider.other.questions,0)
})

test('one child turn with follow-ups is one question even after 130 matched successes', async () => {
  const map = new Map()
  const history = events.slice(0, -1)
  for (let i = 1; i <= 130; i++) {
    indexResponse(map, {...usage(i),model:'gpt-6.3-astra'})
    if (i > 2) history.push(events[3], token(i), token(i))
  }
  history.push(events.at(-1))
  const first = await summarize(history, id, map)
  assert.deepEqual([first.questions,first.replies,first.missingQuestions], [1,130,1])
  const second = JSON.parse(JSON.stringify([...events.slice(1,4),token(131),events.at(-1)]).replaceAll(turn,uuid(5)))
  indexResponse(map, {...usage(131),agent:'pirten_guard'})
  const done = await summarize([...history,...second],id,map)
  assert.deepEqual([done.questions,done.replies,done.missingQuestions], [2,131,0])
  const failed = structuredClone(second)
  failed.at(-1).payload.error = {message:'failed'}
  const record = {}
  assert.equal(await summarize([...history,...failed],id,map,record),undefined)
  assert.equal(record.byProvider.pirten.questions,1)
  const invalid = new Map()
  indexResponse(invalid,{...usage(1),upstream_status:400})
  assert.equal(invalid.size,0)
})

for (const cap of [100, 140])
test(`a confirmed ${cap}-call rejection stops idle reviews only on the affected provider and root`, async t => {
  const home = await repo(t), folder = path.join(home, 'sessions')
  await mkdir(folder)
  const file = path.join(folder, 'rollout-test-' + id + '.jsonl'), log = path.join(home, 'usage.jsonl')
  await writeFile(path.join(home, 'state_5.sqlite'), '')
  await writeFile(file, lines(events))
  await utimes(file, new Date(time), new Date(time))
  const rejection = {...usage(3), response_id: undefined, status: 400, upstream_status: 400,
    err: `pirten: 本会话累计调用已达 ${cap} 次上限，跨日不清零，重发也可能计次。请新开会话继续。`}
  const rows = [usage(1), usage(2), {...rejection, provider: 'other'}, {...rejection, session: uuid(8)},
    {...rejection, upstream_status: undefined}, {...rejection, err_type: 'agent_canceled'},
    {...rejection, err: '当前会话已达 100 轮上限'}, {...rejection, err: '输入上下文已达 250K 上限'}]
  const lookup = async () => [{id, rollout_path: file, updated_at_ms: time, thread_source: 'subagent', source: JSON.stringify(source)}]
  let calls = 0, clock = time + 30000
  const send = async () => { calls++; return 'owner-busy' }
  const scan = reviewScanner(home, log, {lookup, send, now: () => clock})
  const check = () => scan({reviewSince: 1, reviewRepo: home, providers: ['pirten']}, [['offline']], () => true)
  await writeFile(log, lines(rows))
  await check()
  assert.equal(calls, 1)
  clock += 30000
  await writeFile(log, lines([...rows, rejection]))
  await check()
  const data = JSON.parse(await readFile(path.join(home, 'pirten-handoff', 'subagents.json'), 'utf8'))
  assert.equal(data.threads[id].review, 'session-limit')
  assert.equal(data.threads[id].byProvider.pirten.replies, 2)
  assert.equal(calls, 1)
})

test('headless child retries the same thread at 30s until two turns and 15 successes, independently of its parent', async t => {
  const home = await repo(t), folder = path.join(home,'sessions')
  await mkdir(folder)
  const file = path.join(folder,'rollout-test-'+id+'.jsonl'), log = path.join(home,'usage.jsonl')
  await writeFile(path.join(home,'state_5.sqlite'),'')
  await writeFile(log, lines(Array.from({length:15},(_,i)=>usage(i+1))))
  let clock = time, calls = 0
  const lookup = async () => [{id,rollout_path:file,updated_at_ms:time,thread_source:'subagent',source:JSON.stringify(source)}]
  const send = async (_dir,_commands,target,_file,_prompt,claim) => {
    assert.equal(target.thread,id)
    if (++calls === 1) return 'owner-busy'
    assert.ok(await claim())
    return 'submitted'
  }
  const scan = reviewScanner(home,log,{lookup,send,now:()=>clock})
  const check = async (delta,expected) => {
    clock = time + delta
    await scan({reviewSince:1,reviewRepo:home,providers:['pirten']},[['offline']],()=>true)
    const data = JSON.parse(await readFile(path.join(home,'pirten-handoff','subagents.json'),'utf8'))
    assert.equal(data.threads[id].review,expected)
  }
  const first = [...events.slice(0,-1),...Array.from({length:12},(_,i)=>token(i+3)),events.at(-1)]
  await writeFile(file,lines(first))
  await utimes(file,new Date(time),new Date(time))
  await check(29999,'waiting')
  await check(30000,'owner-busy')
  await check(59999,'owner-busy')
  await check(60000,'submitted')
  const second = JSON.parse(JSON.stringify([...events.slice(1,4),token(15),events.at(-1)]).replaceAll(turn,uuid(9)))
  await writeFile(file,lines([...first,...second]))
  await utimes(file,new Date(time+60000),new Date(time+60000))
  await check(90000,'complete')
  assert.equal(calls,2)
})

test('a v1 completion notification leaves the parent idle, while user input blocks relay', async () => {
  const history = [event('session_meta',{id:root,source:'cli',originator:'codex-tui',model_provider:'magpie'}),
    ...events.slice(1,4),event('token_usage_record',{...token(1).payload,thread_id:root}),events.at(-1)]
  const notice = event('response_item',{type:'message',role:'user',content:[{text:'<subagent_notification/>'}],
    internal_chat_message_metadata_passthrough:{content_item_kinds:['multi_agent.subagent_notification']}})
  notice.metadata = {client_authored:false}
  assert.equal((await summarize([...history,notice],root,index())).turn,turn)
  assert.equal(await summarize([...history,notice,events[3]],root,index()),undefined)
  notice.metadata.client_authored = true
  assert.equal(await summarize([...history,notice],root,index()),undefined)
})

test('v2 relays a real task to its original path, only while both rollouts are current', async t => {
  const home = await repo(t), folder = path.join(home,'sessions')
  await mkdir(folder)
  const file = path.join(folder,'rollout-test-'+id+'.jsonl'), main = path.join(folder,'rollout-test-'+root+'.jsonl')
  const log = path.join(home,'usage.jsonl')
  await writeFile(path.join(home,'state_5.sqlite'),'')
  const rootMeta = event('session_meta',{id:root,source:'cli',originator:'codex-tui',model_provider:'magpie'})
  const rootHistory = [rootMeta,...events.slice(1,4),event('token_usage_record',{...token(3).payload,thread_id:root}),events.at(-1)]
  const child = structuredClone(events)
  child[0].payload.multi_agent_version = 'v2'
  child[0].payload.source.subagent.thread_spawn.agent_path = '/root/worker'
  child.splice(1,0,...rootHistory)
  child.splice(-5,0,event('response_item',{type:'agent_message',recipient:'/root/worker',
    content:[{type:'input_text',text:'Message Type: NEW_TASK\n'},{type:'encrypted_content'}]}))
  await writeFile(log,lines([usage(1),usage(2),{...usage(3),kind:undefined}]))
  await writeFile(file,lines(child))
  await writeFile(main,lines(rootHistory))
  for (const name of [file,main]) await utimes(name,new Date(time),new Date(time))
  const lookup = async () => [{id,rollout_path:file,updated_at_ms:time,thread_source:'subagent',source:JSON.stringify(source)},
    {id:root,rollout_path:main,updated_at_ms:time,thread_source:'user'}]
  let calls = 0
  const send = async (_dir,_commands,target,_file,prompt,claim) => {
    calls++
    assert.equal(target.thread,root)
    assert.ok(target.relay.endsWith(id+'-'+turn))
    assert.match(prompt,/collaboration[.]followup_task.*[/]root[/]worker/)
    if (calls===1) {
      await writeFile(main,lines([...rootHistory,events[1]]))
      assert.equal(await claim(),false)
      return 'changed'
    }
    assert.ok(await claim())
    return 'submitted'
  }
  const pass = () => reviewScanner(home,log,{lookup,send,now:()=>time+31000})(
    {reviewSince:1,reviewRepo:home,providers:['pirten']},[['offline']],()=>true)
  const status = async () => JSON.parse(await readFile(path.join(home,'pirten-handoff','subagents.json'),'utf8')).threads[id]
  await pass()
  assert.equal((await status()).review,'changed')
  await pass()
  assert.equal((await status()).review,'parent-waiting')
  await writeFile(main,lines(rootHistory))
  await utimes(main,new Date(time),new Date(time))
  await pass()
  assert.equal((await status()).review,'relayed')
  assert.equal((await status()).byProvider.pirten.questions,1)
  await pass()
  assert.equal(calls,2)
})

test('native scan tracks a JSONL file, rechecks settings and honors receipts after a restart', async t => {
  const home = await repo(t)
  const folder = path.join(home, 'sessions')
  await mkdir(folder)
  const file = path.join(folder, 'rollout-test-' + id + '.jsonl')
  const usageFile = path.join(home, 'usage.jsonl')
  await writeFile(path.join(home, 'state_5.sqlite'), '')
  await writeFile(usageFile, lines([usage(1),usage(2)]))
  await writeFile(file, lines(events))
  await utimes(file, new Date(time), new Date(time))
  const lookup = async () => [{id, rollout_path:file, updated_at_ms:time, thread_source:'subagent', source: JSON.stringify(source)}]
  let calls = 0
  const send = async (dir, commands, target, name, prompt, claim) => {
    assert.equal(dir, home)
    assert.equal(name, file)
    assert.equal(target.thread, id)
    assert.match(prompt, /^review [a-f0-9]{40}，/)
    assert.ok(await claim())
    calls++
    return 'submitted'
  }
  const opts = {reviewSince:1, reviewRepo:home, providers:['pirten']}
  const scan = reviewScanner(home, usageFile, {lookup, send})
  const status = async () => JSON.parse(await readFile(path.join(home, 'pirten-handoff', 'subagents.json'), 'utf8')).threads[id]
  await scan(opts, [], () => true)
  assert.equal((await status()).review, 'due')
  await scan(opts, [['offline']], () => false)
  assert.equal(calls, 0)
  await scan(opts, [['offline']], () => true)
  assert.equal((await status()).review, 'submitted')
  assert.equal(calls, 1)
  await reviewScanner(home, usageFile, {lookup, send})(opts, [['offline']], () => true)
  assert.equal(calls, 1)
  assert.equal((await status()).review, 'already-sent')
})
