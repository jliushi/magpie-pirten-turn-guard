import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { branchPrompt, candidate, cleanupReadBrief, promptFor } from '../handoff.mjs'
import { followUsage } from '../pirten.hooks.mjs'
import { launchHandoff, terminalArgs, transfer } from '../launch.mjs'

const time = new Date(2026, 0, 1, 12)
const stamp = time.getTime().toString(16).padStart(12, '0')
const id = stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-000000000001'
const row = {
  session: id, native_session: id, t: time.toISOString(), ms: 0, agent: 'codex',
  model: 'gpt-6.3-astra', provider: 'pirten', ep: '/v1/responses',
  status: 400, upstream_status: 400, client_ip: '127.0.0.1'
}
const request = candidate(row, +time, row.provider)
const limit = 'pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）'
const record = (type, payload) => JSON.stringify({timestamp: time, type, payload}) + '\n'
const user = text => record('response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text}]})
const started = record('event_msg', {type: 'task_started', turn_id: 'task'})
const ended = message => record('event_msg', {type: 'task_complete', turn_id: 'task', error: {message}})

async function fixture(t, model = request.model) {
  const parent = await realpath(os.tmpdir())
  const home = await mkdtemp(path.join(parent, 'magpie-pirten-test-'))
  t.after(async () => {
    const absolute = await realpath(home)
    assert.equal(path.dirname(absolute), parent)
    assert.ok(path.basename(absolute).startsWith('magpie-pirten-test-'))
    await rm(absolute, {recursive: true, force: true})
  })
  const dir = path.join(home, 'sessions', '2026', '01', '01')
  await mkdir(dir, {recursive: true})
  const file = path.join(dir, 'rollout-2026-01-01T12-00-00-' + id + '.jsonl')
  const meta = {id, source: 'cli', originator: 'codex-tui', model_provider: 'magpie', cwd: home}
  const turn = {model, turn_id: 'task', cwd: home, sandbox_policy: {type:'workspace-write'}, approval_policy: 'on-request'}
  const log = record('session_meta', meta) + started + record('turn_context', turn) +
    user('# AGENTS.md instructions for demo') + user('继续检查，不要推送') +
    record('response_item', {type:'reasoning', text:'private'}) +
    record('compacted', {replacement_history: []}) +
    record('response_item', {type:'custom_tool_call', call_id:'c', name:'exec', input:'*** Update File: main.ts'}) +
    record('response_item', {type:'custom_tool_call_output', call_id:'c', output:'private'})
  await writeFile(file, log + ended(limit))
  return {home, file, log, turn}
}

test('Only recent local Codex rejections from the selected supplier qualify', () => {
  assert.equal(request.id, id)
  assert.equal(candidate(row, +time), undefined)
  assert.equal(candidate(row, +time, ''), undefined)
  assert.equal(candidate(row, +time, '我的供应商'), undefined)
  for (const patch of [{agent:'other'}, {provider:'other'}, {status:200}, {upstream_status:429},
    {ep:'/v1/responses/compact'}, {session:'invalid'}, {client_ip:'192.0.2.1'}, {native_session:'child'}]) {
    assert.equal(candidate({...row, ...patch}, +time, row.provider), undefined)
  }
  assert.equal(candidate(row, +time + 61000, row.provider), undefined)
})

test('Start at EOF, handle split writes, ignore success and malformed records', async t => {
  const {home} = await fixture(t)
  const file = path.join(home, 'usage.jsonl')
  const line = JSON.stringify(row) + '\n'
  await writeFile(file, line)
  const found = []
  const read = followUsage(file, event => found.push(event))
  await appendFile(file, 'bad pirten\n' + JSON.stringify({...row, status:200}) + '\n' + line.slice(0, 30))
  await read(+time, row.provider)
  assert.deepEqual(found, [])
  await appendFile(file, line.slice(30))
  await read(+time, row.provider)
  await read(+time, row.provider)
  assert.deepEqual(found, [request])
})

test('Selected supplier can hand off its own model or the original routing group', async t => {
  for (const model of ['alternate/gpt-6.3-astra', 'group/coding']) {
    const {home, file, log} = await fixture(t, model)
    const usage = path.join(home, 'usage.jsonl')
    const rejected = {...row, provider: 'alternate', req: model}
    assert.equal(candidate(rejected, +time, row.provider), undefined)
    assert.equal(candidate({...rejected, req: 'alternate;bad/model'}, +time, 'alternate'), undefined)
    await writeFile(usage, '')
    const found = []
    const read = followUsage(usage, event => found.push(event))
    await appendFile(usage, [row, rejected].map(value => JSON.stringify(value) + '\n').join(''))
    await read(+time, 'alternate')
    assert.deepEqual(found, [{...request, provider: 'alternate', model}])

    const alternateLimit = limit.replace('pirten: ', '')
    await writeFile(file, log + ended('HTTP 400: invalid request'))
    assert.equal(await transfer(home, found[0], () => assert.fail('unexpected launch')), 'skipped')
    await writeFile(file, log + ended(alternateLimit))
    assert.equal(await transfer(home, found[0], (turn, brief, saved) => {
      const args = terminalArgs(turn, brief, saved, ['codex.exe'])
      assert.equal(args[args.indexOf('-m') + 1], model)
    }), 'launched')
  }
})

test('p2 can require a new session at the 250K context limit before 100 calls', async t => {
  const model = 'p2/gpt-6.2-sol'
  const {home, file, log} = await fixture(t, model)
  const message = 'p2: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率） (HTTP 400, invalid_request_error)'
  const rejected = candidate({...row, provider:'p2', req:model}, +time, 'p2')
  await writeFile(file, log + ended('p2: 当前会话上下文已接近 250K 上限'))
  assert.equal(await transfer(home, rejected, () => assert.fail('unexpected launch')), 'skipped')
  await writeFile(file, log + ended(message))
  const status = await transfer(home, rejected, (turn, brief) => {
    assert.equal(turn.model, model)
    assert.equal(brief.source, id)
  })
  assert.equal(status, 'launched')
})

test('Concurrent and repeated events produce one launch, with a local brief only', async t => {
  const {home} = await fixture(t)
  let count = 0
  async function launch(turn, brief, file) {
    count++
    const saved = await readFile(file, 'utf8')
    assert.equal(saved.includes('private'), false)
    assert.equal(brief.user.length, 1)
    assert.equal(brief.user[0].text, '继续检查，不要推送')
    assert.deepEqual(brief.files, ['main.ts'])
    assert.equal(brief.lastTool.resultLine, 9)
    const args = terminalArgs(turn, brief, file, ['codex.exe'])
    assert.equal(args[args.indexOf('-C') + 1], home)
    assert.equal(args.at(-1), promptFor(id, file))
    assert.equal(args.includes(branchPrompt), false)
    assert.equal(args.join(' ').includes('不要推送'), false)
    assert.ok(args.includes('workspace-write') && args.includes('on-request') && args.includes(request.model))
    assert.throws(() => terminalArgs(turn, {...brief, cwd:home+';x'}, file, ['codex.exe']))
  }
  const results = await Promise.all([transfer(home, request, launch), transfer(home, request, launch)])
  assert.deepEqual(results.sort(), ['duplicate','launched'])
  assert.equal(await transfer(home, request, launch), 'duplicate')
  assert.equal(count, 1)
})

test('Ordinary failure, interruption, later activity, other model and subagent do not launch', async t => {
  const {home, file, log} = await fixture(t)
  const blocked = () => assert.fail('unexpected launch')
  for (const content of [
    log + ended('HTTP 400'), log + ended(''), log + ended(limit) + started,
    log + record('event_msg', {type:'turn_aborted'}), log.replace('codex-tui','other') + ended(limit),
    log + record('event_msg', {type:'turn_aborted', turn_id:'task'}) + ended(limit),
    log.replace('pirten/gpt','other/gpt') + ended(limit), log.replace('"cli"', '"agent"') + ended(limit)
  ]) {
    await writeFile(file, content)
    assert.equal(await transfer(home, request, blocked), 'skipped')
  }
})

test('Failed launch releases lock and the next handoff carries forward user requirements', async t => {
  const {home, file, log} = await fixture(t)
  await assert.rejects(transfer(home, request, () => {throw new Error('launch-failed')}), /launch-failed/)
  let prompt
  await transfer(home, request, (turn, brief, saved) => {prompt = promptFor(id, saved)})
  const second = id.slice(0,-1) + '7'
  const next = log.replace(id, second).replace(user('继续检查，不要推送'), user(prompt) + user('追加要求'))
  await writeFile(file.replace(id,second), next + ended(limit))
  const result = await transfer(home, {...request, id:second}, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), ['继续检查，不要推送', '追加要求'])
  })
  assert.equal(result, 'launched')
})

test('native Codex context is omitted without dropping user text in the same record', async t => {
  const {home, file, log} = await fixture(t)
  const mixed = record('response_item', {type:'message', role:'user', content:[
    {type:'input_text', text:'# AGENTS.md instructions for demo\nold rules'},
    {type:'input_text', text:'<environment_context>old environment</environment_context>'},
    {type:'input_text', text:'核对分支'}
  ]})
  await writeFile(file, log + mixed + user('<subagent_notification>old result</subagent_notification>') + ended(limit))
  const status = await transfer(home, request, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), ['继续检查，不要推送', '核对分支'])
  })
  assert.equal(status, 'launched')
})

test('a branch question without an automatic handoff remains a user requirement', async t => {
  const {home, file, log} = await fixture(t)
  await writeFile(file, log.replace(user('继续检查，不要推送'), user(branchPrompt)) + ended(limit))
  await transfer(home, request, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), [branchPrompt])
  })
})

test('Use current tab by default. Never duplicate an in-progress switch or overwrite a draft', async t => {
  const {home} = await fixture(t)
  const separate = () => assert.fail('unexpected new tab')
  const current = code => (turn, brief, saved, options) => {
    return launchHandoff(turn, brief, saved, options, async () => code, separate)
  }
  assert.equal(await transfer(home, request, current(11)), 'busy')
  await assert.rejects(transfer(home, request, current(12)), /same-tab-incomplete/)
  assert.equal(await transfer(home, request, current(0)), 'same-tab')
  assert.equal(await transfer(home, request, current(0)), 'duplicate')
})

test('Only explicit new-tab mode can start another terminal after the original closes', async t => {
  const {home, turn} = await fixture(t)
  const brief = {source: id, cwd: home}
  let count = 0
  const separate = () => { count++ }
  const unexpected = () => assert.fail('unexpected switch')
  assert.equal(await launchHandoff(turn, brief, 'brief.json', {tabMode:'new'}, unexpected, separate), 'new-tab')
  assert.equal(await launchHandoff(turn, brief, 'brief.json', {tabMode:'same'}, () => 10, separate), 'busy')
  assert.equal(count, 1)
})

test('only an explicit boolean enables the branch question in either launch mode', async t => {
  const {home, turn} = await fixture(t)
  const brief = {source: id, cwd: home}
  for (const askBranch of [undefined, false, 'true', true]) {
    for (const tabMode of ['same', 'new']) {
      const seen = []
      const capture = (turn, brief, file, value) => { seen.push(value); return 0 }
      await launchHandoff(turn, brief, 'brief.json', {tabMode, askBranch}, capture, capture)
      assert.deepEqual(seen, [askBranch === true])
    }
    const args = terminalArgs(turn, brief, 'brief.json', ['codex.exe'], askBranch)
    assert.equal(args.filter(value => value === promptFor(id, 'brief.json')).length, 1)
    assert.equal(args.includes(branchPrompt), askBranch === true)
    assert.equal(args.some(value => value.endsWith('same_tab.py')), askBranch === true)
  }
})

test('Only a full read followed by model activity deletes the brief, and the chain continues', async t => {
  const {home, file, log} = await fixture(t)
  let saved
  await transfer(home, request, (turn, brief, path) => { saved = path })
  const body = await readFile(saved, 'utf8')
  const reader = id.slice(0, -1) + '8'
  const next = file.replace(id, reader)
  const prefix = log.replace(id, reader).replace(user('继续检查，不要推送'), user(branchPrompt))
  await writeFile(next, prefix)
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  const start = prefix + user(promptFor(id, saved))
  const output = text => record('response_item', {
    type:'custom_tool_call_output', call_id:'read',
    output: [{type:'input_text', text:'Script completed'}, {type:'input_text', text:'Output:\r\n' + text + '\r\n'}]
  })
  const reply = record('token_usage_record', {})
  await writeFile(next, start + output(body.slice(0, -12)) + reply)
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  await appendFile(next, output(body.replaceAll('\n', '\r\n')))
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  assert.equal(await readFile(saved, 'utf8'), body)
  await appendFile(next, reply + user('新要求') + ended(limit))
  const usage = path.join(home, 'usage.jsonl')
  await writeFile(usage, '')
  const successes = []
  const poll = followUsage(usage, () => assert.fail('unexpected launch'), session => successes.push(session))
  await appendFile(usage, JSON.stringify({...row, session:reader, native_session:reader, status:200, upstream_status:200}) + '\n')
  await poll(+time, 'alternate')
  assert.deepEqual(successes, [reader])
  assert.equal(await cleanupReadBrief(home, reader), 'removed')
  assert.equal(await cleanupReadBrief(home, reader), 'absent')
  await assert.rejects(readFile(saved), {code:'ENOENT'})
  assert.equal(await transfer(home, request, () => assert.fail('duplicate')), 'duplicate')
  const receipt = JSON.parse(await readFile(path.join(path.dirname(saved), 'launch.lock'), 'utf8'))
  assert.deepEqual(Object.keys(receipt), ['reader', 'digest'])
  assert.equal(await transfer(home, {...request, id:reader}, (turn, brief) => {
    assert.deepEqual(brief.user.map(item => item.text), ['继续检查，不要推送', '新要求'])
  }), 'launched')
})

test('An unrelated conversation or a changed brief cannot trigger cleanup', async t => {
  const {home, file, log} = await fixture(t)
  let saved
  await transfer(home, request, (turn, brief, path) => { saved = path })
  const body = await readFile(saved, 'utf8')
  const reader = id.slice(0, -1) + '9'
  const next = file.replace(id, reader)
  const read = record('response_item', {type:'function_call_output', output:body}) + record('token_usage_record', {})
  const start = log.replace(id, reader)
  await writeFile(next, start + read)
  assert.equal(await cleanupReadBrief(home, reader), 'unrelated')
  await writeFile(next, start.replace(user('继续检查，不要推送'), user(promptFor(id, saved))) + read)
  const replacement = body.replace('继续检查', '稍后检查')
  await writeFile(saved, replacement)
  assert.equal(await cleanupReadBrief(home, reader), 'waiting')
  assert.equal(await readFile(saved, 'utf8'), replacement)
})
