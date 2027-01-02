import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { branchPrompt, candidate, findRollout, isCli, promptFor, readHandoff } from '../handoff.mjs'
import { followUsage, installedOptions } from '../pirten.hooks.mjs'
import { helperResult, launchMacHandoff, recoverWaiting, transfer } from '../launch.mjs'
import { findCodex, findPython, macLaunchArgv, shellQuote } from '../mac-terminal.mjs'

const time = new Date(2026, 0, 1, 12)
const stamp = time.getTime().toString(16).padStart(12, '0')
const id = stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-000000000001'
const row = {
  session: id, native_session: id, t: time.toISOString(), ms: 0, agent: 'codex',
  model: 'gpt-6.3-astra', provider: 'pirten', ep: '/v1/responses',
  status: 400, upstream_status: 400, client_ip: '127.0.0.1'
}

async function tempDir(t) {
  const parent = await realpath(os.tmpdir())
  const dir = await mkdtemp(path.join(parent, 'magpie-pirten-mac-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('followUsage handles a missing usage.jsonl on fresh install and reads once created', async t => {
  const dir = await tempDir(t)
  const file = path.join(dir, 'usage.jsonl')
  const found = []
  const read = followUsage(file, event => found.push(event))
  await read(+time, 'pirten')
  assert.deepEqual(found, [])
  await appendFile(file, JSON.stringify(row) + '\n')
  await read(+time, 'pirten')
  assert.deepEqual(found, [candidate(row, +time, 'pirten')])
})

test('isCli accepts both codex-tui and codex_cli_rs while rejecting non-CLI clients', () => {
  const base = { id, source: 'cli', model_provider: 'magpie', thread_source: 'user' }
  assert.equal(isCli({ ...base, originator: 'codex-tui' }, id), true)
  assert.equal(isCli({ ...base, originator: 'codex_cli_rs' }, id), true)
  assert.equal(isCli({ ...base, originator: 'Codex Desktop' }, id), false)
  assert.equal(isCli({ ...base, source: 'vscode', originator: 'Codex Desktop' }, id), false)
  assert.equal(isCli({ ...base, originator: 'other' }, id), false)
})

test('findRollout returns undefined when session date directory does not exist', async t => {
  const dir = await tempDir(t)
  assert.equal(await findRollout(dir, id), undefined)
})

test('findCodex on darwin locates executables on PATH and falls back cleanly', async t => {
  const dir = await tempDir(t)
  const fakeCodex = path.join(dir, 'codex')
  await writeFile(fakeCodex, '#!/bin/sh\necho ok\n')
  await chmod(fakeCodex, 0o755)
  assert.deepEqual(findCodex(dir), [fakeCodex])
  if (process.platform === 'darwin') {
    const py = findPython()
    assert.ok(py && py.endsWith('python3'))
  }
})

test('macLaunchArgv builds direct, PTY-wrapped, and branch-queued commands without elevating privileges', () => {
  const turn = {
    model: 'pirten/gpt-6.3-astra',
    sandbox_policy: { type: 'workspace-write' },
    approval_policy: 'on-request',
    effort: 'high'
  }
  const brief = { source: id, cwd: '/Users/example/work dir;safe' }
  const file = '/Users/example/.codex/pirten-handoff/' + id + '/brief.json'
  const codex = ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex']

  const direct = macLaunchArgv(turn, brief, file, codex, { askBranch: false, wrapPty: false, python: '/usr/bin/python3' })
  assert.equal(direct[0], codex[0])
  assert.equal(direct[direct.indexOf('-C') + 1], brief.cwd)
  assert.equal(direct[direct.indexOf('-s') + 1], 'workspace-write')
  assert.equal(direct[direct.indexOf('-a') + 1], 'on-request')
  assert.ok(direct.includes('model_reasoning_effort=high'))
  assert.equal(direct.at(-1), promptFor(id, file))

  const wrapped = macLaunchArgv(turn, brief, file, codex, { askBranch: false, wrapPty: true, python: '/usr/bin/python3' })
  assert.equal(wrapped[0], '/usr/bin/python3')
  assert.ok(wrapped.includes('--wrap'))
  assert.ok(wrapped.some(v => v.endsWith('same_tab_macos.py')))
  assert.equal(wrapped.at(-1), promptFor(id, file))

  const queued = macLaunchArgv(turn, brief, file, codex, { askBranch: true, wrapPty: true, python: '/usr/bin/python3' })
  assert.equal(queued[0], '/usr/bin/python3')
  assert.ok(queued.includes(branchPrompt))
  assert.equal(queued.filter(v => v === promptFor(id, file)).length, 1)
  assert.notEqual(queued.at(-1), promptFor(id, file))

  assert.throws(() => macLaunchArgv(turn, { ...brief, cwd: '/tmp/bad\npath' }, file, codex, { python: '/usr/bin/python3' }))
})

test('shellQuote safely escapes single quotes, spaces, semicolons and Unicode', () => {
  assert.equal(shellQuote("it's a; 目录"), "'it'\\''s a; 目录'")
})

test('helperResult parses both pirten-errno and pirten-win32 diagnostics', () => {
  assert.equal(helperResult(43, 'pirten-term=terminal\npirten-errno=1743\n'), 'terminal-io-before-read-1743')
  assert.equal(helperResult(35, 'pirten-errno=32\n'), 'terminal-io-write-32')
  assert.equal(helperResult(33, 'pirten-win32=6\r\n'), 'terminal-io-read-6')
})

test('launchMacHandoff forwards terminalHint from helper to separate tab launcher', async () => {
  const turn = { model: 'pirten/gpt-6.3-astra', sandbox_policy: { type: 'workspace-write' }, approval_policy: 'never' }
  const brief = { source: id, cwd: '/tmp' }
  let seenHint = ''
  const result = await launchMacHandoff(
    turn, brief, '/tmp/brief.json',
    { askBranch: false, backgroundCurrent: async () => true, claimTab: () => true },
    async () => ({ code: 28, terminalHint: 'tmux' }),
    async (_t, _b, _f, _ask, opts) => { seenHint = opts.terminalHint }
  )
  assert.equal(result, 'background-tab')
  assert.equal(seenHint, 'tmux')
})

test('Mac CLI goes through the Mac guard without opening a desktop or CodexHost thread', async t => {
  const home = await tempDir(t)
  const folder = path.join(home, 'sessions', '2026', '01', '01')
  await mkdir(folder, {recursive: true})
  const file = path.join(folder, 'rollout-cli-' + id + '.jsonl')
  const request = {...candidate(row, +time, row.provider, 'codexhost', false, {extended: true}), cli: true}
  const event = (type, payload) => JSON.stringify({timestamp: time, type, payload}) + '\n'
  const meta = {id, cwd: home, source: 'cli', originator: 'codex_cli_rs', model_provider: 'magpie'}
  const turn = {turn_id: 'end', cwd: home, model: request.model, approval_policy: 'on-request', sandbox_policy: {type: 'read-only'}}
  async function record({source, settings, start, extra = '', message = 'HTTP 400'} = {}) {
    await writeFile(file, event('session_meta', {...meta, ...source}) +
      event('event_msg', {type: 'task_started', turn_id: 'end', ...start}) + event('turn_context', {...turn, ...settings}) +
      event('response_item', {type: 'message', role: 'user', content: [{type: 'input_text', text: '核对进度'}]}) + extra +
      event('event_msg', {type: 'task_complete', turn_id: 'end', error: {message}}))
  }
  const question = event('response_item', {type: 'function_call', name: 'request_user_input_async', call_id: 'pending'})
  for (const testCase of [{source: {model_provider: 'openai'}}, {source: {thread_source: 'subagent'}},
    {settings: {approval_policy: 'untrusted'}}, {settings: {model: 'other/example'}}, {extra: question}]) {
    await record(testCase)
    assert.equal(await readHandoff(home, file, request), undefined)
  }
  const start = {turn_attribution: {turn_trigger: 'goal'}}
  await record({start})
  assert.equal(await transfer(home, request, () => assert.fail('不应发送目标')), 'skipped')
  const limit = '当前会话已达 80 轮上限，请新开会话继续'
  await record({start, message: limit})
  const limited = candidate({...row, err: limit}, +time, row.provider, 'codexhost', true, {extended: true})
  assert.equal(await transfer(home, {...limited, cli: true}, () => assert.fail('不应发送目标')), 'cli-goal-stopped')
  await record()
  assert.equal((await readHandoff(home, file, request)).surface, 'cli')
  assert.equal(await readHandoff(home, file, {...request, cli: false, desktop: true}), undefined)
  const deliver = async (actual, brief, saved, options) => {
    assert.equal(actual.sandbox_policy.type, 'read-only')
    assert.equal(brief.user[0].text, '核对进度')
    assert.equal(options.claimTab(), true)
    return 'same-tab'
  }
  assert.equal(await transfer(home, request, deliver), 'same-tab')
  assert.equal(await transfer(home, request, deliver), 'duplicate')

  // 重载只能继续已打开的 CLI 标签页。即使记录大小相同，也不能交给其他客户端。
  const marker = path.join(home, 'pirten-handoff', id + '.waiting.json')
  const pending = {provider: row.provider, owner: String(process.pid), pid: process.pid, model: request.model,
    target: id.slice(0, -1) + '2', created: +time}
  await writeFile(marker, JSON.stringify(pending))
  let resumes = 0
  const resume = () => recoverWaiting(home, new Set([row.provider]), async () => { resumes++; return 0 }, +time, true)
  assert.deepEqual(await resume(), [[id.slice(0, 8), 'same-tab-recovered']])
  await record({source: {source: 'vscode', originator: 'codex-tui'}})
  assert.deepEqual(await resume(), [])
  assert.equal(resumes, 1)
})

test('本地插件与 GitHub 版并存时，守护只服从当前安装目录的开关', async t => {
  const folder = await tempDir(t)
  const github = {spec: 'github:jliushi/magpie-pirten-turn-guard', options: {enabled: true}}
  const local = {spec: folder, options: {desktop: true, archiveOriginal: true}}
  assert.equal(installedOptions([{...github, off: true}, local], folder + path.sep), local.options)
  assert.equal(installedOptions([github, {...local, off: true}], folder), undefined)
  assert.equal(installedOptions([github], folder), github.options)
})

test('终端遇到草稿、原会话新活动或首个按键已被认领时不能另开窗口', async () => {
  const attempt = (code, current, claim) => launchMacHandoff({}, {}, '', {
    backgroundCurrent: async () => current, claimTab: () => claim
  }, async () => ({code}), () => assert.fail('意外打开了其他窗口'))
  assert.equal(await attempt(22, true, true), 'composer-not-empty')
  assert.equal(await attempt(28, false, true), 'session-changed')
  assert.equal(await attempt(28, true, false), 'duplicate')
})

test('Mac terminal without Python can still open a checked new tab, except for opt-in branch questions', async () => {
  const opened = []
  const run = askBranch => launchMacHandoff({}, {}, 'brief.json',
    {askBranch, backgroundCurrent:async () => true, claimTab:() => true},
    async () => ({code:26}), async () => opened.push('open'))
  assert.equal(await run(false), 'background-tab')
  assert.equal(await run(true), 'python-missing')
  assert.deepEqual(opened, ['open'])
})
