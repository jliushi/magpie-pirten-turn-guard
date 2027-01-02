import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as zlib from 'node:zlib'
import { briefPrompt, cleanupReadBrief, configuredPrompt, expireRetainedBriefs, findRollout, handoffFolder, handoffTag, promptFor, readHandoff, surfaceFile, turnKey } from '../handoff.mjs'
import { transfer } from '../launch.mjs'
import { continuation, defaultChildPrompt, defaultPrompt, handoffRetentionHours, renderTemplate } from '../config.mjs'
import { handoffStarted, successorFor } from '../successor.mjs'

// No Codex process, desktop app, console or network is used here.
const time = new Date(2026, 0, 1, 12)
const uuid = (n, at = time) => {
  const stamp = at.getTime().toString(16).padStart(12, '0')
  return stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-' + String(n).padStart(12, '0')
}
const id = uuid(1), next = uuid(2), model = 'pirten/gpt-6.3-astra'
const limit = 'pirten: 本会话累计调用已达 100 次上限，请新开会话继续'
const later = +time + 5000

const profiles = {
  ':danger-full-access': [{type: 'disabled'}, {type: 'dangerFullAccess'}, {type: 'danger-full-access'}],
  ':read-only': [{type: 'managed', file_system: {type: 'restricted', entries: ['root']}, network: 'restricted'},
    {type: 'readOnly', networkAccess: false}, {type: 'read-only'}],
  ':workspace': [{type: 'managed', file_system: {type: 'restricted', entries: ['root', 'cwd']}, network: 'restricted'},
    {type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false},
    {type: 'workspace-write'}],
  mine: [{type: 'managed', file_system: {type: 'restricted', entries: ['mine']}, network: 'enabled'}]
}
const access = name => ({permission_profile: profiles[name][0], active_permission_profile: {id: name}})

async function home(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'magpie-pirten-settings-'))
  t.after(async () => {
    assert.ok(path.basename(root).startsWith('magpie-pirten-settings-'))
    await rm(root, {recursive: true, force: true})
  })
  await mkdir(path.join(root, 'sessions', '2026', '01', '01'), {recursive: true})
  return root
}
const dayFolder = (root, day = '01') => path.join(root, 'sessions', '2026', '01', day)
const rollout = (root, thread, day) => path.join(dayFolder(root, day), 'rollout-2026-01-01T12-00-00-' + thread + '.jsonl')

const record = (type, payload, at = +time) => ({timestamp: new Date(at).toISOString(), type, payload})
const event = (type, payload, at) => record('event_msg', {type, ...payload}, at)
const message = (role, content, at, extra) => record('response_item', {type: 'message', role, content, ...extra}, at)
const said = (text, at, images = []) => message('user', [{type: 'input_text', text},
  ...images.map(url => ({type: 'input_image', image_url: url, detail: 'high'}))], at)
const started = (turn, at) => event('task_started', {turn_id: turn}, at)
const completed = (turn, error, at) => event('task_complete', {turn_id: turn, ...(error && {error: {message: error}})}, at)
const meta = (root, thread, patch = {}) => record('session_meta', {id: thread, source: 'vscode',
  originator: 'Codex Desktop', model_provider: 'magpie', cwd: root, ...patch})
const contextOf = (root, turn, name = ':danger-full-access', at, patch = {}) => record('turn_context', {turn_id: turn, model,
  cwd: root, approval_policy: 'never', approvals_reviewer: 'user', effort: 'xhigh', summary: 'none',
  permission_profile: profiles[name][0], sandbox_policy: profiles[name][2], ...patch}, at)
const mode = (kind, effort, text = null, chosen = model) =>
  ({mode: kind, settings: {model: chosen, reasoning_effort: effort, developer_instructions: text}})
const settings = (root, thread, patch = {}, at) => event('thread_settings_applied', {thread_id: thread, thread_settings: {
  model, model_provider_id: 'magpie', approval_policy: 'never', approvals_reviewer: 'user', service_tier: 'priority',
  ...access(':danger-full-access'), cwd: root, runtime_workspace_roots: [root], reasoning_effort: 'xhigh',
  reasoning_summary: 'detailed', collaboration_mode: mode('default', 'xhigh'), disabled_plugin_ids: [], ...patch}}, at)

const lines = records => records.map(item => JSON.stringify(item) + '\n').join('')
const save = (file, records) => writeFile(file, lines(records))

// The source thread stopped at the limit; `after` is recorded later.
async function source(root, {name, after = [], context = {}, applied = {}, text = '修复支付', thread = id} = {}) {
  const file = rollout(root, thread)
  await save(file, [meta(root, thread), started('turn'), contextOf(root, 'turn', name, undefined, context),
    settings(root, thread, {...(name && access(name)), ...applied}), said(text), completed('turn', limit), ...after])
  return file
}
const request = (thread = id, patch = {}) => ({id: thread, provider: 'pirten', model, startedAt: +time - 1000,
  ended: +time, limit: true, ...patch})

// Codex as far as the plugin sees it: it keeps what it is asked for, except
// where `change` edits the persisted settings or `cold` the reloaded thread.
function codex(root, {change = value => value, cold = {}, context} = {}) {
  const calls = [], queue = []
  let start, update
  const reply = () => {
    const name = update?.permissions ?? start.permissions
    const sandbox = update?.sandboxPolicy ?? (name ? profiles[name][1] : profiles[':' + start.sandbox.replace('workspace-write', 'workspace')][1])
    return {thread: {id: next, source: 'vscode', originator: 'pirten_guard'}, model: update?.model ?? start.model,
      modelProvider: 'magpie', cwd: start.cwd, approvalPolicy: start.approvalPolicy, approvalsReviewer: start.approvalsReviewer,
      serviceTier: start.serviceTier, reasoningEffort: start.config.model_reasoning_effort,
      runtimeWorkspaceRoots: start.runtimeWorkspaceRoots, sandbox, ...(name && {activePermissionProfile: {id: name}})}
  }
  const open = async (command, env, work) => work({async call(method, params) {
    calls.push({method, params})
    if (method === 'thread/start') { start = params; return reply() }
    if (method === 'thread/resume') return {...reply(), ...cold}
    if (method === 'thread/inject_items') await save(rollout(root, next), [meta(root, next, {originator: 'pirten_guard'})])
    if (method === 'thread/settings/update') {
      update = params
      const name = params.permissions ?? start.permissions
      const kept = change({model: params.model, model_provider_id: 'magpie', approval_policy: params.approvalPolicy,
        approvals_reviewer: params.approvalsReviewer, service_tier: params.serviceTier, reasoning_effort: params.effort,
        reasoning_summary: params.summary, personality: params.personality, cwd: start.cwd,
        runtime_workspace_roots: start.runtimeWorkspaceRoots, disabled_plugin_ids: params.disabledPluginIds,
        ...(name ? access(name) : {permission_profile: context?.permission_profile}),
        collaboration_mode: params.collaborationMode ?? mode('default', params.effort ?? null, null, params.model)})
      await appendFile(rollout(root, next), lines([...(context ? [record('turn_context', context)] : []),
        event('thread_settings_applied', {thread_id: next, thread_settings: kept})]))
    }
    if (method === 'thread/queue/list') return {data: [...queue]}
    if (method === 'thread/queue/add') queue.push({id: 'queued', ...params})
    return {}
  }})
  return {open, calls, queue, sent: method => calls.find(call => call.method === method)?.params}
}

async function prepare(root, result, peer) {
  await mkdir(path.join(root, 'pirten-handoff', result.brief.source), {recursive: true})
  return successorFor(root, {turn: result.turn, brief: result.brief, surface: result.surface,
    prompt: promptFor(result.brief.source, 'brief.json')}, ['codex'], peer.open)
}

function capture(t, level = 'warn') {
  const seen = []
  t.mock.method(console, level, (...parts) => seen.push(parts.join(' ')))
  return seen
}

test('the successor takes the latest model, effort, approval and access, also when changed after the failure', async t => {
  for (const [changes, expected] of [
    [{reasoning_effort: 'low', collaboration_mode: mode('default', 'low')}, {effort: 'low'}],
    [{model: 'pirten/other', collaboration_mode: mode('default', 'xhigh', null, 'pirten/other')}, {model: 'pirten/other'}],
    [{approval_policy: 'on-request'}, {approvalPolicy: 'on-request'}],
    [access(':read-only'), {permissions: ':read-only'}],
    [access(':workspace'), {permissions: ':workspace'}]
  ]) {
    const root = await home(t)
    const file = await source(root, {after: [settings(root, id, changes, later)]})
    const result = await readHandoff(root, file, request())
    const peer = codex(root)
    assert.equal((await prepare(root, result, peer)).thread, next, JSON.stringify(expected))
    const update = peer.sent('thread/settings/update')
    for (const [key, value] of Object.entries(expected)) assert.equal(update[key], value, key)
    assert.equal(peer.queue.length, 1)
  }
})

test('a failed compaction is matched with the model it ran with, not one chosen afterwards', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  await save(file, [meta(root, id), started('a', +time - 60_000), contextOf(root, 'a', undefined, +time - 60_000),
    settings(root, id, {}, +time - 60_000), said('任务', +time - 60_000), completed('a', undefined, +time - 60_000),
    started('turn'), completed('turn', limit), settings(root, id, {model: 'pirten/other'}, later)])
  const result = await readHandoff(root, file, request(id, {compact: true}))
  assert.equal(result.turn.model, 'pirten/other')
  assert.equal(result.turn.turn_id, 'turn')
})

test('a change while the turn was still running wins, and the brief still matches the failed model', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  await save(file, [meta(root, id), started('turn'), contextOf(root, 'turn'), settings(root, id), said('任务'),
    settings(root, id, {model: 'pirten/other', reasoning_effort: 'high', ...access(':read-only'),
      collaboration_mode: mode('default', 'high', null, 'pirten/other')}, later - 4000), completed('turn', limit)])
  const result = await readHandoff(root, file, request())
  assert.equal(result.turn.model, 'pirten/other')
  assert.equal(result.turn.effort, 'high')
  assert.deepEqual(result.turn.sandbox_policy, {type: 'read-only'})
  // Focus recovery saves the successor's model.
  assert.ok(await readHandoff(root, file, request(id, {model: 'pirten/other', startedAt: undefined})))
  assert.equal(await readHandoff(root, file, request(id, {model: 'pirten/other'})), undefined)
})

test('a permission switch that cannot be reproduced stops with app-server-profile and queues nothing', async t => {
  const warnings = capture(t)
  const root = await home(t)
  const file = await source(root, {after: [settings(root, id, access('mine'), later)]})
  const result = await readHandoff(root, file, request())
  assert.deepEqual(result.turn.permission_profile, profiles[':danger-full-access'][0])
  const peer = codex(root)
  await assert.rejects(prepare(root, result, peer), /app-server-profile/)
  assert.deepEqual(peer.calls, [])
  assert.ok(warnings.some(line => line.includes('settings-differ permissions')))
})

test('a reload that records the default access never widens an unnamed policy', async t => {
  capture(t)
  const root = await home(t)
  // A legacy sandbox setting has no profile name; Codex reloads it as the default.
  const file = rollout(root, id)
  const legacy = {permission_profile: profiles[':workspace'][0], active_permission_profile: undefined}
  await save(file, [meta(root, id), started('turn'), contextOf(root, 'turn', ':workspace'), settings(root, id, legacy),
    said('任务'), completed('turn', limit), settings(root, id, access(':danger-full-access'), later)])
  const result = await readHandoff(root, file, request())
  assert.deepEqual(result.turn.sandbox_policy, profiles[':workspace'][2])
  const peer = codex(root)
  await assert.rejects(prepare(root, result, peer), /app-server-profile/)
  assert.deepEqual(peer.queue, [])
  // A switch that can only narrow it is still taken.
  await appendFile(file, lines([settings(root, id, access(':read-only'), later + 1000)]))
  assert.deepEqual((await readHandoff(root, file, request())).turn.sandbox_policy, {type: 'read-only'})
})

test('a switch into plan mode after the failure is not carried over, nor its preset effort', async t => {
  const root = await home(t)
  const plan = {collaboration_mode: mode('plan', 'medium', 'plan rules'), reasoning_effort: 'medium', ...access(':read-only')}
  const file = await source(root, {after: [settings(root, id, plan, later)]})
  const result = await readHandoff(root, file, request())
  assert.equal(result.turn.applied.collaboration_mode.mode, 'default')
  assert.equal(result.turn.effort, 'xhigh')
  const peer = codex(root)
  await prepare(root, result, peer)
  const update = peer.sent('thread/settings/update')
  assert.notEqual(update.collaborationMode?.mode, 'plan')
  assert.equal(update.effort, 'xhigh')
  // Later access restrictions still apply.
  assert.equal(update.permissions, ':read-only')
})

test('a compaction inside the turn does not pick up a switch into plan mode made during it', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  const plan = {collaboration_mode: mode('plan', 'medium', 'plan rules'), reasoning_effort: 'medium'}
  await save(file, [meta(root, id), started('turn'), contextOf(root, 'turn'), settings(root, id), said('任务'),
    settings(root, id, plan, later - 3000), record('compacted', {replacement_history: []}, later - 2000),
    contextOf(root, 'turn', undefined, later - 2000), settings(root, id, plan, later - 2000),
    completed('turn', limit)])
  const result = await readHandoff(root, file, request())
  assert.equal(result.turn.applied.collaboration_mode.mode, 'default')
  assert.equal(result.turn.effort, 'xhigh')
})

test('a failed plan turn stays in plan mode even after switching back', async t => {
  const root = await home(t)
  const planning = {collaboration_mode: mode('plan', 'medium', 'plan rules'), reasoning_effort: 'medium'}
  const file = await source(root, {context: {effort: 'medium'}, applied: planning,
    after: [settings(root, id, {reasoning_effort: 'xhigh'}, later)]})
  const result = await readHandoff(root, file, request())
  assert.equal(result.turn.applied.collaboration_mode.mode, 'plan')
  assert.equal(result.turn.effort, 'medium')
  const peer = codex(root)
  await prepare(root, result, peer)
  assert.deepEqual(peer.sent('thread/settings/update').collaborationMode, mode('plan', 'medium', 'plan rules'))
})

test('cosmetic settings that do not stick are logged once and still delivered', async t => {
  const warnings = capture(t)
  const root = await home(t)
  const file = await source(root, {applied: {personality: 'friendly', collaboration_mode: mode('default', 'xhigh', 'text')}})
  const result = await readHandoff(root, file, request())
  const peer = codex(root, {cold: {reasoningEffort: 'low', serviceTier: 'flex'}, change: kept => ({...kept,
    service_tier: 'flex', reasoning_effort: 'low', reasoning_summary: 'none', personality: 'pragmatic',
    collaboration_mode: mode('default', 'low', 'other text')})})
  await prepare(root, result, peer)
  assert.equal(peer.queue.length, 1)
  const notes = warnings.filter(line => line.includes('not-applied'))
  assert.equal(notes.length, 1)
  for (const field of ['service-tier', 'reasoning-effort', 'reasoning-summary', 'personality', 'mode-text']) {
    assert.ok(notes[0].includes(field), field)
  }
})

test('strict settings that do not stick queue nothing', async t => {
  capture(t)
  for (const change of [
    kept => ({...kept, collaboration_mode: mode('plan', 'xhigh')}),
    kept => ({...kept, model: 'pirten/other'}),
    kept => ({...kept, approval_policy: 'on-request'}),
    kept => ({...kept, disabled_plugin_ids: ['x']}),
    kept => ({...kept, permission_profile: profiles.mine[0]}),
    kept => ({...kept, runtime_workspace_roots: ['C:\\other']})
  ]) {
    const root = await home(t)
    const result = await readHandoff(root, await source(root), request())
    const peer = codex(root, {change})
    await assert.rejects(prepare(root, result, peer), /app-server-profile/)
    assert.deepEqual(peer.queue, [], String(change))
  }
})

test('a reload that widens permissions never gets the queued message, also on retry', async t => {
  capture(t)
  const root = await home(t)
  const result = await readHandoff(root, await source(root, {name: ':workspace'}), request())
  const peer = codex(root, {cold: {sandbox: {type: 'dangerFullAccess'}}})
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(prepare(root, result, peer), /app-server-profile/)
  }
  assert.equal(peer.calls.filter(call => call.method === 'thread/start').length, 1)
  assert.equal(peer.calls.some(call => call.method === 'thread/queue/add'), false)
})

test('a lowercase drive letter is the same directory', async t => {
  const root = await home(t)
  const lower = root[0].toLowerCase() + root.slice(1)
  const file = await source(root, {name: ':workspace', applied: {cwd: lower, runtime_workspace_roots: [lower]}})
  const result = await readHandoff(root, file, request())
  const peer = codex(root)
  // Codex answers with the upper case drive from the turn context.
  const open = (command, env, work) => peer.open(command, env, server => work({async call(method, params) {
    const reply = await server.call(method, params)
    return reply.cwd ? {...reply, cwd: root, runtimeWorkspaceRoots: [root]} : reply
  }}))
  await prepare(root, result, {...peer, open})
  assert.equal(peer.queue.length, 1)
})

test('a sandbox entry listed twice is no difference, a new one is', async t => {
  capture(t)
  const entry = target => ({path: {type: 'path', path: target}, access: 'write'})
  for (const [extra, delivered] of [['C:\\extra', true], ['C:\\wider', false]]) {
    const root = await home(t)
    const context = {file_system_sandbox_policy: {kind: 'restricted', entries: [entry(root), entry('C:\\extra')]}}
    const result = await readHandoff(root, await source(root, {name: ':workspace', context}), request())
    const peer = codex(root, {context: {turn_id: 'none', permission_profile: profiles[':workspace'][0],
      file_system_sandbox_policy: {kind: 'restricted', entries: [entry(root), entry('C:\\extra'), entry(extra)]}}})
    if (delivered) await prepare(root, result, peer)
    else await assert.rejects(prepare(root, result, peer), /app-server-profile/)
    assert.equal(peer.queue.length, delivered ? 1 : 0)
  }
})

test('the applied reasoning summary wins over the turn context', async t => {
  const root = await home(t)
  const result = await readHandoff(root, await source(root), request())
  assert.equal(result.turn.summary, 'none')
  const peer = codex(root)
  await prepare(root, result, peer)
  assert.equal(peer.sent('thread/start').config.model_reasoning_summary, 'detailed')
  assert.equal(peer.sent('thread/settings/update').summary, 'detailed')
})

// A rollout with ordinals, as Codex 0.180 writes paginated history.
function paginated(records, from = 0) {
  return records.map((item, i) => ({...item, ordinal: from + i}))
}
const reference = (thread, records) => ({thread_id: thread, end_ordinal_exclusive: records.at(-1).ordinal + 1,
  end_byte_offset: Buffer.byteLength(lines(records))})

// parent: two turns. child: a fork after the first `keep` records of it.
async function forked(root, {day = '01', patch = {}} = {}) {
  const parentId = uuid(5), childId = uuid(6)
  const parent = paginated([meta(root, parentId), started('p1'), contextOf(root, 'p1'), settings(root, parentId),
    said('任务原文：流式导出，禁止部署'), completed('p1'), started('p2'), contextOf(root, 'p2'), said('修正：分页 500'),
    completed('p2'), started('p3'), said('分叉之后父会话的话'), completed('p3')])
  await save(rollout(root, parentId), parent)
  const kept = parent.slice(0, 10)
  const base = reference(parentId, kept)
  const child = paginated([meta(root, childId, {history_base: {...base, ...patch}, forked_from_id: parentId}),
    settings(root, childId), started('turn'), contextOf(root, 'turn'), said('继续'), completed('turn', limit)],
    base.end_ordinal_exclusive)
  const file = rollout(root, childId, day)
  await mkdir(path.dirname(file), {recursive: true})
  await save(file, child)
  return {file, parentId, childId, parent, child}
}

test('a fork reads its parent up to the fork point, also from another folder or the archive', async t => {
  for (const place of ['sessions', 'archived_sessions']) {
    const root = await home(t)
    const {file, parentId, childId} = await forked(root, {day: '02'})
    if (place === 'archived_sessions') {
      await mkdir(path.join(root, place))
      await rename(rollout(root, parentId), path.join(root, place, path.basename(rollout(root, parentId))))
    }
    const result = await readHandoff(root, file, request(childId))
    assert.deepEqual(result.brief.user.map(item => item.text), ['任务原文：流式导出，禁止部署', '修正：分页 500', '继续'], place)
    assert.equal(result.brief.source, childId)
  }
})

test('a history that cannot be read whole is reported and nothing is prepared', async t => {
  for (const damage of [
    async (root, {parentId}) => rm(rollout(root, parentId)),
    async (root, {parentId, parent}) => save(rollout(root, parentId), parent.slice(0, 5)),
    async root => ({patch: {end_byte_offset: 40}}),
    async root => ({patch: {end_ordinal_exclusive: 99}})
  ]) {
    const root = await home(t)
    const probe = String(damage).includes('patch') ? await damage(root) : undefined
    const made = await forked(root, probe)
    if (!probe) await damage(root, made)
    const result = await readHandoff(root, made.file, request(made.childId))
    assert.equal(result.status, 'history-unreadable', String(damage))
    assert.equal(result.brief, undefined)
    const forbidden = () => assert.fail('a partial brief')
    assert.equal(await transfer(root, request(made.childId), forbidden, forbidden, forbidden), 'history-unreadable')
  }
})

test('a compressed parent is read where zstd is available, and reported where it is not', async t => {
  const root = await home(t)
  const {file, parentId, childId} = await forked(root)
  const plain = rollout(root, parentId)
  const bytes = await readFile(plain)
  const supported = Boolean(zlib.zstdCompressSync)
  await writeFile(plain + '.zst', supported ? zlib.zstdCompressSync(bytes) : bytes)
  await rm(plain)
  const result = await readHandoff(root, file, request(childId))
  if (supported) assert.equal(result.brief.user.length, 3)
  else assert.equal(result.status, 'history-unreadable')
})

test('a rewound thread is read from its newest branch and that branch\'s history', async t => {
  const root = await home(t)
  const first = paginated([meta(root, id), started('a'), contextOf(root, 'a'), settings(root, id), said('任务'),
    completed('a'), started('b'), contextOf(root, 'b'), said('会被撤销'), completed('b')])
  await save(rollout(root, id), first)
  const branch = async (n, base, records, day) => {
    const branchId = uuid(n, new Date(+time + n * 60_000))
    const file = path.join(dayFolder(root, day), 'rollout-2026-01-02T09-00-00-' + id + '_' + branchId + '.jsonl')
    await mkdir(path.dirname(file), {recursive: true})
    const all = paginated([meta(root, id, {history_base: base}), ...records], base.end_ordinal_exclusive)
    await save(file, all)
    return {file, branchId, all}
  }
  const one = await branch(7, reference(id, first.slice(0, 6)),
    [started('c'), contextOf(root, 'c'), said('改过的要求'), completed('c'), started('d'), said('又被撤销'), completed('d')], '02')
  // A second rewind names the previous branch, not the thread.
  const two = await branch(8, reference(one.branchId, one.all.slice(0, 5)),
    [started('turn'), contextOf(root, 'turn'), said('继续'), completed('turn', limit)], '03')
  assert.equal(await findRollout(root, id), two.file)
  const result = await readHandoff(root, two.file, request())
  assert.deepEqual(result.brief.user.map(item => item.text), ['任务', '改过的要求', '继续'])
})

test('a rewound successor still counts as having received the handoff', async t => {
  const root = await home(t)
  const first = paginated([meta(root, next, {originator: 'pirten_guard'}), started('a'),
    said(promptFor(id, 'brief.json')), completed('a'), started('b'), said('撤销'), completed('b')])
  await save(rollout(root, next), first)
  const branchId = uuid(7, new Date(+time + 60_000))
  await save(path.join(dayFolder(root), 'rollout-x-' + next + '_' + branchId + '.jsonl'),
    paginated([meta(root, next, {originator: 'pirten_guard', history_base: reference(next, first.slice(0, 4))})], 4))
  assert.equal(await handoffStarted(root, next, id), true)
})

test('a fork of a successor keeps its window and the chain of requirements', async t => {
  const root = await home(t)
  const origin = uuid(3), successorId = uuid(4), childId = uuid(6)
  const folder = path.join(root, 'pirten-handoff', origin)
  await mkdir(folder, {recursive: true})
  await writeFile(path.join(folder, 'brief.json'), JSON.stringify({source: origin, cwd: root,
    user: [{text: '最早的任务'}], progress: [], files: []}))
  await mkdir(path.dirname(surfaceFile(root, successorId)), {recursive: true})
  await writeFile(surfaceFile(root, successorId), JSON.stringify({surface: 'desktop', source: origin}))
  const parent = paginated([meta(root, successorId, {originator: 'pirten_guard'}), started('a'),
    said(promptFor(origin, 'brief.json')), completed('a')])
  await save(rollout(root, successorId), parent)
  // The fork keeps the originator and moves to a new worktree.
  const worktree = path.join(root, 'worktree')
  const child = paginated([meta(worktree, childId, {originator: 'pirten_guard', forked_from_id: successorId,
    history_base: reference(successorId, parent)}), settings(worktree, childId), started('turn'),
    contextOf(worktree, 'turn'), said('在分叉里继续'), completed('turn', limit)], parent.length)
  await save(rollout(root, childId), child)
  const result = await readHandoff(root, rollout(root, childId), request(childId))
  assert.equal(result.surface, 'desktop')
  assert.equal(result.brief.parent, origin)
  assert.equal(result.brief.cwd, worktree)
  assert.deepEqual(result.brief.user.map(item => item.text), ['最早的任务', '在分叉里继续'])
})

const picture = (n, size = 8) => 'data:image/png;base64,' + String(n).padStart(size, 'A')

test('editor, package and runtime agree on defaults including literal backslashes and braces', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const html = await readFile(new URL('../page/index.html', import.meta.url), 'utf8')
  assert.deepEqual(continuation(manifest.magpie.options), continuation())
  assert.equal(manifest.magpie.options.imagesAsPaths, false)
  assert.equal(manifest.magpie.options.handoffRetentionHours, 24)
  assert.deepEqual([undefined, 0, 1, 48, 999].map(hours => handoffRetentionHours({handoffRetentionHours: hours})), [24, 0, 1, 48, 720])
  assert.ok(html.includes('>' + defaultPrompt + '</textarea>'))
  assert.ok(html.includes('>' + defaultChildPrompt + '</textarea>'))
  assert.equal(continuation({handoffPrompt:'   '}).prompt, defaultPrompt)
  assert.equal(continuation({subagentPrompt:'\0'}).childPrompt, defaultChildPrompt)
  assert.equal(renderTemplate('{cwd} {provider} {unknown}', {cwd:'D:\\{provider}\\$&', provider:'local'}),
    'D:\\{provider}\\$& local {unknown}')
  assert.equal(configuredPrompt(id, 'b.json', '继续'), '【Pirten 自动接续 ' + id + '】请用 UTF-8 读取「b.json」。\n继续')
})

test('configurable summary size keeps only the chosen requirements, progress, paths and images', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  await save(file, [meta(root, id), started('turn'), contextOf(root, 'turn'), settings(root, id),
    said('原要求', undefined, [picture(1)]), said('较早修正'), said('最新修正', undefined, [picture(2)]),
    message('assistant', [{type:'output_text',text:'进度'}], undefined, {phase:'commentary'}),
    record('response_item', {type:'custom_tool_call', name:'apply_patch', call_id:'a', input:'*** Update File: pay.java'}),
    event('item_completed', {turn_id:'turn', item:{type:'CommandExecution', exit_code:1}}),
    completed('turn', limit)])
  const preferences = continuation({userMessages:2, progressMessages:0, fileCount:0, imageCount:0, includeTools:false})
  const {brief, turn} = await readHandoff(root, file, request(id, {preferences}))
  assert.deepEqual(brief.user.map(item => item.text), ['原要求','最新修正'])
  assert.equal(brief.omittedMessages, 1)
  assert.equal(brief.omittedImages, 2)
  assert.equal(turn.attachments, undefined)
  assert.deepEqual(brief.progress, [])
  assert.deepEqual(brief.files, [])
  assert.equal(brief.lastTool, undefined)
  assert.equal(brief.lastCommand, undefined)
  const single = await readHandoff(root, file, request(id, {preferences:continuation({userMessages:1})}))
  assert.deepEqual(single.brief.user.map(item => item.text), ['最新修正'])
  assert.deepEqual(single.turn.attachments.map(image => image.url), [picture(2)])
  assert.equal(single.brief.lastCommand.exitCode, 1)
  assert.equal(single.brief.progress[0].text, '进度')
  assert.deepEqual(single.brief.files, ['pay.java'])
})

test('image path conversion is opt-in and keeps the queued handoff text-only', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  const image = 'data:image/png;base64,AQID'
  await save(file, [meta(root, id), started('turn'), contextOf(root, 'turn'), settings(root, id),
    said('请看这张图', undefined, [image]), completed('turn', limit)])
  assert.equal(continuation().imagesAsPaths, false)
  const result = await readHandoff(root, file, request(id, {preferences: continuation({imagesAsPaths: true})}))
  assert.equal(result.turn.attachments, undefined)
  await result.saveImages(handoffFolder(root, id))
  assert.equal(result.brief.imageFiles.length, 1)
  assert.match(result.brief.user[0].text, /图片已保存为本地文件/)
  assert.match(result.brief.user[0].text, new RegExp(result.brief.imageFiles[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.deepEqual([...await readFile(result.brief.imageFiles[0])], [1, 2, 3])
  assert.equal(JSON.stringify(result.brief).includes('base64'), false)
  const peer = codex(root)
  await mkdir(path.join(root, 'pirten-handoff', result.brief.source), {recursive: true})
  await successorFor(root, {turn: result.turn, brief: result.brief, surface: result.surface,
    prompt: briefPrompt(result.brief, 'brief.json')}, ['codex'], peer.open)
  assert.equal(peer.queue[0].input.length, 1)
  assert.equal(peer.queue[0].input[0].type, 'text')
  assert.equal(peer.sent('thread/name/set').name, result.brief.handoffTitle)
})

test('handoff titles use the source title and increment across a continuation chain', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  await save(file, [meta(root, id), started('turn'), contextOf(root, 'turn'), settings(root, id),
    event('thread_name_updated', {thread_id: id, name: '支付结算 · 订单'}), said('修复问题'), completed('turn', limit)])
  const first = await readHandoff(root, file, request())
  assert.equal(first.brief.handoffTitle, '接续支付结算 · 订单')
  assert.match(briefPrompt(first.brief, 'brief.json'), /^接续支付结算 · 订单\n/)
  await mkdir(path.join(root, 'pirten-handoff', id), {recursive: true})
  await writeFile(path.join(root, 'pirten-handoff', id, 'brief.json'), JSON.stringify(first.brief))
  await mkdir(path.dirname(surfaceFile(root, next)), {recursive: true})
  await writeFile(surfaceFile(root, next), JSON.stringify({surface: 'desktop', source: id}))
  const nextFile = rollout(root, next)
  await save(nextFile, [meta(root, next, {originator: 'pirten_guard'}), started('turn'), contextOf(root, 'turn'),
    settings(root, next), said(briefPrompt(first.brief, 'brief.json')), completed('turn', limit)])
  const second = await readHandoff(root, nextFile, request(next))
  assert.equal(second.brief.handoffTitle, '接续2支付结算 · 订单')
  const third = uuid(3)
  await mkdir(handoffFolder(root, next), {recursive: true})
  await writeFile(path.join(handoffFolder(root, next), 'brief.json'), JSON.stringify(second.brief))
  await writeFile(surfaceFile(root, third), JSON.stringify({surface: 'desktop', source: next}))
  const prompt = briefPrompt(second.brief, 'brief.json')
  await save(rollout(root, third), [meta(root, third, {originator: 'pirten_guard'}), started('turn'), contextOf(root, 'turn'),
    settings(root, third), said(prompt), completed('turn', limit)])
  const chain = await readHandoff(root, rollout(root, third), request(third))
  assert.equal(chain.brief.handoffTitle, '接续3支付结算 · 订单')
  assert.match(briefPrompt(chain.brief, 'brief.json'), /^接续3支付结算 · 订单\n【Pirten 自动接续 /)
})

test('the latest indexed name works without a title event, including emoji, custom text and single-line terminals', async t => {
  const root = await home(t)
  const file = await source(root)
  const title = '开发/测试 ' + '💡'.repeat(64)
  await save(path.join(root, 'session_index.jsonl'), [
    {id, thread_name:'之前的标题'}, {id:next, thread_name:'无关会话'}, {id, thread_name:title}])
  const {brief} = await readHandoff(root, file, request())
  assert.equal(brief.handoffTitle, '接续' + title)
  const prompt = briefPrompt({...brief, customPrompt:'读取{brief}继续'}, 'abc.json')
  assert.equal(prompt, '接续' + title + '\n【Pirten 自动接续 ' + id + '】读取abc.json继续')
  assert.equal(prompt.match(handoffTag)?.[1], id)
  assert.equal(prompt.replace('\n', ' ').match(handoffTag)?.[1], id)
  assert.equal(promptFor(id, 'abc.json').match(handoffTag)?.[1], id)
})

test('manual reuse of a keyed brief keeps the title and independent image copies across automatic cleanup', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  const preferences = continuation({imagesAsPaths:true})
  await save(file, [meta(root, id, {title:'检查图片'}), started('turn'), contextOf(root, 'turn'), settings(root, id),
    said('原始提问', undefined, ['data:image/png;base64,AQID']), completed('turn', limit)])
  const {brief, saveImages} = await readHandoff(root, file, request(id, {preferences}))
  const key = await turnKey(root, id, 'turn')
  const folder = handoffFolder(root, id, key)
  await assert.rejects(readFile(path.join(folder, 'brief.json')), {code:'ENOENT'})
  await saveImages(folder)
  const saved = path.join(folder, 'brief.json')
  const body = JSON.stringify(brief, null, 2)
  await writeFile(saved, body)
  await writeFile(path.join(folder, 'launch.lock'), '123')
  await mkdir(path.dirname(surfaceFile(root, next)), {recursive:true})
  await writeFile(surfaceFile(root, next), JSON.stringify({surface:'desktop', source:id, key}))
  const receiving = thread => [meta(root, thread, thread === next ? {originator:'pirten_guard'} : {}),
    started('turn'), contextOf(root, 'turn'), settings(root, thread), said(briefPrompt(brief, saved)),
    record('response_item', {type:'function_call_output', output:body}),
    record('token_usage_record', {thread_id:thread, turn_id:'turn'}), said('继续检查'), completed('turn', limit)]
  await save(rollout(root, next), receiving(next))
  assert.equal(await cleanupReadBrief(root, next, undefined, undefined, undefined, +time), 'retained')
  const manual = uuid(4)
  await save(rollout(root, manual), receiving(manual))
  const copy = await readHandoff(root, rollout(root, manual), request(manual, {preferences}))
  assert.equal(copy.brief.handoffTitle, '接续2检查图片')
  assert.equal(copy.brief.user.length, 2)
  await copy.saveImages(handoffFolder(root, manual))
  const image = copy.brief.imageFiles[0]
  assert.notEqual(image, brief.imageFiles[0])
  assert.ok(copy.brief.user[0].text.includes(image))
  assert.ok(!copy.brief.user[0].text.includes(brief.imageFiles[0]))
  assert.equal(await expireRetainedBriefs(root, +time + 86_399_999), 0)
  assert.equal(await readFile(saved, 'utf8'), body)
  assert.equal(await expireRetainedBriefs(root, +time + 86_400_000), 1)
  await assert.rejects(readFile(saved), {code:'ENOENT'})
  await assert.rejects(readFile(brief.imageFiles[0]), {code:'ENOENT'})
  assert.deepEqual([...await readFile(image)], [1,2,3])
  assert.equal(JSON.parse(await readFile(path.join(folder, 'launch.lock'))).reader, next)
})


test('pictures of the kept messages go with the handoff, capped, and on to the next one', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  const many = Array.from({length: 8}, (_, i) => picture(i))
  await save(file, [meta(root, id), started('turn'), contextOf(root, 'turn'), settings(root, id),
    said('照这张图做', undefined, [many[0], 'data:image/png;base64,' + 'A'.repeat(10_000_001)]),
    said('还有这些', undefined, [...many.slice(1), many[1], 'https://example.invalid/x.png']), completed('turn', limit)])
  const result = await readHandoff(root, file, request())
  assert.deepEqual(result.turn.attachments.map(item => item.url), [many[0], ...many.slice(3)])
  assert.equal(result.brief.omittedImages, 3)
  assert.deepEqual(result.brief.user.map(item => item.images), [true, true])
  assert.ok(!JSON.stringify(result.brief).includes('base64'))
  const peer = codex(root)
  await prepare(root, result, peer)
  const input = peer.queue[0].input
  assert.equal(input[0].text, promptFor(id, 'brief.json'))
  assert.deepEqual(input.slice(1), [many[0], ...many.slice(3)].map(url => ({type: 'image', url, detail: 'high'})))

  // The successor got them with its first message and passes them on.
  await mkdir(path.join(root, 'pirten-handoff', id), {recursive: true})
  await writeFile(path.join(root, 'pirten-handoff', id, 'brief.json'), JSON.stringify(result.brief))
  await mkdir(path.dirname(surfaceFile(root, next)), {recursive: true})
  await writeFile(surfaceFile(root, next), JSON.stringify({surface: 'desktop', source: id}))
  await save(rollout(root, next), [meta(root, next, {originator: 'pirten_guard'}), started('turn'),
    contextOf(root, 'turn'), settings(root, next), said(promptFor(id, 'brief.json'), undefined, [many[0], many[7]]),
    completed('turn', limit)])
  const chained = await readHandoff(root, rollout(root, next), request(next))
  assert.deepEqual(chained.turn.attachments.map(item => item.url), [many[0], many[7]])
})

test('no picture is sent to a supplier that refused non-text input', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  await save(file, [meta(root, id), started('a'), contextOf(root, 'a'), said('看图', undefined, [picture(1)]),
    completed('a', 'p2: 本站只收文本，请去掉图片、音频、文件等非文本内容'), started('turn'), contextOf(root, 'turn'),
    settings(root, id), said('继续'), completed('turn', limit)])
  const result = await readHandoff(root, file, request())
  assert.equal(result.turn.attachments, undefined)
  assert.equal(result.brief.omittedImages, 1)

  // A picture accepted later shows the block is over.
  const before = +time - 60_000
  await save(file, [meta(root, id), started('a', before), contextOf(root, 'a', undefined, before),
    said('看图', before, [picture(1)]), completed('a', 'pirten: 本站只收文本', before), started('b', before),
    contextOf(root, 'b', undefined, before), said('换一张', before, [picture(2)]), completed('b', undefined, before),
    started('turn'), contextOf(root, 'turn'), settings(root, id), said('继续'), completed('turn', limit)])
  const again = await readHandoff(root, file, request())
  assert.deepEqual(again.turn.attachments.map(item => item.url), [picture(1), picture(2)])
})

const notice = name => '【Pirten 子代理接续】这些子代理被供应商拒绝后中断：「' + name + '」见「' + name + '.json」。'

test('a sub-agent notice the failed work never finished with is carried to the successor', async t => {
  const root = await home(t)
  const file = rollout(root, id)
  const before = +time - 60_000
  await save(file, [meta(root, id), started('a', before), contextOf(root, 'a', undefined, before),
    settings(root, id, {}, before), said('总任务', before), completed('a', undefined, before),
    started('b', before), contextOf(root, 'b', undefined, before), said(notice('answered'), before), completed('b', undefined, before),
    started('c', before), contextOf(root, 'c', undefined, before), said(notice('stopped'), before),
    event('turn_aborted', {turn_id: 'c'}, before),
    started('d', before), contextOf(root, 'd', undefined, before), said(notice('failed-before'), before),
    completed('d', 'upstream closed', before),
    started('turn'), contextOf(root, 'turn'), said(notice('failed-turn')),
    message('assistant', [{type: 'output_text', text: '先看任务文件'}], undefined, {phase: 'commentary'}),
    completed('turn', limit)])
  const result = await readHandoff(root, file, request())
  assert.deepEqual(result.brief.user.map(item => item.text), ['总任务', notice('failed-before'), notice('failed-turn')])
  assert.ok(result.brief.user.every(item => !('turn' in item)))

  // Once the successor finishes a turn, the carried notice is dealt with.
  await mkdir(path.join(root, 'pirten-handoff', id), {recursive: true})
  await writeFile(path.join(root, 'pirten-handoff', id, 'brief.json'), JSON.stringify(result.brief))
  await mkdir(path.dirname(surfaceFile(root, next)), {recursive: true})
  await writeFile(surfaceFile(root, next), JSON.stringify({surface: 'desktop', source: id}))
  for (const [finished, expected] of [[false, 3], [true, 1]]) {
    await save(rollout(root, next), [meta(root, next, {originator: 'pirten_guard'}), started('a'), contextOf(root, 'a'),
      settings(root, next), said(promptFor(id, 'brief.json')), ...(finished ? [completed('a'), started('turn'),
        contextOf(root, 'turn'), said('下一步')] : []), completed(finished ? 'turn' : 'a', limit)])
    const chained = await readHandoff(root, rollout(root, next), request(next))
    assert.equal(chained.brief.user.length, expected + (finished ? 1 : 0), 'finished ' + finished)
  }
})
