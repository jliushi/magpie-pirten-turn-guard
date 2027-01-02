import test from 'node:test'
import * as zlib from 'node:zlib'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { scanLog, usageArchives } from '../logs.mjs'
import { magpieConfigDir } from '../config.mjs'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { candidate, historyFile, handoffFolder, handoffTag, readHandoff, surfaceFile } from '../handoff.mjs'
import { onProvider } from '../privacy.middleware.mjs'
import { helperResult, launchHandoff, launchPending, transfer } from '../launch.mjs'
import { followUsage, handoffDelay } from '../pirten.hooks.mjs'
import { supplierStop } from '../stop.mjs'
import { successorFor } from '../successor.mjs'

const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const usageFile = path.join(magpieConfigDir(), 'usage.jsonl')
const reference = /pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g

async function requireLocalFile(file, label) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    assert.fail(`本机历史回放缺少 ${label}，无法验证真实故障链路: ${error.code}`)
  }
}

async function usageRows() {
  const rows = []
  for (const file of [...await usageArchives(usageFile), usageFile]) {
    await scanLog(file, row => {
      if (['codex', 'pirten_guard'].includes(row.agent) &&
          (row.status >= 400 || row.ms > 1200000)) rows.push(row)
    })
  }
  return rows
}

// Classify expected outcomes from the gateway, before invoking plugin code.
// Replaying today's EOF would hide old limits when the user later continued.
const usage = await usageRows()
const failures = usage.filter(row =>
  ['pirten', 'p2'].includes(row.provider) && row.agent === 'codex' && !row.kind &&
  row.status === 400 && row.upstream_status === 400 && row.ep === '/v1/responses' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-7/i.test(row.session) && (!row.native_session || row.native_session === row.session) &&
  (!row.client_ip || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.client_ip)))

test('replays supplier stop decisions from local usage including the Dec 30 idle review', t => {
  const providers = new Set(['pirten', 'p2'])
  const counts = new Map()
  // Label the recorded responses independently of their status and the plugin's patterns.
  const samples = [
    ['敏感违规内容，后续请求已自动中止', 'sensitive-content'],
    ['用占位符替换真实内容，本会话已停止', 'masking-placeholder'],
    ['已永久停用 API 调用', 'account-disabled'],
    ['历史上下文引用无效'], ['No active subscription'], ['只收文本'], ['接口认证头代码'],
    ['仅开放 OpenAI Responses'], ['上游未能完成请求'], ['请新开会话继续'], ['请直接新开一个会话继续']
  ]
  let reviewed = false
  for (const row of usage) {
    if (!providers.has(row.provider) || !['codex', 'pirten_guard'].includes(row.agent) || row.kind ||
        row.ep?.split(' → ')[0] !== '/v1/responses' || !(row.status >= 400) ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-7/i.test(row.session) || (row.native_session && row.native_session !== row.session) ||
        (row.client_ip && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.client_ip))) continue
    const transient = row.status >= 500 || [408, 409, 425, 429, 499].includes(row.status)
    const sample = transient ? ['transient'] : samples.find(([fragment]) => row.err?.includes(fragment))
    if (!sample) continue
    const [fragment, expected] = sample
    const result = supplierStop(row, providers)
    assert.deepEqual(result, expected ? {session: row.session, category: expected} : undefined, row.t)
    if (expected) {
      const ended = Date.parse(row.t) + Number(row.ms)
      assert.equal(supplierStop(row, providers, ended), undefined, 'already resumed: ' + row.t)
      assert.deepEqual(supplierStop(row, providers, ended - 1), result)
    }
    const key = expected || fragment
    counts.set(key, (counts.get(key) || 0) + 1)
    if (row.session.endsWith('c9a8accc') && row.t.startsWith('2026-12-30T13:24:')) {
      assert.equal(result?.category, 'masking-placeholder')
      reviewed = true
    }
  }
  assert.ok(reviewed, '缺少 12 月 30 日自动审查被拒的记录')
  for (const key of ['sensitive-content', 'account-disabled', '历史上下文引用无效', 'No active subscription',
    '请新开会话继续', '请直接新开一个会话继续', 'transient']) assert.ok(counts.has(key), key)
  t.diagnostic(JSON.stringify(Object.fromEntries(counts)))
})

async function historyFor(row) {
  const file = await historyFile(codexHome, row.session)
  assert.ok(file, '找不到本机会话 ' + row.session.slice(0, 8))
  const text = file.endsWith('.zst') ? zlib.zstdDecompressSync(await readFile(file)).toString('utf8')
    : await requireLocalFile(file, 'rollout')
  const records = text.split('\n').filter(Boolean).map(line => JSON.parse(line))
  return {file, records}
}

function snapshot(records, ended, label) {
  let nearest = -1
  let distance = 10001
  for (const [index, record] of records.entries()) {
    if (record.type !== 'event_msg' || record.payload.type !== 'task_complete' || !record.payload.error) continue
    const delta = Math.abs(Date.parse(record.timestamp) - ended)
    if (delta < distance) {
      nearest = index
      distance = delta
    }
  }
  assert.notEqual(nearest, -1, label + ' 未找到对应的失败轮次')
  // Include command bookkeeping which can arrive even a minute later.
  let end = nearest + 1
  while (records[end]?.payload?.type === 'item_completed' &&
         records[end].payload.item?.type === 'CommandExecution' &&
         records[end].payload.turn_id === records[nearest].payload.turn_id) end++
  return records.slice(0, end)
}

function serialize(records) {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n'
}

async function replay(row, expected, checkDuplicate, checkLaunch) {
  const label = row.session.slice(0, 8) + ' ' + row.t
  const ended = Date.parse(row.t) + Number(row.ms)
  const providers = new Set([row.provider])
  const root = await mkdtemp(path.join(os.tmpdir(), 'pirten-history-replay-'))
  try {
    const usage = path.join(root, 'usage.jsonl')
    const requests = []
    const poll = followUsage(usage, request => requests.push(request), undefined, item => supplierStop(item, providers))
    await writeFile(usage, JSON.stringify(row) + '\n')
    await poll(ended, providers)
    assert.equal(requests.length, expected ? 1 : 0, label)
    if (!expected) return false
    return await replayTurn(root, row, requests[0], label, checkDuplicate, checkLaunch)
  } finally {
    await rm(root, {recursive:true, force:true})
  }
}

async function replayTurn(root, row, request, label, checkDuplicate, checkLaunch) {
  const ended = request.ended
  const history = await historyFor(row)
  const records = snapshot(history.records, ended, label)
  const parentOf = items => items.filter(r => r.type === 'response_item' && r.payload.role === 'user')
    .flatMap(r => r.payload.content).map(p => p.text?.match(handoffTag)?.[1]).find(Boolean)
  let parent = parentOf(records), inheritedLink
  // Simulate the active record at the original failure, never the live archive.
  const day = new Date(parseInt(row.session.replaceAll('-', '').slice(0, 12), 16))
  const file = path.join(root, 'sessions', ...day.toISOString().slice(0,10).split('-'), path.basename(history.file, '.zst'))
  await mkdir(path.dirname(file), {recursive:true})
  await writeFile(file, serialize(records))
  const copyLocal = async (from, to, readLink = false) => {
    try {
      await mkdir(path.dirname(to), {recursive:true})
      await copyFile(from, to)
      if (readLink) return JSON.parse(await readFile(to, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  // A fork or rewound thread keeps its earlier records in the files it names.
  for (let base = records[0].payload.history_base; base;) {
    const source = await historyFile(codexHome, base.thread_id, {base:true})
    assert.ok(source, label + ' 找不到分支会话引用的历史')
    const target = path.join(root, path.relative(codexHome, source))
    await mkdir(path.dirname(target), {recursive: true})
    await copyFile(source, target)
    // A fork of a handoff inherits the original thread's desktop or CLI window.
    const link = await copyLocal(surfaceFile(codexHome, base.thread_id), surfaceFile(root, base.thread_id), true)
    const bytes = await readFile(source)
    const text = source.endsWith('.zst') ? zlib.zstdDecompressSync(bytes) : bytes
    const inherited = text.subarray(0, base.end_byte_offset).toString('utf8').split('\n').filter(Boolean).map(JSON.parse)
    const original = parentOf(inherited)
    if (original) {
      parent = original
      inheritedLink = link
    }
    base = inherited[0].payload.history_base
  }
  // Validate chains against their original read-only receipts before moving
  // the working directory into the isolated terminal simulation.
  const result = await readHandoff(codexHome, file, request)
  assert.ok(result, label)
  if (sampleLabel(row) === 'turn or call limit') assert.equal(result.trigger, 'turn', label)
  if (sampleLabel(row) === 'input limit') assert.equal(result.trigger, 'context', label)
  // Ensure the faster default still waits for the actual Codex stop
  // record, including when usage.jsonl was read late in a poll cycle.
  const stop = Date.parse(result.brief.stoppedAt)
  const poll = ended + 900
  assert.ok(poll + handoffDelay(ended, undefined, poll) >= stop, label + ' 接续早于错误落盘')
  assert.equal(result.brief.parent, parent, label)
  const edits = records.filter(r => r.type === 'event_msg' && r.payload.type === 'item_completed' &&
    r.payload.item?.type === 'FileChange' && r.payload.item.status === 'completed')
  const paths = new Set(edits.flatMap(r => Object.keys(r.payload.item.changes)))
  if (paths.size <= 80) {
    for (const name of paths) assert.ok(result.brief.files.includes(name), label + ' 摘要遗漏成功修改的文件')
  }
  // Reuse the original parent receipt and cwd. Only the isolated copy is
  // writable. The launcher and the queue below are in-memory stand-ins.
  const ownLink = await copyLocal(surfaceFile(codexHome, row.session), surfaceFile(root, row.session), true)
  const link = inheritedLink || ownLink
  if (parent) {
    for (const name of ['brief.json', 'launch.lock']) {
      await copyLocal(path.join(handoffFolder(codexHome, parent, link?.key), name),
        path.join(handoffFolder(root, parent, link?.key), name))
    }
  } else {
    for (const record of records) {
      if (record.type === 'session_meta' || record.type === 'turn_context') record.payload.cwd = root
      if (record.payload.type === 'thread_settings_applied' && record.payload.thread_id === row.session &&
          record.payload.thread_settings.cwd === result.brief.cwd) record.payload.thread_settings.cwd = root
    }
    await writeFile(file, serialize(records))
  }
  // The recorded 14:41 rejection came after two replies and no intervening
  // question. The next one at 14:42 followed a new question.
  if (row.session.startsWith('01a2b63b-') && row.t.startsWith('2026-12-27T14:41:57')) {
    const after = records.slice(records.findLastIndex(record => record.type === 'response_item' &&
      record.payload.role === 'user' && record.payload.content.some(part => handoffTag.test(part.text)))+1)
    assert.equal(after.filter(record => record.type === 'token_usage_record').length, 2)
    assert.equal(after.some(record => record.type === 'response_item' && record.payload.role === 'user'), false)
    assert.equal(sampleLabel(row), 'invalid history reference')
    const forbidden = () => assert.fail('early failure started a second chain')
    assert.equal(await transfer(root, request, forbidden, forbidden, forbidden), 'early-limit')
    return false
  }
  if (typeof checkLaunch === 'function') return await checkLaunch(root, request, result)
  let launches = 0, prepared = 0, submitted = 0, consumed = 0
  const queued = '01a2c74f-c3b6-7990-99bd-280cc8aff729'
  const queue = []
  const created = new Date(parseInt(queued.replaceAll('-', '').slice(0, 12), 16))
  const date = [created.getFullYear(),created.getMonth()+1,created.getDate()].map(n => String(n).padStart(2,'0'))
  const dir = path.join(root, 'sessions', ...date)
  const target = path.join(dir, 'rollout-replayed-' + queued + '.jsonl')
  await mkdir(dir, {recursive:true})
  const prepare = async (home, input) => {
    assert.equal(++prepared, 1)
    assert.equal(input.turn.model, request.model)
    const prefix = input.brief.handoffTitle ? input.brief.handoffTitle + '\n' : ''
    assert.ok(input.prompt.startsWith(prefix + '【Pirten 自动接续 ' + row.session + '】'))
    // Simulate only the local RPC peer. Exercise the real queue, saved id,
    // and recovery logic even when the server dies before acknowledging add.
    const {turn, brief} = input
    const settings = turn.applied || {}
    const policy = turn.sandbox_policy
    const sandbox = {type:{'read-only':'readOnly', 'workspace-write':'workspaceWrite',
      'danger-full-access':'dangerFullAccess'}[policy.type]}
    if (policy.type !== 'danger-full-access') sandbox.networkAccess = policy.network_access ?? false
    if (policy.type === 'workspace-write') {
      sandbox.writableRoots = policy.writable_roots ?? []
      sandbox.excludeTmpdirEnvVar = policy.exclude_tmpdir_env_var ?? false
      sandbox.excludeSlashTmp = policy.exclude_slash_tmp ?? false
    }
    const profile = {thread:{id:queued, source:'vscode', originator:'pirten_guard'}, model:turn.model,
      modelProvider:'magpie', cwd:brief.cwd, approvalPolicy:turn.approval_policy, approvalsReviewer:turn.approvals_reviewer,
      reasoningEffort:turn.effort, serviceTier:settings.service_tier, runtimeWorkspaceRoots:settings.runtime_workspace_roots,
      disabledPluginIds:settings.disabled_plugin_ids, activePermissionProfile:settings.active_permission_profile}
    const open = (_, env, work, shared) => work({async call(method, params) {
      if (method === 'thread/start') return {...profile, sandbox}
      assert.equal(params.threadId, queued)
      if (method === 'thread/name/set') {
        assert.equal(params.name, brief.handoffTitle)
        return {}
      }
      if (method === 'thread/inject_items') return {}
      if (method === 'thread/settings/update') {
        profile.activePermissionProfile = {id:params.permissions}
        profile.sandbox = params.sandboxPolicy || sandbox
        await writeFile(target, serialize([{type:'turn_context',payload:turn},
          {type:'event_msg',payload:{type:'thread_settings_applied', thread_id:queued, thread_settings:settings}}]))
        return {}
      }
      if (method === 'thread/queue/list') return {data:queue.slice()}
      if (method === 'thread/queue/add') {
        submitted++
        const saved = path.join(handoffFolder(root, request.id, input.key), 'successor.json')
        assert.equal(JSON.parse(await readFile(saved, 'utf8')).thread, queued)
        queue.push({id:'saved', ...params})
        throw new Error('app-server-closed')
      }
      assert.equal(method, 'thread/resume')
      if (shared) {
        const text = queue.shift().input[0].text
        assert.equal(text, input.prompt)
        await appendFile(target, serialize([{type:'response_item',payload:{type:'message',role:'user',
          content:[{type:'input_text',text}]}}]))
        consumed++
      }
      return profile
    }})
    return successorFor(home, input, ['offline'], open)
  }
  const launch = async (turn, brief, saved, options) => {
    assert.equal(options.successor, queued)
    launches++
    assert.equal(turn.model, request.model)
    assert.equal(brief.source, request.id)
    const stored = JSON.parse(await readFile(saved, 'utf8'))
    assert.equal(Object.hasOwn(stored, 'rollout'), false)
    assert.equal(Object.hasOwn(stored, 'sourceLog'), false)
    return launchHandoff(turn, brief, saved, options, () => checkLaunch ?? 26)
  }
  const desktop = () => { launches++; return 'desktop-not-opened' }
  const run = () => transfer(root, request, launch, prepare, desktop, async () => {})
  assert.equal(await run(), 'resumed-background', label)
  if (checkDuplicate) assert.equal(await run(), 'duplicate', label)
  assert.equal(prepared, 1, label)
  assert.equal(launches, 1, label)
  assert.equal(submitted, 1, label)
  assert.equal(consumed, 1, label)
  assert.deepEqual(queue, [], label)
  return true
}

async function replayFocus(t, sample, label, recoverAt) {
  const row = failures.find(r => r.session.startsWith(sample) && /100\s*轮上限/.test(r.err))
  assert.ok(row, 'missing ' + label + ' original-tab sample')
  // Both logs recorded -1,36,3. Use the real gateway/turn and simulate the
  // unrecorded footer until focus returns (17:17:17 screenshot for 17:08:58).
  const script = `
import io, json, sys
from pathlib import Path
from unittest.mock import Mock, patch
sys.path.insert(0, sys.argv[1])
import test_same_tab as replay
tab = replay.tab
saved = Path(sys.argv[2])
replay.MODEL = sys.argv[3]
case = replay.ResumeReplay()
case.setUp()
try:
    successor = sys.argv[8]
    command = "/resume " + successor
    def owner(file):
        return None if file.stem == successor and not case.loaded else 42
    case.time = int(sys.argv[4]) / 1000
    title = json.loads(saved.read_text(encoding="utf-8")).get("handoffTitle")
    prompt = (title + " " if title else "") + "【Pirten 自动接续 " + saved.parent.name.split(".")[0] + "】离线回放"
    rows = [""] * 33 + ["■ " + sys.argv[5], "", replay.EMPTY]
    footer = ["", "  GPT-6.3 Astra · pirten xhigh fast · D:/demo 排查Pirten插件未生效及未接续原因",
              "  ← for agents · ? for shortcuts            ⚠ 1 warning · f2 to view"]
    def frame(expected=None):
        if case.sent:
            return case.frame
        status = footer if case.time * 1000 >= int(sys.argv[6]) else [*footer[:2], "unknown"]
        return tab.composer_frame(2, rows, status, False)
    env = {"PIRTEN_GUARD_UNSENT": str(saved.with_name("launch.unsent")),
           "PIRTEN_GUARD_PID": sys.argv[7], "PIRTEN_GUARD_SUCCESSOR": successor}
    diagnostic = io.StringIO()
    with patch.object(tab, "kernel", Mock()), patch.object(tab, "screen", side_effect=frame), \\
         patch.object(tab.sys, "stderr", diagnostic), patch.object(tab, "codex_owner", side_effect=owner), patch.object(tab, "claim_typing", replay.claim_first_key), \\
         patch.dict(tab.os.environ, env, clear=True):
        code = tab.main(saved, replay.MODEL, prompt)
    assert case.sent == ([] if code else [command, chr(13)]), (code, len(case.sent))
    print(json.dumps([code, round(case.time * 1000), len(case.sent), diagnostic.getvalue()]))
finally:
    case.doCleanups()
`
  await replay(row, true, false, async (root, request) => {
    await mkdir(path.join(root, 'thread-writer-locks'))
    await writeFile(path.join(root, 'thread-writer-locks', request.id + '.lock'), '')
    let clock = 0
    const checks = []
    const consoleReplay = (turn, brief, saved, options) => launchHandoff(turn, brief, saved, options, () => {
      const [code, ms, keys, diagnostic] = JSON.parse(execFileSync('py',
        ['-3', '-I', '-B', '-c', script, import.meta.dirname, saved, turn.model, String(clock), row.err, String(recoverAt), String(options.focusPid || ''), options.successor],
        {windowsHide: true, encoding: 'utf8', timeout: 15000}))
      checks.push([code, keys])
      clock = ms
      assert.ok(clock < recoverAt + 35000)
      if (code === 25) assert.match(diagnostic, /^pirten-frame=-1,36,3 footer 42/)
      return helperResult(code, diagnostic)
    })
    const thread = '01a2c74f-c3b6-7990-99bd-280cc8aff729'
    const created = new Date(parseInt(thread.replaceAll('-', '').slice(0, 12), 16))
    const date = [created.getFullYear(), created.getMonth() + 1, created.getDate()].map(n => String(n).padStart(2,'0'))
    const dir = path.join(root, 'sessions', ...date)
    await mkdir(dir, {recursive:true})
    let queued, activations = 0
    const prepare = async (home, input) => {
      assert.equal(queued, undefined)
      queued = input.prompt
      const activate = async () => {
        activations++
        const received = {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:queued}]}}
        await writeFile(path.join(dir, 'rollout-test-' + thread + '.jsonl'), serialize([received]))
        return true
      }
      return {thread, started:false, activate}
    }
    const launch = (...args) => launchPending(...args, consoleReplay, ms => { clock += ms }, () => clock)
    const results = await Promise.all([transfer(root, request, launch, prepare), transfer(root, request, launch, prepare)])
    assert.deepEqual(results.sort(), ['duplicate', 'resumed-background'])
    assert.ok(clock < recoverAt)
    assert.equal(activations, 1)
    assert.deepEqual(checks, [[25, 0]])
    await assert.rejects(readFile(path.join(root, 'pirten-handoff', request.id + '.focus.json')), {code:'ENOENT'})
    t.diagnostic(label + ' wait=' + clock + 'ms, background resumes=1, queued prompts=1, keys=0')
  })
}

test('Dec 30 10:47 limit continues while the original tab stays unfocused', t => replayFocus(t, '01a2c4b2-', '10:47', 2000))
test('Dec 30 17:08 limit continues while the original tab stays unfocused', t => replayFocus(t, '01a2c607-', '17:08', 499000))


test('Dec 25 compact rejections hand off exactly the two failed turns, including the one without turn_context', async t => {
  const rows = usage.filter(row => row.t.startsWith('2026-12-25') && row.provider === 'pirten' &&
    row.agent === 'codex' && row.kind === 'compact' && row.status === 400 && row.upstream_status === 400)
  assert.equal(rows.length, 5)
  const failed = []
  for (const row of rows) {
    const ended = Date.parse(row.t) + row.ms
    const request = candidate(row, ended, row.provider)
    assert.ok(request, row.t)
    const {file, records} = await historyFor(row)
    if (!['11:56:52','12:03:59'].includes(row.t.slice(11,19))) {
      assert.equal(await readHandoff(codexHome, file, request), undefined)
      continue
    }
    const stop = snapshot(records, ended, row.t).findLast(r => r.payload.type === 'task_complete')
    const result = await readHandoff(codexHome, file, request)
    assert.equal(result.turn.turn_id, stop.payload.turn_id)
    assert.equal(result.turn.model, request.model)
    assert.deepEqual(result.turn.sandbox_policy, records.findLast(r => r.type === 'turn_context' &&
      Date.parse(r.timestamp) <= Date.parse(stop.timestamp)).payload.sandbox_policy)
    assert.equal(await replay(row, true, true), true)
    failed.push(result.turn.turn_id)
  }
  assert.equal(new Set(failed).size, 2)
  t.diagnostic('compact rows=5, failed turns=2, still running=3')
})

test('Dec 30 23:05 loss of the writer diagnostic continues by id without typing twice', async () => {
  const row = failures.find(r => r.session.startsWith('01a2c6c5-') && r.t.startsWith('2026-12-30T23:05:44'))
  assert.ok(row)
  const noPid = helperResult(25, 'pirten-frame=-1,30,4\n')
  assert.equal(noPid, 25)
  assert.equal(await replay(row, true, true, noPid), true)
})

// Labels are only for the replay report. New wording must enter the suite too.
function sampleLabel(row) {
  const text = row.err || ''
  if (/敏感违规内容|脱敏代理用占位符/.test(text)) return 'explicit supplier stop'
  if (/(?:(?:80|100|130)\s*轮|(?:95|100|140)\s*次(?:调用)?)\s*上限/.test(text)) return 'turn or call limit'
  if (/(?:(?:250|400)\s*K|1\s*M)\s*上限/i.test(text)) return 'input limit'
  if (/历史上下文引用无效/.test(text)) return 'invalid history reference'
  return 'other upstream 400'
}

for (const title of ['turn or call limit', 'input limit', 'invalid history reference', 'other upstream 400', 'explicit supplier stop']) {
  test('replays all local ' + title + ' failures at the original turn', async t => {
    const rows = failures.filter(row => sampleLabel(row) === title)
    const expected = title !== 'explicit supplier stop'
    assert.ok(rows.length, '缺少本机历史 ' + title)
    const seen = new Set()
    let duplicateChecks = 0, resumed = 0
    for (const row of rows) {
      const repeated = expected && seen.has(row.session)
      const simulated = await replay(row, expected, repeated)
      if (simulated) resumed++
      if (repeated && simulated) duplicateChecks++
      seen.add(row.session)
    }
    if (title === 'turn or call limit') assert.ok(duplicateChecks > 0, '缺少重复的真实 400 回放')
    if (title === 'turn or call limit' || title === 'input limit') assert.equal(resumed, rows.length)
    t.diagnostic(title + ' rows=' + rows.length + ' resumed=' + resumed + ' lost ACKs recovered once=' + resumed +
      ' duplicate checks=' + duplicateChecks)
  })
}

function referenceCount(text) {
  reference.lastIndex = 0
  const count = (text.match(reference) || []).length
  reference.lastIndex = 0
  return count
}

test('replays sensitive-content stops without a handoff and checks repeated command literals before and after native masking', async t => {
  const rows = failures.filter(row => row.err?.includes('疑似真实密钥'))
  let hits = 0
  for (const row of rows) {
    const {records} = await historyFor(row)
    const history = snapshot(records, Date.parse(row.t) + Number(row.ms), row.t)
    const command = history.findLast(r => r.type === 'response_item' && r.payload.type === 'custom_tool_call')?.payload
    if (typeof command?.input !== 'string' || !command.input.includes('const sample =')) continue
    const scheme = ['Be', 'arer'].join('')
    const sample = command.input.match(new RegExp(scheme + ' +([a-zA-Z0-9_.-]+)'))?.[1]
    if (!sample || command.input.split(sample).length < 3) continue
    hits++
    const marker = '{{' + 'AUTH_HEADER_abcd2345' + '}}'
    // Model just the first replacement. Never run, log or resend recorded commands.
    for (const input of [command.input, command.input.replace(sample, marker)]) {
      const item = {type:command.type, input, call_id:command.call_id}
      const body = {input:[item]}
      const ctx = {agent:'codex',protocol:'responses',provider:{id:row.provider},session:row.session,
        options:{providers:[row.provider],protectTools:true}}
      assert.ok(onProvider(body,ctx), '工具调用未经过脱敏')
      assert.ok(!item.input.includes(sample) && !item.input.includes(scheme), '命令中仍有重复样例或认证方案')
      assert.equal(item.input.split(marker).length, input.split(marker).length)
      assert.equal(onProvider(body,ctx), undefined)
    }
    await replay(row, false, false)
  }
  assert.ok(hits > 0, '缺少含重复模拟值的真实命令')
  t.diagnostic('repeated command cases=' + hits)
})

test('replays real tool outputs and removes only copied supplier references', async () => {
  const rows = failures.filter(row => /历史上下文引用无效/.test(row.err || ''))
  const sessions = new Map(rows.map(row => [row.session, row]))
  let outputCount = 0
  let referenceCountTotal = 0
  for (const row of sessions.values()) {
    const {records} = await historyFor(row)
    for (const record of records) {
      const item = record.payload
      if (record.type !== 'response_item' || item?.type !== 'custom_tool_call_output') continue
      const count = referenceCount(JSON.stringify(item.output))
      if (!count) continue
      outputCount++
      referenceCountTotal += count
      const body = {input: [
        {type: 'reasoning', encrypted_content: 'pirten_ref:v1:' + 'r'.repeat(48)},
        {type: 'custom_tool_call_output', call_id: item.call_id, output: structuredClone(item.output)}
      ]}
      const result = onProvider(body, {
        agent: 'codex', protocol: 'responses', provider: {id: 'p2'}, session: row.session,
        options: {enabled: true, providers: ['p2'], protectTools: true}
      })
      assert.equal(referenceCount(JSON.stringify(result?.input?.[1]?.output ?? body.input[1].output)), 0,
        `工具输出仍保留历史引用: ${row.session.slice(0, 8)}`)
      assert.equal(referenceCount(result?.input?.[0]?.encrypted_content || ''), 1,
        '活动推理字段被错误改写')

      const untouched = structuredClone(item.output)
      assert.equal(onProvider({input: [{type: 'custom_tool_call_output', output: untouched}]}, {
        agent: 'codex', protocol: 'responses', provider: {id: 'other'},
        options: {enabled: true, providers: ['p2'], protectTools: true}
      }), undefined)
      assert.deepEqual(untouched, item.output)
      const normal = structuredClone(item.output)
      assert.equal(onProvider({input: [{type: 'custom_tool_call_output', output: normal}]}, {
        agent: 'claude', protocol: 'responses', provider: {id: 'p2'},
        options: {enabled: true, providers: ['p2'], protectTools: true}
      }), undefined)
      assert.deepEqual(normal, item.output)
    }
  }
  assert.ok(outputCount > 0, '本机历史没有找到真实工具输出引用')
  assert.ok(referenceCountTotal >= outputCount)
})

test('replays inline header redaction on the original tool outputs', async () => {
  const header = /\bauthorization["']?\s*[:=]\s*["']?bearer\b/i
  let hits = 0
  for (const row of failures.filter(row => row.err?.includes('接口认证头代码'))) {
    const {records} = await historyFor(row)
    for (const record of snapshot(records, Date.parse(row.t) + row.ms, row.t)) {
      const item = record.payload
      if (record.type !== 'response_item' || !['custom_tool_call_output','function_call_output'].includes(item.type)) continue
      const text = () => Array.isArray(item.output) ? item.output.map(p => p.text).join('\n') : item.output
      if (!header.test(text())) continue
      hits++
      const context = {agent:'codex', protocol:'responses', provider:{id:row.provider}, session:row.session,
        options:{providers:[row.provider], protectTools:true}}
      // The local rollout precedes Magpie's native masking. Exercise both stages of the same sample.
      const marker = '{{' + 'SAMPLE_abcd2345' + '}}'
      const masked = {type:item.type, output:text().replace(header, match => match + ' ' + marker)}
      onProvider({input:[masked]}, context)
      assert.equal(masked.output.split(marker).length, 2, '原生占位符丢失或重复')
      assert.equal(header.test(masked.output), false, '含占位符的认证头仍出现在工具输出中')
      onProvider({input:[item]}, context)
      assert.equal(/\bauthorization["']?\s*[:=]/i.test(text()), false, '工具输出中仍有认证头定义')
      assert.equal(/\bbearer\b/i.test(text()), false, '工具输出中仍有认证方式或拼接代码')
    }
  }
  assert.ok(hits > 0, '缺少行内认证头的真实工具输出')
})

// 供应商检查的是整个请求。这里还原报错时发出的全部历史，不按记录类型挑样本。
function requestAt(records, ended) {
  let input = []
  for (const record of records) {
    if (Date.parse(record.timestamp) > ended) break
    if (record.type === 'compacted') input = structuredClone(record.payload.replacement_history || [])
    else if (record.type === 'response_item') input.push(structuredClone(record.payload))
  }
  return input
}

// 加密推理字段插件读不到也不改写，不参与检查。
function visibleText(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) if (key !== 'encrypted_content') visibleText(child, out)
  }
  return out
}

function parses(text) {
  try { JSON.parse(text); return true } catch { return false }
}

test('replays the whole request behind each content rejection and leaves no header code', async t => {
  const header = /authorization\\*["'\x60]?\s*\]?\s*[:=]\s*\\*["'\x60]?(?:bearer|basic)\b/i
  const rows = failures.filter(row => /接口认证头代码|敏感违规内容|疑似真实密钥/.test(row.err || ''))
  assert.ok(rows.length, '缺少本机历史里的内容拦截')
  const leaks = []
  const carried = new Set()
  for (const row of rows) {
    const {records} = await historyFor(row)
    const input = requestAt(records, Date.parse(row.t) + Number(row.ms))
    const kind = item => item.type + (item.role ? ':' + item.role : '')
    const dirty = items => items.filter(item => visibleText(item).some(text => header.test(text)))
    for (const item of dirty(input)) carried.add(kind(item))
    const calls = input.filter(item => item.type === 'function_call' && parses(item.arguments))
    onProvider({input}, {agent:'codex', protocol:'responses', provider:{id:row.provider}, session:row.session,
      options:{providers:[row.provider], protectTools:true}})
    for (const item of calls) assert.ok(parses(item.arguments), '调用参数不再是合法 JSON')
    for (const item of dirty(input)) leaks.push(row.session.slice(-8) + ' ' + row.t.slice(5, 16) + ' ' + kind(item))
  }
  t.diagnostic('rejections=' + rows.length + ' header code found in: ' + [...carried].join(', '))
  assert.ok(carried.size, '样本里没有认证头代码，测试没有覆盖到故障')
  assert.deepEqual(leaks, [], '处理后的请求仍带认证头代码')
})

test('the loaded host watches past both recorded 20-minute requests and recovers before onRequest', async t => {
  const slow = usage.filter(r => r.agent === 'codex' && r.ms > 1200000 && r.status === 200 && !r.kind &&
    ['2026-12-25T13:27:27', '2026-12-28T13:02:52'].includes(r.t.slice(0,19)))
  assert.equal(slow.length, 2)
  // Keep the recorded durations. Both real requests succeeded. Only the isolated
  // log changes their outcomes. Timers are intercepted before importing hooks.
  const root = await mkdtemp(path.join(os.tmpdir(), 'pirten-host-replay-'))
  try {
    const folder = path.join(root, '.config', 'magpie')
    await mkdir(folder, {recursive:true})
    await mkdir(path.join(root,'page'))
    const manifest = JSON.parse(await readFile(path.join(import.meta.dirname, '../package.json'), 'utf8'))
    for (const name of manifest.files.filter(name => name.endsWith('.mjs'))) {
      const target = path.join(root, name)
      await mkdir(path.dirname(target), {recursive:true})
      await copyFile(path.join(import.meta.dirname, '..', name), target)
    }
    const options = {enabled:true, providers:slow.map(r => r.provider)}
    await writeFile(path.join(folder,'plugins.json'), JSON.stringify({plugins:[{spec:root, options}]}))
    const rows = slow.map(({session,native_session,req,model,t,ms,agent,provider,ep}) =>
      ({session,native_session,req,model,t,ms,agent,provider,ep,status:400,upstream_status:400}))
    await writeFile(path.join(root,'input.json'), JSON.stringify(rows))
    const script = `
      import assert from 'node:assert/strict'
      import os from 'node:os'
      import cp from 'node:child_process'
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      import { readFileSync, appendFileSync, writeFileSync } from 'node:fs'
      import { setTimeout as wait } from 'node:timers/promises'
      os.homedir = () => process.cwd()
      delete process.env.XDG_CONFIG_HOME
      process.env.CODEX_HOME = process.cwd()
      cp.spawn = cp.execFile = () => assert.fail('unexpected subprocess')
      fs.watch = () => { throw Error('no file events in this replay') }
      syncBuiltinESMExports()
      Object.defineProperty(process.versions, 'bun', {value:'offline'})
      const file = '.config/magpie/usage.jsonl'
      writeFileSync(file, '')
      const cursor = () => JSON.parse(readFileSync('pirten-handoff/usage-cursor.json','utf8'))
      const rows = JSON.parse(readFileSync('input.json','utf8'))
      let now = Date.parse(rows[0].t), scheduled = 0
      Date.now = () => now
      const timers = new Map()
      globalThis.setInterval = (cb, ms) => {
        const timer = {unref() {}}
        if (ms === 1000) timers.set(timer,cb)
        return timer
      }
      globalThis.clearInterval = timer => timers.delete(timer)
      const tick = () => Promise.all([...timers.values()].map(callback=>callback()))
      globalThis.setTimeout = () => { scheduled++ }
      const {onRequest, onResponse} = await import('./pirten.hooks.mjs')
      assert.ok(timers.size)
      for (let i=0; i<200; ++i) {
        try { if (cursor().offset === 0) break } catch {}
        await wait(5)
      }
      assert.equal(cursor().offset, 0)
      for (const [index, row] of rows.entries()) {
        now = Date.parse(row.t) + 1200001
        await tick()
        assert.ok(timers.size)
        now = Date.parse(row.t) + row.ms
        const ctx = {protocol:'responses', agent:'pirten_guard', session:row.session, state:{}, success:false}
        onRequest({},ctx)
        assert.equal(ctx.state.guardSession, row.session)
        appendFileSync(file, JSON.stringify(row) + String.fromCharCode(10))
        // First row: the response hook alone wakes the reader. Second
        // row: a dropped hook is recovered by the ordinary polling tick.
        if (!index) onResponse(null,ctx)
        // A previous poll may still be closing the file after saving the cursor.
        for (let i=0; i<200 && scheduled<=index; ++i) {
          if (index) await tick()
          await wait(5)
        }
        assert.equal(scheduled, index+1)
      }
      assert.deepEqual(cursor().pending.map(r => r.id), rows.map(r => r.session))
      assert.equal(scheduled, 2)
      now += 120000
      scheduled = 0
      await import('./pirten.hooks.mjs?restarted')
      for (let i=0; i<200 && scheduled<2; ++i) await wait(5)
      assert.equal(scheduled, 2)
      await tick()
      assert.equal(scheduled, 2)
    `
    execFileSync(process.execPath, ['--input-type=module','-e',script], {cwd:root, windowsHide:true, timeout:10000})
    t.diagnostic('simulated 400 after durations (ms) ' + rows.map(r => r.ms).join(', '))
  } finally { await rm(root,{recursive:true, force:true}) }
})
