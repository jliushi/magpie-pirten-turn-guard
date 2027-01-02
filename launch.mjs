import { createReadStream, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile, unlink } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual, promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { imageText } from './images.mjs'
import { isStopped } from './stop.mjs'
import { defaultPrompt, inScope } from './config.mjs'
import { createOrca } from './orca.mjs'
import { rememberGroup } from './group.mjs'
import { archiveChannel, launchCodexHost, sourceGoal, stoppedHostBranch } from './codexhost.mjs'
import { launchBelay } from './belay.mjs'
import { findCodex as findMacCli, openMacResume, openMacTerminal, switchMacTab } from './mac-terminal.mjs'
import { createMacDesktop, macCodex, openMacThread } from './desktop.mjs'
import { queueDesktopArchive } from './windows-archive.mjs'

import { branchPrompt, briefPrompt, digest, childNotice, findRollout, handoffFolder, handoffTag, isModelRoute, readHandoff, removeBrief,
  surfaceFile, turnKey, userText, isLimitError } from './handoff.mjs'
import { findDesktopCodex, handoffStarted, openDesktopThread, queueMessage, resumeThread, successorFor, threadId,
  withdrawHandoff, writerHeld } from './successor.mjs'
import { clearNotice, notify, readNotices } from './runtime.mjs'
import { xingchiRoute } from './xingchi.mjs'
import { readTail, terminalEvent } from './native-failures.mjs'

const helper = fileURLToPath(new URL('./same_tab.py', import.meta.url))
const python = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

const run = promisify(execFile)
// Pending handoffs are kept as long as the usage cursor keeps their requests.
const pendingAge = 7 * 24 * 60 * 60_000
const carryOn = '【Pirten 接续恢复】上一轮接续在插件重启时中断了。请先用工作区文件和 Git 状态核对已完成的部分，' +
  '再继续完成剩下的工作，避免重复提交、发送或部署。'
// Messages this plugin sends. None of them is the user taking over.
const ownMessage = text => handoffTag.test(text) || /^【Pirten |^review [0-9a-f]{40}(?:[0-9a-f]{24})?，仓库「/.test(text) || text === branchPrompt

function applyTemplate(request, brief, turn) {
  const prompt = request.preferences?.prompt
  if (!prompt || prompt === defaultPrompt || brief.goalHandoff || brief.pendingQuestions?.length) return
  brief.customPrompt = prompt
  brief.variables = {turn: turn.turn_id, provider: request.provider, model: turn.model, time: brief.stoppedAt}
}

async function currentBranch(cwd) {
  try {
    const { stdout } = await run('git', ['--no-optional-locks', '-C', cwd, 'branch', '--show-current'],
      { windowsHide: true, timeout: 2000, maxBuffer: 4096, encoding: 'utf8' })
    return stdout.trim() || undefined
  } catch {
    // Git may be unavailable, or the original working directory may not be a repository.
    return undefined
  }
}

// Exists from the lock's creation until the first key or the desktop link.
// Whoever sends must remove it first.
const unsentMarker = saved => path.join(path.dirname(saved), 'launch.unsent')

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return }
}

let writes = 0
const temporary = file => file + '.' + process.pid + '.' + ++writes + '.tmp'

async function writeAtomic(file, text) {
  const tmp = temporary(file)
  await writeFile(tmp, text, {mode: 0o600})
  await rename(tmp, file)
}

// Exclusive creation with the content, so a crash never leaves an empty lock.
export async function createExclusive(file, text) {
  const tmp = temporary(file)
  await writeFile(tmp, text, {mode: 0o600})
  try {
    await link(tmp, file)
  } catch (error) {
    if (error.code === 'EEXIST') throw error
    // A volume without hard links.
    await writeFile(file, text, {flag: 'wx', mode: 0o600})
  } finally {
    await rm(tmp, {force: true})
  }
}

// The PID in a launch lock, or 0 when unreadable. A finished handoff replaces
// it with a receipt, which holds none.
async function lockHolder(file) {
  const text = (await readFile(file, 'utf8')).trim()
  if (text.startsWith('{')) return
  const pid = Number(text)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : 0
}

async function processStart(pid) {
  try {
    if (process.platform === 'darwin') {
      const {stdout} = await run('/bin/ps', ['-p', String(pid), '-o', 'lstart='],
        {timeout: 5000, env: {LC_ALL: 'C'}})
      return Date.parse(stdout.trim())
    }
    const {stdout} = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-Process -Id ' + Number(pid) + ").StartTime.ToUniversalTime().ToString('o')"],
    {windowsHide: true, timeout: 15_000, encoding: 'utf8'})
    return Date.parse(stdout.trim())
  } catch {
    return NaN
  }
}

// A PID can be reused, after a reboot or later: the new process then started
// after the lock was written.
export async function ownerAlive(pid, file, startTime = processStart) {
  if (!pid) return false
  let written = Infinity
  try { written = (await stat(file)).mtimeMs } catch { /* Gone meanwhile. */ }
  if (pid === process.pid) return !(written < Date.now() - process.uptime() * 1000 - 2000)
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return false
  }
  const started = await startTime(pid)
  if (Number.isFinite(started)) return !(started > written + 2000)
  // Unreadable, so not our host: a lock written before this boot is stale.
  return !(written < Date.now() - os.uptime() * 1000 - 60_000)
}

// A restarted host leaves its lock behind. It may be taken over only while the
// marker proves nothing was sent and the owning process is gone.
async function abandoned(lock, unsent) {
  if (!existsSync(unsent)) return false
  const owner = await lockHolder(lock)
  return Boolean(owner) && !await ownerAlive(owner, lock)
}

function helperArgs(turn, brief, file, askBranch) {
  const args = ['-3', '-I', '-B', helper, file, turn.model, briefPrompt(brief, file).replace(/[\r\n]+/g, ' ')]
  if (askBranch === true) args.push(branchPrompt)
  return args
}

export function findCodex(search = process.env.PATH || '') {
  const dirs = search.split(path.delimiter).map(dir => dir.replaceAll('"', '')).filter(dir => path.isAbsolute(dir))
  const native = dirs.map(dir => path.join(dir, 'codex.exe')).find(existsSync)
  if (native) return [native]
  // A desktop app often has the npm directory on PATH, without the CLI's private bin.
  const node = dirs.map(dir => path.join(dir, 'node.exe')).find(existsSync)
  const script = dirs.map(dir => path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')).find(existsSync)
  if (node && script) return [node, script]
  // pnpm and others put only a .cmd shim on PATH. Run its target, never cmd.exe.
  for (const dir of dirs) {
    const command = shimTarget(path.join(dir, 'codex.cmd'), dirs)
    if (command) return command
  }
}

function shimTarget(shim, dirs) {
  let text
  try { text = readFileSync(shim, 'utf8') } catch { return }
  const dir = path.dirname(shim)
  // Quoted targets: "%~dp0\..\codex.js", "%dp0%\node_modules\...\codex.js" or absolute.
  for (const [, relative, target] of text.matchAll(/"(%~dp0\\?|%dp0%\\?)?([^"%\r\n]*codex(?:\.js|\.exe))"/gi)) {
    if (!relative && !path.isAbsolute(target)) continue
    const file = path.resolve(relative ? path.join(dir, target) : target)
    if (!existsSync(file)) continue
    if (/\.exe$/i.test(file)) return [file]
    const node = [dir, ...dirs].map(folder => path.join(folder, 'node.exe')).find(existsSync)
    if (node) return [node, file]
  }
}

// Desktop sources use the app's own Codex first, terminal sources the CLI on
// PATH. The other one is the fallback.
export async function* codexBinaries(surface, cli = findCodex, desktop = findDesktopCodex) {
  let first
  for (const find of surface === 'desktop' ? [desktop, cli] : [cli, desktop]) {
    const codex = await find()
    if (!codex || String(codex) === first) continue
    first = String(codex)
    yield codex
  }
}

export const macBinaries = surface => codexBinaries(surface, findMacCli, macCodex)

async function* reversed(binaries) {
  const list = []
  for await (const codex of binaries) list.push(codex)
  yield* list.reverse()
}

// Run `work` with the preferred Codex, or with the other one when the first
// cannot do it at all.
async function usingCodex(binaries, work) {
  let failure, tried = false
  for await (const codex of binaries) {
    tried = true
    try {
      return {value: await work(codex), codex}
    } catch (error) {
      if (!(error.startup || ['app-server-missing', 'app-server-refused', 'app-server-profile'].includes(error.message))) throw error
      failure ??= error
    }
  }
  if (!tried) return {value: await work(undefined)}
  throw failure
}

function switchTab(turn, brief, saved, askBranch, provider, resume = '', focusPid, successor, control = {}) {
  if (!existsSync(python)) return Promise.resolve(26)
  const args = helperArgs(turn, brief, saved, askBranch)
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, shell: false,
      env: { ...process.env, PIRTEN_GUARD_PROVIDER: provider || '', PIRTEN_GUARD_RESUME: resume,
        PIRTEN_GUARD_SHARED: control.surface === 'shared' ? '1' : '',
        PIRTEN_GUARD_PID: String(focusPid || ''), PIRTEN_GUARD_UNSENT: unsentMarker(saved),
        PIRTEN_GUARD_STOP: control.stopFile || '', PIRTEN_GUARD_RESUMED: String(control.resumeAfterStop || 0),
        PIRTEN_GUARD_CANCEL: control.cancelFile || '', PIRTEN_GUARD_SUCCESSOR: successor || '' } })
    let diagnostic = ''
    child.stderr.on('data', chunk => {
      if (diagnostic.length < 64) diagnostic += chunk.subarray(0, 64).toString('ascii')
    })
    child.once('error', reject)
    child.once('close', code => {
      // Cursor column, rows above and below. Explains a rejected screen.
      const shape = /^pirten-frame=-?\d+,\d+,\d+(?: (?:footer|history|hidden|caret)\b)?/.exec(diagnostic)
      if (shape) console.warn('[pirten-handoff]', brief.source.slice(0, 8), shape[0])
      const check = /^pirten-check=(?:paste|echo|enter|draft)-\d{2}(?=\r?\n|$)/.exec(diagnostic)
      if (check) console.warn('[pirten-handoff]', brief.source.slice(0, 8), check[0].trim())
      resolve(helperResult(code, diagnostic))
    })
  })
}

// Only the low byte of the process exit status reaches us on Bun for
// Windows. Parse only the fixed diagnostic fields, never print raw stderr.
const ioStages = ['open-output', 'geometry', 'read', 'open-input', 'write', 'file', 'cursor']
export function helperResult(code, diagnostic) {
  // Only an idle source frame can start a pre-key focus wait. Older helpers
  // also emitted a PID after /new, when launch.unsent was already consumed.
  if (code === 25 || code === 28) {
    const focus = /^pirten-frame=-?\d+,\d+,\d+ (?:footer|history|hidden|caret) ([1-9]\d{0,9})$/.exec(diagnostic.trim())
    if (focus && Number(focus[1]) <= 0xffffffff) return {code, pid: Number(focus[1])}
  }
  const preflight = code >= 41 && code <= 47
  const stage = ioStages[code - (preflight ? 41 : 31)]
  if (!stage) return code
  const number = /^pirten-win32=(\d{1,10})$/.exec(diagnostic.trim()) ||
    /^pirten-errno=(\d{1,10})$/m.exec(diagnostic)
  return (preflight ? 'terminal-io-before-' : 'terminal-io-') + stage + (number ? '-' + number[1] : '')
}

// Only fixed labels leave the helper. Never log terminal rows or drafts.
const switchFailures = new Map([
  [9, 'resume-unconfirmed'],
  [10, 'terminal-unavailable'],
  [13, 'new-command-not-recognized'],
  [14, 'new-command-changed'],
  [15, 'new-thread-not-found'],
  [16, 'new-composer-not-ready'],
  [17, 'handoff-text-unconfirmed'],
  [18, 'new-thread-active-or-closed'],
  [19, 'new-writer-not-exclusive'],
  [20, 'layout-unrecognized'],
  [21, 'model-mismatch'],
  [22, 'composer-not-empty'],
  [23, 'limit-not-visible'],
  [24, 'session-changed'],
  [25, 'composer-not-focused'],
  [26, 'python-missing'],
  [27, 'terminal-io-error'],
  [28, 'same-tab-not-ready'],
  [29, 'terminal-attach-retry']
])

export async function launchHandoff(turn, brief, file, options = {}, same = switchTab) {
  const askBranch = options.askBranch === true
  const result = await same(turn, brief, file, askBranch, options.provider, '', options.focusPid, options.successor, options)
  const code = result?.code ?? result
  if ((code === 25 || code === 28) && result?.pid) {
    if (options.focusPid && options.focusPid !== result.pid) return 'session-changed'
    options.focusPid = result.pid
    return 'waiting-for-focus'
  }
  // A successful /resume here is provisional until the queued input appears.
  if (code === 0) return options.successor ? 'resumed' : 'same-tab'
  if (code === 11) return 'busy'
  if (switchFailures.has(code)) return switchFailures.get(code)
  if (typeof code === 'string' && code.startsWith('terminal-io-')) return code
  if (code === 12) throw new Error('same-tab-incomplete')
  return Number.isInteger(code) ? 'helper-exit-' + code : 'helper-stopped'
}

// Retry only failures that occurred BEFORE the first key. Keep the same
// exclusive launch.lock across retries. No second attempt after a key.
const retryable = new Set(['layout-unrecognized', 'composer-not-empty',
  'composer-not-focused', 'limit-not-visible', 'model-mismatch', 'terminal-attach-retry',
  'same-tab-not-ready', 'waiting-for-focus'])
const transientView = new Set(['layout-unrecognized', 'composer-not-focused', 'terminal-attach-retry'])

export async function launchPending(turn, brief, saved, options, launch = launchHandoff,
    pause = sleep, now = Date.now) {
  // Keep the same launch lock while the original composer recovers.
  const pendingUntil = now() + 5 * 60_000
  let deadline = pendingUntil
  let delay = 150
  let sawDraft = false, retriedAttach = false
  let watching = Boolean(options.focusPid)
  let status
  for (;;) {
    if (options.claimed?.()) return 'duplicate'
    if (!await options.current()) return 'session-changed'
    status = await launch(turn, brief, saved, options)
    // The queue has an independent delivery path. Never wait for the user's
    // cursor when another client can open the exact same thread.
    if (options.singleAttempt) {
      // A transient lock or AttachConsole failure can clear on the next
      // read. Once a key has been claimed, only follow the queued thread.
      const unavailable = status === 'terminal-unavailable' || status === 'terminal-attach-retry' ||
        /^terminal-io-before-/.test(status)
      if (!unavailable || retriedAttach || options.claimed?.()) return status
      retriedAttach = true
      await pause(300)
      continue
    }
    // The helper reports session-changed only before sending any keys.
    // A late command exit can change the file during its console wait.
    if (status === 'session-changed' && (watching || now() < pendingUntil) && await options.refresh?.()) continue
    if (!retryable.has(status) && !/^terminal-io-before-/.test(status)) return status
    if (status === 'composer-not-empty' && !sawDraft) {
      // A later unreadable frame does not prove the user cleared the draft.
      sawDraft = true
      deadline = pendingUntil
      delay = 2000
    }
    // A confirmed empty composer at the limit is a live wait, not a
    // generic failure. Keep checking only this writer, even after five
    // minutes. A draft permanently removes this exception for this turn.
    const waiting = status === 'waiting-for-focus' && options.focusPid && !sawDraft
    if (waiting) {
      if (!watching) await options.saveFocus?.(options.focusPid)
      watching = true
      // One redraw or attach hiccup after a long wait must not terminate it.
      deadline = Math.max(pendingUntil, now() + 60000)
    } else if (watching && !transientView.has(status) && !/^terminal-io-before-/.test(status)) {
      deadline = pendingUntil
      await options.clearFocus?.()
      watching = false
    }
    if (waiting && now() + delay + 1200 > pendingUntil) {
      await pause(30000)
      continue
    }
    // Reserve a full helper poll before sleeping, then recheck for timer
    // drift. A late retry would otherwise add another 1.2s to the wait.
    const latestStart = deadline - 1200
    if (now() + delay > latestStart) break
    await pause(delay)
    if (!waiting && now() > latestStart) break
    delay = Math.min(delay * 2, 15000)
  }
  return status
}

// A writer lock proves only that the window loaded the thread. Wait for
// its own user message without retyping the command or resending the prompt.
export async function confirmHandoff(home, thread, source, pause = sleep, current) {
  return confirmed(() => handoffStarted(home, thread, source), pause, current)
}

async function confirmed(started, pause, current) {
  for (let poll = 0; poll < 20; poll++) {
    if (await started()) return true
    if (current && !await current()) return false
    await pause(1000)
  }
  return started()
}

// The desktop app has no console. Opening the prepared thread makes it run the
// queued handoff there, so nothing runs before the user's window shows it.
export async function launchDesktop(home, brief, thread, options, open = openDesktopThread, pause = sleep) {
  if (!await options.current()) return 'session-changed'
  if (!options.claim()) return 'duplicate'
  if (options.backgroundOnly) return 'desktop-not-opened'
  const started = options.started || (() => handoffStarted(home, thread, brief.source))
  for (let attempt = 0; attempt < (options.attempts || 3); attempt++) {
    if (!await options.current()) return 'session-changed'
    if (!attempt || !options.opened?.()) await open(thread)
    if (await confirmed(started, pause, options.current)) return 'desktop'
    if (!await options.current()) return 'session-changed'
  }
  return 'desktop-not-opened'
}

// The interactive client gets only the checked thread id. No prompt text,
// command interpolation or simulated keys. The classic console is available
// even on Windows installations without the Windows Terminal alias.
export async function openTerminalThread(command, cwd, thread, start = spawn) {
  const local = process.env.LOCALAPPDATA
  if (!threadId.test(thread) || !command?.length || command.length > 2 ||
      [cwd, ...command].some(value => !path.isAbsolute(value) || /[;"\r\n]/.test(value))) return false
  const options = {cwd, shell: false, windowsHide: true, stdio: 'ignore'}
  function launch(executable, args, env) {
    return new Promise(resolve => {
      const child = start(executable, args, {...options, env})
      child.once('error', () => resolve(false))
      child.once('spawn', () => { child.unref(); resolve(true) })
    })
  }
  const wt = local && path.join(local, 'Microsoft', 'WindowsApps', 'wt.exe')
  if (wt && await launch(wt, ['-w', '0', 'new-tab', '-d', cwd, ...command, 'resume', thread], process.env)
    .catch(() => false)) return true
  const script = [
    "$cliArgs = 'resume ' + $env:PIRTEN_THREAD",
    "if ($env:PIRTEN_SCRIPT) { $cliArgs = '\"' + $env:PIRTEN_SCRIPT + '\" ' + $cliArgs }",
    'Start-Process -FilePath $env:PIRTEN_EXE -ArgumentList $cliArgs -WorkingDirectory $env:PIRTEN_DIRECTORY'
  ].join('\n')
  return launch(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    {...process.env, PIRTEN_EXE: command[0], PIRTEN_SCRIPT: command[1] || '', PIRTEN_DIRECTORY: cwd, PIRTEN_THREAD: thread})
}

// Keep the original target and queue throughout a wait. A stop can withdraw
// the handoff while sleeping, even between two attempts to reach the daemon.
async function resumeElsewhere(home, brief, successor, allowed, pause, request, options = {}) {
  const started = options.started || (() => handoffStarted(home, successor.thread, brief.source))
  const record = options.record || (async () => {})
  // Nobody can approve a command in a background server. Those threads stay
  // queued, unless the shared daemon can keep them for a window on it.
  const gated = options.approvalPolicy !== undefined && options.approvalPolicy !== 'never'
  // About ten minutes of attempts. The pending record stays for a later host.
  // A handoff that started before any server was involved arrived in the tab.
  let activated = false, rebound = false
  for (let round = 0; round < 15; round++) {
    // A message possibly lost with a dead host is sent again only once it is
    // clearly lost. Then show the thread that holds it, never an empty one.
    if (successor.confirming) {
      if (await successor.requeue?.()) {
        successor.confirming = false
        if (options.link && await options.link() === 'desktop') return 'desktop'
      } else if (gated || options.link) {
        if (await started()) return 'resumed'
        if (!await allowed()) return 'session-changed'
        await pause(20_000)
        continue
      }
    }
    if (gated) {
      if (await started()) return activated ? 'needs-open' : 'resumed'
      if (!await allowed()) return 'session-changed'
      if (!options.daemon || activated) return 'needs-open'
      try {
        await record(true)
        await successor.activate(true)
        activated = true
      } catch {
        return 'needs-open' // No shared daemon: a window has to run it.
      }
      await confirmed(started, pause, allowed)
      continue
    }
    // An unavailable daemon or an unconfirmed resume can both fall back to
    // a standalone server. Each attempt rechecks the original queued item.
    for (const shared of [true, false]) {
      if (await started()) return activated ? 'resumed-background' : 'resumed'
      if (!await allowed()) return 'session-changed'
      try {
        await record(shared)
        await successor.activate(shared, {onTurn: options.onTurn})
        activated = true
      } catch (error) {
        if (shared) continue
        // This Codex cannot serve at all: try the other installed one.
        if (!rebound && (error.startup || error.message === 'app-server-missing') && options.rebind) {
          rebound = true
          successor = await options.rebind().catch(() => undefined) || successor
        }
      }
      if (await confirmed(started, pause, allowed)) return 'resumed-background'
      if (!await allowed()) return 'session-changed'
    }
    if (round === 0 && options.show && await allowed() && await options.show()) return 'resumed'
    if (!request.active?.()) break
  }
  return gated ? 'needs-open' : 'resume-unconfirmed'
}

// The programs that hold a file, as the Windows Restart Manager sees them.
const lockOwners = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class PirtenLocks {
  [StructLayout(LayoutKind.Sequential)] public struct Unique { public int pid; public System.Runtime.InteropServices.ComTypes.FILETIME created; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct Info { public Unique process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string app; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string service;
    public int kind; public uint status; public uint session; [MarshalAs(UnmanagedType.Bool)] public bool restart; }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint handle, int flags, System.Text.StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint handle, uint files, string[] names, uint apps, IntPtr a, uint services, string[] s);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] Info[] info, ref uint reasons);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint handle);
  public static int[] Owners(string file) {
    uint handle;
    if (RmStartSession(out handle, 0, new System.Text.StringBuilder(64)) != 0) return new int[0];
    try {
      if (RmRegisterResources(handle, 1, new[] { file }, 0, IntPtr.Zero, 0, null) != 0) return new int[0];
      uint needed, count = 16, reasons = 0;
      var info = new Info[count];
      if (RmGetList(handle, out needed, ref count, info, ref reasons) != 0) return new int[0];
      var pids = new int[count];
      for (int i = 0; i < count; i++) pids[i] = info[i].process.pid;
      return pids;
    } finally { RmEndSession(handle); }
  }
}
"@
foreach ($id in [PirtenLocks]::Owners($env:PIRTEN_LOCK)) { (Get-Process -Id $id -ErrorAction SilentlyContinue).Path }
`

// The desktop app keeps a thread it has open locked with its own bundled Codex.
export async function heldByDesktop(home, thread, query = run) {
  if (!await writerHeld(home, thread)) return false
  try {
    const {stdout} = await query(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(lockOwners, 'utf16le').toString('base64')],
    {env: {...process.env, PIRTEN_LOCK: path.join(home, 'thread-writer-locks', thread + '.lock')},
      windowsHide: true, timeout: 15_000, encoding: 'utf8'})
    return /\\WindowsApps\\OpenAI\.Codex_[^\\\r\n]*\\app\\resources\\codex\.exe/i.test(stdout)
  } catch {
    return false
  }
}

async function rolloutRecords(file, visit) {
  const stream = createReadStream(file)
  try {
    for await (const line of createInterface({input: stream, crlfDelay: Infinity})) {
      let record
      try { record = JSON.parse(line) } catch { continue }
      if (record?.payload && visit(record) === false) break
    }
  } finally {
    // Leaving early must not keep the file open.
    stream.destroy()
  }
}

const messageText = item => (item.content || []).map(part => part.text || '').join('\n')
const images = item => (item.content || []).filter(part => part.type === 'input_image' && typeof part.image_url === 'string')
  .map(part => part.image_url)

// Watched threads are looked at every few seconds. Read one again only after it
// has changed.
const readings = new Map()
async function unchanged(file, key, read) {
  const {size, mtimeMs} = await stat(file)
  const version = size + ':' + mtimeMs, known = readings.get(file + '\n' + key)
  if (known?.version === version) return known.value
  const value = await read()
  if (readings.size >= 256) readings.clear()
  readings.set(file + '\n' + key, {version, value})
  return value
}

// A thread's latest turn, and whether it received the handoff (or `expected`).
export async function threadProgress(home, thread, source, expected) {
  const file = await findRollout(home, thread).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!file) return {gone: true}
  return unchanged(file, source + '\n' + expected, () => readProgress(file, source, expected))
}

async function readProgress(file, source, expected) {
  const progress = {delivered: false, open: false}
  let turn
  await rolloutRecords(file, ({type, timestamp, payload: p}) => {
    if (type === 'event_msg' && p.type === 'task_started') {
      turn = p.turn_id
      Object.assign(progress, {open: true, aborted: false, turn})
    } else if (type === 'event_msg' && (p.type === 'task_complete' || p.type === 'turn_aborted') &&
        (!p.turn_id || p.turn_id === turn)) {
      Object.assign(progress, {open: false, aborted: p.type === 'turn_aborted', failed: Boolean(p.error),
        limited: Boolean(p.error) && isLimitError(p.error.message), endedAt: Date.parse(timestamp)})
    } else if (type === 'response_item' && p.type === 'message' && p.role === 'user') {
      const text = userText(p)
      if (expected ? messageText(p).includes(expected) : text.match(handoffTag)?.[1] === source) progress.delivered = true
      else if (progress.delivered && (text || images(p).length) && !ownMessage(text)) progress.takenOver = true
    }
  })
  return progress
}

// Other handoff folders of one source, newest failure first.
async function relatedHandoffs(home, source, except) {
  const root = path.join(home, 'pirten-handoff')
  let names
  try { names = await readdir(root) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const found = []
  for (const name of names) {
    if (name !== source && !(name.startsWith(source + '.') && /^[a-f0-9]{24}$/.test(name.slice(source.length + 1)))) continue
    const folder = path.join(root, name)
    if (folder === except) continue
    const successor = await readJson(path.join(folder, 'successor.json'))
    const meta = await readJson(path.join(folder, 'handoff.json'))
    const pending = await readJson(path.join(folder, 'pending.json'))
    const brief = !meta && !pending && await readJson(path.join(folder, 'brief.json'))
    found.push({folder, turn: successor?.turn || meta?.turn || pending?.turn,
      ended: meta?.ended || pending?.ended || Date.parse(brief?.stoppedAt) || successor?.at || 0,
      thread: threadId.test(successor?.thread) ? successor.thread : undefined,
      acked: successor?.acked, cancelled: successor?.cancelled === true,
      background: Boolean(pending?.run), shared: pending?.run?.shared, turns: pending?.run?.turns})
  }
  return found.sort((a, b) => b.ended - a.ended)
}

// Stop an older handoff that has not started and take back its queued message.
async function supersede(home, other, source, withdraw) {
  // The marker stops a job still preparing or delivering it, here or elsewhere.
  await writeFile(path.join(other.folder, 'superseded'), '', {mode: 0o600})
  const holder = await lockHolder(path.join(other.folder, 'launch.lock')).catch(() => undefined)
  if (holder) await writeFile(path.join(other.folder, 'cancel-' + holder + '.flag'), '', {mode: 0o600})
  // Read after the marker: a job still preparing may have just moved on.
  const saved = path.join(other.folder, 'successor.json')
  const record = await readJson(saved)
  if (threadId.test(record?.thread)) other.thread = record.thread
  if (other.thread && record?.submitted !== false) {
    let removed
    try { removed = await withdraw(other.thread) } catch (error) {
      if (await findRollout(home, other.thread)) throw error
    }
    if (await handoffStarted(home, other.thread, source)) return true
    // Stored once, yet gone from the queue of a thread a window holds: it is on
    // its way into the history, so that successor has started.
    if (removed === 0 && record?.acked && await writerHeld(home, other.thread)) return true
  }
  if (record) await writeAtomic(saved, JSON.stringify({...record, cancelled: true}))
  await rm(path.join(other.folder, 'pending.json'), {force: true})
}

// Keep one live continuation per source. A newer limit replaces handoffs that
// have not started (`stale`); one that has started (`live`) takes the new
// message instead.
async function running(home, thread, source) {
  return (await threadProgress(home, thread, source)).open && await writerHeld(home, thread)
}

async function earlierHandoffs(home, source, folder, turn, {ended, limit}) {
  const others = await relatedHandoffs(home, source, folder)
  if (others.some(other => other.ended > ended && other.thread && !other.cancelled)) return {superseded: true}
  let live
  const stale = []
  for (const other of others) {
    if (other.cancelled || other.ended > ended || other.turn === turn) continue
    if (other.thread && await handoffStarted(home, other.thread, source)) {
      // A source that answered again since is not stuck, so a finished successor
      // does not take over its later failures.
      if (await sourceMovedOn(home, source, other.turn) &&
          !await running(home, other.thread, source)) continue
      live ??= other
      continue
    }
    // Archived or deleted after delivery: nothing is left to take the message.
    if (other.thread && other.acked && !await findRollout(home, other.thread)) continue
    stale.push(other)
  }
  return {live, stale}
}

// Returns a replaced handoff that had started after all.
async function supersedeAll(home, stale, source, withdraw) {
  let started
  for (const other of stale) {
    if (await supersede(home, other, source, withdraw)) started ??= other
  }
  return started
}

// A successor that hit its own limit handed the work on: follow it.
async function latestSuccessor(home, thread) {
  for (let hop = 0; hop < 6; hop++) {
    const next = (await relatedHandoffs(home, thread)).find(other => other.thread && !other.cancelled)
    if (!next || !await handoffStarted(home, next.thread, thread)) break
    thread = next.thread
  }
  return thread
}

// The user's messages in failed turns after the one already handed over.
async function addedMessages(file, after, until, requirePrior = false) {
  const kept = []
  let turn, messages = [], passed = false, last = []
  await rolloutRecords(file, ({type, payload: p}) => {
    if (type === 'event_msg' && p.type === 'task_started') {
      turn = p.turn_id
      messages = []
    } else if (type === 'event_msg' && p.type === 'turn_aborted') {
      messages = []
    } else if (type === 'response_item' && p.type === 'message' && p.role === 'user') {
      const text = userText(p), attached = images(p)
      if ((text && !ownMessage(text)) || attached.length) messages.push({text, attached})
    } else if (type === 'event_msg' && p.type === 'task_complete') {
      if (passed && (turn === until || p.error)) kept.push(...messages)
      if (p.turn_id === after) passed = true
      if (p.turn_id === until) {
        last = messages
        return false
      }
      messages = []
    }
  })
  if (requirePrior && !passed) return
  const found = passed ? kept : last
  if (!found.length) return
  return {text: found.map(item => item.text).filter(Boolean).join('\n\n'), images: found.flatMap(item => item.attached)}
}

const folded = value => process.platform === 'win32' && value ? path.resolve(value).toLowerCase() : value
const policyShape = policy => ({type: policy?.type, network: policy?.network_access ?? false,
  roots: (policy?.writable_roots ?? []).map(folded).sort(), tmp: policy?.exclude_tmpdir_env_var ?? false,
  slash: policy?.exclude_slash_tmp ?? false})

// Paths compare without case on Windows, and permission lists as sets.
function canonical(value) {
  if (typeof value === 'string') return /^(?:[a-z]:[\\/]|\\\\)/i.test(value) ? folded(value) : value
  if (Array.isArray(value)) return [...new Set(value.map(item => JSON.stringify(canonical(item))))].sort()
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, canonical(item)]))
}
const differs = (a, b) => a !== undefined && b !== undefined && !isDeepStrictEqual(canonical(a), canonical(b))

// Never hand a message to a thread whose strict settings are not the ones of
// the user's latest turn.
// The desktop app grants each thread its own visualisation folder.
function withoutRoots(value, root) {
  const inside = item => typeof item === 'string' && folded(item).startsWith(root)
  if (Array.isArray(value)) {
    return value.filter(item => !inside(item) && !inside(item?.path?.path)).map(item => withoutRoots(item, root))
  }
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutRoots(item, root)]))
}

async function sameSettings(home, thread, {turn, brief, modelProvider}, mac = false) {
  const file = await findRollout(home, thread)
  if (!file) return false
  const cwd = brief.cwd
  let context, applied, newer, provider
  await rolloutRecords(file, ({type, payload}) => {
    if (type === 'session_meta' && payload.id === thread) provider = payload.model_provider
    if (type === 'turn_context') { context = payload; newer = undefined }
    if (type === 'event_msg' && payload.type === 'thread_settings_applied' && payload.thread_id === thread) {
      applied = payload.thread_settings
      if (context) newer = applied
    }
  })
  if (differs(provider, modelProvider) || differs(applied?.model_provider_id, modelProvider)) return false
  if (!context) return !mac
  const own = folded(path.join(home, 'visualizations'))
  ;[context, applied, newer, turn] = [context, applied, newer, turn].map(value => withoutRoots(value, own))
  if (differs(newer?.approval_policy, turn.approval_policy) || differs(newer?.permission_profile, turn.permission_profile)) return false
  const latest = turn.applied || {}
  if (mac && (differs(newer?.model, turn.model) || differs(newer?.model_provider_id,latest.model_provider_id) ||
      differs(newer?.approvals_reviewer,latest.approvals_reviewer ?? turn.approvals_reviewer) ||
      differs(newer?.disabled_plugin_ids,latest.disabled_plugin_ids ?? turn.disabled_plugin_ids ?? []) ||
      differs(context.file_system_sandbox_policy,turn.file_system_sandbox_policy))) return false
  const mode = settings => settings?.collaboration_mode?.mode
  return context.model === turn.model && isDeepStrictEqual(context.approval_policy, turn.approval_policy) &&
    isDeepStrictEqual(policyShape(context.sandbox_policy), policyShape(turn.sandbox_policy)) &&
    folded(context.cwd || cwd) === folded(cwd) &&
    !differs(context.approvals_reviewer, latest.approvals_reviewer ?? turn.approvals_reviewer) &&
    !differs(context.permission_profile, turn.permission_profile) &&
    !differs(context.disabled_plugin_ids, latest.disabled_plugin_ids ?? turn.disabled_plugin_ids) &&
    !differs(applied?.runtime_workspace_roots, latest.runtime_workspace_roots) &&
    (mode(applied) ?? 'default') === (mode(latest) ?? mode(turn) ?? 'default')
}

// The earlier successor already has the task. Hand it what the user added
// since, rather than starting a second agent on the same work.
const forwarding = new Map()
async function forward(home, handoff, job) {
  const id = handoff.brief.source
  const next = (forwarding.get(id) || Promise.resolve()).catch(() => {}).then(() => forwardNow(home, handoff, job))
  forwarding.set(id, next)
  return next
}

async function forwardNow(home, handoff, job) {
  const {request, brief, turn, surface, modelProvider, file, folder, key, live} = handoff
  const {allowed, pause, desktop, binaries, tools, markPending} = job
  const source = brief.source
  const thread = await latestSuccessor(home, live.thread)
  if (!await allowed()) return {status: 'superseded'}
  // Read again after waiting: an earlier job may have just sent some of these.
  const newest = (await earlierHandoffs(home, source, folder, turn.turn_id, {ended: request.ended, limit: true})).live
  const added = await addedMessages(file, (newest || live).turn, turn.turn_id)
  if (!added) return {status: 'already-continued'}
  if (!await sameSettings(home, thread, handoff)) {
    await notify(home, source, 'forward-refused', {thread, surface, event: request.ended})
    return {status: 'app-server-profile'}
  }
  let text = '【Pirten 原会话补充】原会话撞限后又收到以下要求（那边没有执行，编号 ' + key.slice(0, 8) + '）。请继续完成未做完的工作，并一并处理：\n\n' +
    added.text
  const images = added.images.slice(0, request.preferences?.images ?? 6)
  if (request.preferences?.imagesAsPaths && images.length) {
    text += '\n' + images.map(url => imageText(url, home)).join('\n')
    images.length = 0
  }
  const input = [{type: 'text', text, text_elements: []}, ...images.map(url => ({type: 'image', url}))]
  const arrived = async () => (await threadProgress(home, thread, source, text)).delivered
  if (!await arrived()) {
    await usingCodex(binaries(surface), codex =>
      (tools.queue || queueMessage)(codex, home, thread, 'pirten-followup-' + source + '-' + key, input))
  }
  await writeAtomic(path.join(folder, 'successor.json'), JSON.stringify({thread, turn: turn.turn_id,
    submitted: true, acked: true, forwarded: true, at: Date.now()}))
  // An earlier background run of this thread may still be going: keep its turns.
  const watch = (shared = live.shared) => markPending(record => ({run: {thread, followup: text, surface, shared,
    at: Date.now(), turns: record.run?.turns ?? live.turns}}))
  const onTurn = id => markPending(record => record.run && ({run: {...record.run, turns: [...(record.run.turns || []), id]}}))
  await watch()
  // This record watches the thread from now on.
  await rm(path.join(live.folder, 'pending.json'), {force: true})
  const tell = status => notify(home, source, status, {thread, surface, event: request.ended})
  let held = await writerHeld(home, thread)
  // Our own background server lets go shortly after its turn ends.
  if (held && live.background && !(await threadProgress(home, thread, source)).open) {
    for (let poll = 0; poll < 30 && await writerHeld(home, thread); poll++) await pause(1000)
    held = await writerHeld(home, thread)
  }
  if (await arrived() || (held && (await threadProgress(home, thread, source)).open)) {
    // It runs after the current turn. Bring a desktop thread forward to show it.
    if (surface === 'desktop' && request.deliveryMode !== 'background' && !live.background && await allowed()) {
      await (tools.open || openDesktopThread)(thread).catch(() => {})
    }
    await tell('forwarded')
    return {status: 'forwarded', keep: true}
  }
  if (surface === 'desktop' && request.deliveryMode !== 'background') {
    const status = await desktop(home, brief, thread, {current: allowed, claim: () => true, surface, started: arrived})
    if (status === 'desktop') {
      await clearNotice(home, source)
      return {status}
    }
  }
  if (!held || surface === 'shared') {
    const successor = {thread, activate: async (shared, {onTurn} = {}) => (await usingCodex(binaries(surface), codex =>
      (tools.resume || resumeThread)(codex, home, {turn, cwd: brief.cwd, thread, modelProvider, onTurn}, shared))).value}
    const status = await resumeElsewhere(home, brief, successor, allowed, pause, request,
      {started: arrived, approvalPolicy: turn.approval_policy,
        daemon: surface === 'shared' && request.deliveryMode !== 'background', record: watch, onTurn})
    if (status === 'resumed-background' || status === 'resumed') {
      await tell('resumed-background')
      return {status: 'resumed-background', keep: true}
    }
    if (status === 'session-changed') return {status, keep: true}
  }
  if (held) {
    // A window holds the thread and runs its queue there, maybe off screen.
    // The notice stays until dismissed, so the work is not redone by hand.
    await markPending({run: undefined, waiting: {thread, surface, expect: text, shown: true}})
    await tell('forwarded')
    return {status: 'forwarded', keep: true}
  }
  await markPending({run: undefined, waiting: {thread, surface, expect: text}})
  await tell('needs-open')
  return {status: 'needs-open', keep: true}
}

// A handoff given up on must not run later, when its thread happens to be opened.
async function abandonHandoff(home, source, turn, withdraw) {
  const folder = handoffFolder(home, source, await turnKey(home, source, turn))
  const pendingFile = path.join(folder, 'pending.json')
  const record = await readJson(pendingFile)
  // One left to the user is the watcher's to settle.
  if (!record || record.waiting) return
  const lock = path.join(folder, 'launch.lock')
  const holder = await lockHolder(lock).catch(() => undefined)
  // A live owner elsewhere still decides for itself.
  if (holder && holder !== process.pid && await ownerAlive(holder, lock)) return
  const saved = path.join(folder, 'successor.json')
  const successor = await readJson(saved)
  if (successor?.thread && await handoffStarted(home, successor.thread, source)) {
    // Delivered. A background run is still followed by the watcher.
    if (record.run) return
  } else if (successor?.thread) {
    if (successor.submitted !== false) await withdraw(successor.thread)
    await writeAtomic(saved, JSON.stringify({...successor, cancelled: true}))
  }
  await rm(pendingFile, {force: true})
  await clearNotice(home, source, ['resume-unconfirmed', 'app-server-failed'])
}

// The reader reports a history it cannot read in full as {status} (or a string
// or an error of that name). Keep that outcome for the settings page.
async function readSource(home, file, request) {
  let result
  try {
    result = await readHandoff(home, file, request)
  } catch (error) {
    if (error.message !== 'history-unreadable') throw error
    result = error.message
  }
  if (typeof result === 'string') result = {status: result}
  if (result?.status) await notify(home, request.id, result.status, {event: request.ended})
  return result
}

async function isDirectory(folder) {
  try {
    return (await stat(folder)).isDirectory()
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

// Statuses after which a window shows the continuation.
const shown = new Set(['desktop', 'resumed', 'same-tab'])
// Folders a job in this process is still delivering; the watcher waits for it.
const delivering = new Set()

// Whether this turn's prepared successor already received its handoff.
async function successorStarted(home, folder, source) {
  const record = await readJson(path.join(folder, 'successor.json'))
  return threadId.test(record?.thread) && handoffStarted(home, record.thread, source)
}

export async function transfer(home, request, launch, prepare,
    desktop = launchDesktop, pause = sleep, tools = {}) {
  if (request.preemptive) return 'skipped'
  const xingchi = request.xingchi === true
  if (xingchi && (!request.nativeError || request.target || request.queue === false || request.focus)) return 'skipped'
  if (request.target === 'belay' || request.target === 'codexhost') {
    return transferMac(home, request, launch, prepare, desktop, pause, tools)
  }
  launch ??= launchPending
  prepare ??= successorFor
  const nativeMac = xingchi && process.platform === 'darwin'
  const binaries = tools.binaries || (nativeMac ? macBinaries : codexBinaries)
  const file = await findRollout(home, request.id)
  if (!file) return 'missing'
  // Magpie may finish before Codex flushes task_complete. Only re-read
  // when the file grows, within the same correlation window as readHandoff.
  let info = await stat(file)
  let result = await readSource(home, file, request)
  while (!request.nativeError && !result && request.active?.() && Date.now() < request.ended + 10000) {
    await sleep(200)
    const latest = await stat(file)
    if (latest.size === info.size && latest.mtimeMs === info.mtimeMs) continue
    info = latest
    result = await readSource(home, file, request)
  }
  if (request.active && !request.active()) return 'session-changed'
  if (!result) return 'skipped'
  const scope = {surface: result.surface, trigger: result.trigger, compact: request.compact}
  if (!inScope(request.preferences, scope)) return 'out-of-scope'
  request.onScope?.(scope)
  // A queued message of a handoff given up on must not run later.
  if ((request.late || request.nativeError) && result.advanced && result.turn) {
    await abandonHandoff(home, request.id, result.turn.turn_id, async thread => usingCodex(binaries(result.surface),
      codex => (tools.withdraw || withdrawHandoff)(codex, home, thread, request.id)))
  }
  // Continuing a long-finished task again could repeat commits or deployments.
  if ((request.late || request.nativeError) && result.advanced) return 'continued'
  // A history that cannot be read in full is reported, never continued in part.
  if (result.status) return result.status
  // An ordinary error immediately after handoff must not create a loop.
  if (result.earlyLimit) {
    await notify(home, request.id, 'early-limit', {event: request.ended})
    return 'early-limit'
  }
  const { turn, brief, surface, modelProvider } = result
  let { version } = result
  const recovery = request.focus
  if (request.turn && request.turn !== turn.turn_id) return 'session-changed'
  if (recovery && (recovery.turn !== turn.turn_id || recovery.stoppedAt !== brief.stoppedAt)) return 'session-changed'
  if (!await isDirectory(brief.cwd)) {
    await notify(home, brief.source, 'missing-directory', {event: request.ended})
    return 'missing-directory'
  }
  const queued = surface !== 'cli' || request.queue !== false
  const key = queued && !recovery ? await turnKey(home, brief.source, turn.turn_id) : undefined
  const folder = handoffFolder(home, brief.source, key)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const saved = path.join(folder, 'brief.json')
  const lock = path.join(folder, 'launch.lock')
  const owner = String(process.pid)
  const pendingFile = path.join(folder, 'pending.json')
  const focusFile = path.join(home, 'pirten-handoff', brief.source + '.focus.json')
  // Keep delivery evidence separate from the brief, which can be deleted
  // once the successor has read it. Reporting must never retry a delivery.
  async function delivered(status, via = status) {
    if (key) {
      try {
        await writeAtomic(path.join(folder, 'handoff.json'), JSON.stringify({
          turn: turn.turn_id, ended: request.ended, surface, via, trigger: result.trigger
        }))
      } catch { console.warn('[pirten-handoff]', brief.source.slice(0, 8), 'history-write-failed') }
    }
    return status
  }
  const clearFocus = () => rm(focusFile, {force: true})
  async function saveFocus(pid) {
    if (!existsSync(unsentMarker(saved)) || await readFile(lock, 'utf8') !== owner) return
    await writeFile(focusFile, JSON.stringify({owner, pid, provider: request.provider, model: turn.model,
      turn: turn.turn_id, stoppedAt: brief.stoppedAt}), {mode: 0o600})
  }
  const supersededFile = path.join(folder, 'superseded')
  const handedOn = () => existsSync(path.join(folder, 'successor.json'))
  // Writes are chained: turn notifications can arrive between other updates.
  let marking = Promise.resolve()
  function markPending(patch) {
    if (!key) return marking
    marking = marking.catch(() => {}).then(async () => {
      const record = await readJson(pendingFile)
      const change = record && (typeof patch === 'function' ? patch(record) : patch)
      if (change) await writeAtomic(pendingFile, JSON.stringify({...record, ...change}))
    })
    return marking
  }
  let released = false, keepPending = false
  async function release() {
    if (released) return
    // cleanupReadBrief may already have replaced the PID with the receipt
    // for a reader that took over while this attempt was waiting.
    if (await readFile(lock, 'utf8') !== owner) return
    if (!key && existsSync(focusFile)) await clearFocus()
    // With a saved target, retrying opens the same queue even after a link
    // or key was sent. A legacy /new attempt has no such identity.
    if (!queued && !existsSync(unsentMarker(saved))) return
    await marking.catch(() => {})
    if (key && !keepPending) await rm(pendingFile, {force: true})
    // A retry must not type into a tab that was already typed into.
    if (key && keepPending && !existsSync(unsentMarker(saved))) await markPending({typed: true})
    await rm(unsentMarker(saved), { force: true })
    await unlink(lock)
    released = true
  }
  let reclaim = Boolean(recovery)
  if (!reclaim) {
    try {
      await createExclusive(lock, owner)
      await writeFile(unsentMarker(saved), '', { mode: 0o600 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      reclaim = true
    }
  }
  if (reclaim) {
    const holder = await lockHolder(lock)
    if (holder === undefined) return 'duplicate'
    // Another live host still holds it, and may exit before finishing.
    if (await ownerAlive(holder, lock)) {
      if (holder === process.pid) return 'duplicate'
      return await successorStarted(home, folder, brief.source) ? 'already-continued' : 'claimed'
    }
    // A completed transfer keeps its receipt. A pending transfer can resume
    // after a host exit even if the old process consumed the first-key marker.
    // A host can die between creating the unsent marker and saving the
    // pending record. The usage cursor still identifies the failed turn.
    // A completed queued transfer can also retain an unused keyboard marker.
    const beforePrepare = !existsSync(pendingFile) && !handedOn()
    const proof = key && !beforePrepare ? pendingFile : unsentMarker(saved)
    // A queued handoff that never got past its lock has typed and queued nothing.
    const untouched = Boolean(key) && !recovery && beforePrepare && !existsSync(unsentMarker(saved))
    if (!untouched && !existsSync(proof)) return 'duplicate'
    if (recovery && await readFile(lock, 'utf8') !== recovery.owner) return 'duplicate'
    // Serialize competing restarts, then recheck the owner under this claim.
    const claimFile = path.join(folder, 'reclaim.lock')
    try {
      await createExclusive(claimFile, owner)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const claimant = await lockHolder(claimFile).catch(() => undefined)
      if (claimant === process.pid) return 'duplicate'
      // The winner may have moved its PID into launch.lock and removed
      // reclaim.lock between our failed exclusive create and this read.
      if (claimant === undefined && await lockHolder(lock).catch(() => undefined) === process.pid) return 'duplicate'
      // Left by a host that died mid-claim: clear it for the next attempt.
      if (claimant !== undefined && !await ownerAlive(claimant, claimFile)) await rm(claimFile, {force: true})
      return 'claimed'
    }
    try {
      const current = await lockHolder(lock)
      if (current === undefined || await ownerAlive(current, lock) || (!untouched && !existsSync(proof))) return 'duplicate'
      await writeAtomic(lock, owner)
      if (untouched) await writeFile(unsentMarker(saved), '', {mode: 0o600})
    } finally {
      await rm(claimFile, {force:true})
    }
    // Opening a desktop link types nothing, so it may be repeated after a restart.
    if (queued && surface === 'desktop') await writeFile(unsentMarker(saved), '', {mode: 0o600})
  }
  if (existsSync(supersededFile)) {
    await release()
    return 'superseded'
  }
  const cancelFile = path.join(folder, 'cancel-' + process.pid + '.flag')
  const stopFile = xingchi ? path.join(home, 'pirten-handoff', 'xingchi-stopped.json') :
    request.stopOnRejection === false ? undefined : path.join(home, 'pirten-handoff', 'stopped.json')
  delivering.add(folder)
  let successor, withdrawing
  function withdraw() {
    if (successor?.cancel && !withdrawing) withdrawing = successor.cancel()
    return withdrawing
  }
  function cancel() {
    try { writeFileSync(cancelFile, '', {mode: 0o600}) } catch { /* The source is also checked before Enter. */ }
    withdraw()?.catch(() => {}) // awaited before releasing the lock
  }
  try {
    await rm(cancelFile, {force: true})
    request.signal?.addEventListener('abort', cancel, {once: true})
    if (recovery) await saveFocus(recovery.pid)
    else if (!key && existsSync(focusFile)) await clearFocus()
    // An earlier attempt left this turn to the user, or a background server runs it.
    const earlier = key && await readJson(pendingFile)
    if (earlier?.waiting || earlier?.run?.followup ||
        (earlier?.run && await handoffStarted(home, earlier.run.thread, brief.source))) {
      keepPending = true
      if (!xingchi) await release()
      return earlier.waiting ? 'needs-open' : 'already-continued'
    }
    brief.gitBranch = await currentBranch(brief.cwd)
    applyTemplate(request, brief, turn)
    async function saveBrief() {
      brief.sourceBytes = version.size
      const tmp = saved + '.' + owner + '.tmp'
      await writeFile(tmp, JSON.stringify(brief, null, 2), {mode: 0o600})
      await rename(tmp, saved)
    }
    const freshBrief = !queued || !existsSync(saved)
    if (freshBrief && !queued) {
      await result.saveImages?.(folder)
      await saveBrief()
    }
    async function refresh() {
      if (request.active && !request.active()) return false
      const latest = await readHandoff(home, file, request)
      if (!latest || latest.version.size <= version.size || !isDeepStrictEqual(latest.turn, turn) ||
          latest.brief.stoppedAt !== brief.stoppedAt || await readFile(lock, 'utf8') !== owner) return false
      if (latest.advanced) return false
      version = latest.version
      if (request.preferences?.tools !== false) brief.lastCommand = latest.brief.lastCommand
      if (!queued) await saveBrief()
      const info = await stat(file)
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        (!request.active || request.active())
    }
    async function allowed() {
      if (stopFile && await isStopped(home, request.resumeAfterStop, xingchi)) return false
      return !existsSync(supersededFile) && !request.signal?.aborted && (!request.active || request.active())
    }
    async function current() {
      if (!await allowed() || result.advanced) return false
      const info = await stat(file)
      if (info.size > version.size) return refresh()
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        (!request.active || request.active())
    }
    function claim() {
      // Compete with claim_typing() in the helper using a single atomic unlink.
      // A surviving helper may have claimed it during the last source check.
      try {
        unlinkSync(unsentMarker(saved))
        return true
      } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
      }
    }
    if (!await (queued && !xingchi ? allowed() : current())) {
      await release()
      return existsSync(supersededFile) ? 'superseded' : 'continued'
    }
    // Record the source turn before preparing a target. Recovery reuses
    // the same turn folder, even after a delayed desktop open.
    let input, used
    if (queued) {
      if (key && !existsSync(pendingFile)) {
        const {id, model, provider, startedAt, ended, limit, background, compact} = request
        await writeAtomic(pendingFile, JSON.stringify({id, model, provider, startedAt, ended, limit, background, compact,
          surface, trigger: result.trigger, turn: turn.turn_id, nativeError: request.nativeError,
          ...(xingchi && {xingchi, modelProvider: request.modelProvider, usage: request.usage})}))
      }
      try {
        let live, stale = []
        const withdrawOld = async thread => (await usingCodex(binaries(surface),
          codex => (tools.withdraw || withdrawHandoff)(codex, home, thread, brief.source))).value
        if (key) {
          await writeAtomic(path.join(folder, 'handoff.json'), JSON.stringify({turn: turn.turn_id, ended: request.ended}))
          const earlierHandoff = await earlierHandoffs(home, brief.source, folder, turn.turn_id, request)
          if (earlierHandoff.superseded) {
            await release()
            return 'superseded'
          }
          ;({live, stale} = earlierHandoff)
        }
        // Xingchi handoffs are consumed only by the user's official Codex.
        // Never forward a later failure into a running conversation.
        if (xingchi && live) {
          await release()
          return 'already-continued'
        }
        if (live) {
          // A finished successor with other settings cannot take the message:
          // start a new one from the source as it is now.
          const next = await latestSuccessor(home, live.thread)
          if (!await running(home, next, brief.source) && !await sameSettings(home, next, result)) {
            live = undefined
            await withdrawOld(next).catch(() => {})
            for (const other of await relatedHandoffs(home, brief.source, folder)) {
              const record = path.join(other.folder, 'pending.json')
              if ((await readJson(record))?.waiting?.thread === next) await rm(record, {force: true})
            }
          }
        }
        if (!live) {
          if (freshBrief) {
            await result.saveImages?.(folder)
            await saveBrief()
          }
          const prompt = briefPrompt(brief, saved)
          input = {turn, brief, surface, modelProvider, key, current: xingchi ? current : allowed, prompt}
          // Every other retry after a failure starts with the other Codex.
          const order = request.reason === 'app-server-failed' && request.retry % 2
            ? reversed(binaries(surface)) : binaries(surface)
          ;({value: successor, codex: used} = await usingCodex(order, codex => prepare(home, input, codex)))
          // Only a prepared replacement withdraws an older handoff.
          live = await supersedeAll(home, stale, brief.source, withdrawOld)
          if (live && !successor.started) {
            await successor.cancel?.()
            successor = undefined
          } else live = undefined
        } else await supersedeAll(home, stale, brief.source, withdrawOld)
        if (live) {
          if (xingchi) {
            await release()
            return 'already-continued'
          }
          const forwarded = await forward(home, {request, brief, turn, surface, modelProvider, file, folder, key, live},
            {allowed, pause, desktop, binaries, tools, markPending})
          keepPending = Boolean(forwarded.keep)
          await release()
          return delivered(forwarded.status)
        }
      } catch (error) {
        const reason = /^[a-z-]+$/.test(error.message) ? error.message : 'app-server-failed'
        console.warn('[pirten-handoff]', brief.source.slice(0, 8), reason)
        const stopped = reason === 'session-changed' || reason === 'app-server-profile'
        const status = stopped ? reason : reason === 'app-server-missing' ? 'codex-missing' : 'app-server-failed'
        keepPending = !stopped && await allowed()
        await release()
        if (existsSync(supersededFile)) return 'superseded'
        if (status === 'app-server-profile' || status === 'codex-missing' ||
            (status === 'app-server-failed' && request.retry >= 3)) {
          await notify(home, brief.source, status, {event: request.ended})
        }
        return status
      }
    }
    // Only a freshly prepared Windows desktop handoff can opt in. A stale
    // brief, forwarded message or later settings change cannot enrol history.
    if (result.archive && freshBrief && key && successor && !successor.started && !successor.confirming) {
      try {
        const briefDigest = digest(JSON.stringify(brief, null, 2))
        await queueDesktopArchive(home, {source: brief.source, reader: successor.thread, sourceTurn: turn.turn_id,
          cwd: brief.cwd, key, provider: request.provider, surface, trigger: result.trigger, compact: request.compact,
          ...result.archive, desktop: {...result.archive.desktop, briefDigest}, promptDigest: digest(input.prompt)})
      } catch { console.warn('[pirten-handoff]', brief.source.slice(0, 8), 'desktop-archive-not-queued') }
    }
    if (successor?.started) {
      await clearNotice(home, brief.source, ['needs-open', 'resume-unconfirmed', 'app-server-failed'])
      return 'already-continued'
    }
    // A desktop link types nothing, so a source that has moved on still gets it.
    const controls = {current: surface === 'desktop' && !xingchi ? allowed : current, claim, surface, stopFile, cancelFile,
      resumeAfterStop: request.resumeAfterStop}
    const typed = surface !== 'desktop' && key && (await readJson(pendingFile))?.typed
    const mode = request.deliveryMode
    const quiet = mode === 'background' || surface === 'exec'
    const native = mode === 'auto' || quiet || nativeMac
    const gated = turn.approval_policy !== 'never'
    // A message not seen in the queue may still be on its way into the history.
    // Never show that successor empty; wait here for it.
    if (successor?.confirming && await confirmHandoff(home, successor.thread, brief.source, pause, allowed)) {
      // A background run that delivered it is still followed.
      keepPending = Boolean(key && (await readJson(pendingFile))?.run)
      await clearNotice(home, brief.source)
      return 'resumed'
    }
    let status
    try {
      // Only a consumed first-key marker proves the window may already have
      // been driven. A restart that never got that far still switches the tab.
      if (successor?.confirming || !await controls.current() || !existsSync(unsentMarker(saved))) status = 'session-changed'
      else if (quiet && successor) status = 'same-tab-not-ready'
      else if (surface === 'desktop') {
        const options = {...controls, attempts: xingchi || request.reason === 'resume-unconfirmed' || (native && !gated) ? 1 : 3}
        status = nativeMac ? await desktop(home, brief, successor.thread, options, id => openMacThread(id, used))
          : await desktop(home, brief, successor.thread, options)
      } else if (typed || (native && successor)) status = 'same-tab-not-ready'
      else status = await launch(turn, brief, saved, {...controls, provider: request.provider,
        singleAttempt: Boolean(successor), askBranch: !successor && request.askBranch === true, successor: successor?.thread,
        refresh, claimed: () => !existsSync(unsentMarker(saved)), focusPid: recovery?.pid, saveFocus, clearFocus})
    } catch (error) {
      if (!successor?.activate && !xingchi) throw error
      status = 'resume-unconfirmed'
    }
    if (!key && existsSync(focusFile)) await clearFocus()
    // The helper could not put a moved draft back.
    if (existsSync(path.join(folder, 'draft.cut'))) await reportDraft(home, brief.source, folder)
    if (successor && (status === 'resumed' || status === 'resume-unconfirmed' || status === 'handoff-text-unconfirmed')) {
      if (await confirmHandoff(home, successor.thread, brief.source, pause, allowed)) {
        await clearNotice(home, brief.source)
        return delivered('resumed', surface === 'desktop' ? 'desktop' : 'same-tab')
      }
      status = 'resume-unconfirmed'
    }
    const helperFailure = typeof status === 'string' && /^(?:terminal-io-|helper-)/.test(status)
    const unshown = status === 'busy' || status === 'waiting-for-focus' || status === 'desktop-not-opened' ||
        helperFailure || [...switchFailures.values()].includes(status)
    if (xingchi && status !== 'desktop') {
      // Never fall through to a background model request. A terminal can open
      // the exact prepared ID. Otherwise leave that same queue for /resume.
      if (!quiet && unshown && surface !== 'desktop' && !successor.confirming && !typed &&
          await current() && !await writerHeld(home, successor.thread) && await successor.requeue() &&
          await current() && claim()) {
        await markPending({typed: true})
        const terminal = tools.terminal || (nativeMac && openMacResume)
        const opened = await (terminal ? terminal(used, brief.cwd, successor.thread, saved)
          : openTerminalThread(used, brief.cwd, successor.thread)).catch(() => false)
        if (opened && await confirmHandoff(home, successor.thread, brief.source, pause, current)) {
          await clearNotice(home, brief.source)
          return delivered('resumed', 'terminal')
        }
      }
      if (await handoffStarted(home, successor.thread, brief.source)) return delivered('resumed')
      if (!await current()) {
        await withdraw()
        await release()
        return 'continued'
      }
      const thread = successor.thread
      await markPending({waiting: {thread, surface}})
      keepPending = true
      await notify(home, brief.source, 'needs-open', {thread, surface, event: request.ended})
      // The reader replaces the lock with its receipt, also after a manual open.
      await rm(unsentMarker(saved), {force: true})
      return delivered('needs-open')
    }
    // A terminal thread now open in the desktop app: show the successor there.
    if (unshown && !quiet && (!native || gated) && queued && surface !== 'desktop' &&
        successor?.activate && !successor.confirming && await allowed() &&
        await (tools.heldByDesktop || heldByDesktop)(home, brief.source)) {
      await writeFile(surfaceFile(home, successor.thread), JSON.stringify({surface: 'desktop', source: brief.source, key}),
        {mode: 0o600})
      if (await desktop(home, brief, successor.thread, {...controls, surface: 'desktop', current: allowed,
        claim: () => true}) === 'desktop') {
        await clearNotice(home, brief.source)
        return delivered('desktop')
      }
    }
    // Never start a hidden copy of work the source has moved past.
    if (unshown && key && successor?.activate && await allowed()) {
      const after = await sourceAfter(home, brief.source, turn.turn_id)
      if (after === 'answered') {
        await withdraw()
        await release()
        return 'continued'
      }
      // The newer failure builds the successor with every message.
      if (after === 'limited') {
        await release()
        return 'superseded'
      }
      if (after === 'stopped') {
        await markPending({run: undefined, waiting: {thread: successor.thread, surface}})
        keepPending = Boolean(key)
        await notify(home, brief.source, 'needs-open', {thread: successor.thread, surface, event: request.ended})
        await release()
        return 'needs-open'
      }
      // Wait for a running turn, and prepare again after a permission change.
      const latest = after !== 'running' && await readHandoff(home, file, request).catch(() => undefined)
      const strict = item => [item.approval_policy, item.sandbox_policy, item.permission_profile]
      if (after === 'running' || (latest?.turn && !isDeepStrictEqual(strict(latest.turn), strict(turn)))) {
        keepPending = true
        await release()
        return 'claimed'
      }
    }
    if (unshown) {
      if (successor?.activate && await allowed()) {
        const thread = successor.thread
        // A gated CLI needs a real window. For unattended work the same
        // window is a last resort after both app-server transports fail.
        async function showTerminal() {
          if (!mode || quiet || surface === 'desktop' || typed || successor.confirming ||
              !existsSync(unsentMarker(saved)) || !await current() || await writerHeld(home, thread)) return false
          if (!await successor.requeue?.().catch(() => false) || !await current() || !claim()) return false
          await markPending({typed: true})
          const opened = await (tools.terminal ? tools.terminal(used, brief.cwd, thread, saved)
            : openTerminalThread(used, brief.cwd, thread)).catch(() => false)
          return opened && await confirmHandoff(home, thread, brief.source, pause, allowed)
        }
        if (gated && await showTerminal()) {
          await clearNotice(home, brief.source)
          return delivered('resumed', 'terminal')
        }
        let transport
        status = await resumeElsewhere(home, brief, successor, allowed, pause, request, {
          approvalPolicy: turn.approval_policy, daemon: !quiet && surface === 'shared',
          show: async () => {
            const opened = await showTerminal()
            if (opened) transport = 'terminal'
            return opened
          },
          record: shared => {
            transport = shared ? 'proxy' : 'stdio'
            return markPending(record => ({run: {thread, surface, shared, at: Date.now(), turns: record.run?.turns}}))
          },
          onTurn: id => markPending(record => record.run && ({run: {...record.run, turns: [...(record.run.turns || []), id]}}))
            .catch(() => {}),
          link: !quiet && surface === 'desktop' ? () => desktop(home, brief, thread, {...controls, claim: () => true}) : undefined,
          rebind: async () => {
            for await (const codex of binaries(surface)) {
              if (String(codex) !== String(used)) return prepare(home, input, codex)
            }
          }
        })
        // The work runs, but no window switched to it. Say so and name the thread.
        if (status === 'resumed-background') {
          console.info('[pirten-handoff]', brief.source.slice(0, 8), 'open-with /resume', thread)
          keepPending = Boolean(key)
          await notify(home, brief.source, 'resumed-background', {thread, surface, event: request.ended})
          return delivered(status, transport)
        }
        if (status === 'resumed' || status === 'desktop') {
          await clearNotice(home, brief.source)
          return delivered(status, status === 'desktop' ? 'desktop' : transport)
        }
        if (status === 'needs-open') {
          keepPending = Boolean(key)
          // A daemon run is still followed; a queued message waits for a window.
          if (!await handoffStarted(home, thread, brief.source)) {
            await markPending({run: undefined, waiting: {thread, surface}})
          }
          await notify(home, brief.source, status, {thread, surface, event: request.ended})
          await release()
          return delivered(status)
        }
        keepPending = status === 'resume-unconfirmed'
        if (keepPending) await notify(home, brief.source, status, {thread, surface, event: request.ended})
      }
      if (!await allowed()) {
        await withdraw()
        keepPending = false
      } else if (successor && !successor.activate) {
        keepPending = true
      }
      await release()
    }
    if (existsSync(supersededFile)) return 'superseded'
    if (shown.has(status)) await clearNotice(home, brief.source)
    return status === 'desktop' ? delivered(status) : status ?? 'launched'
  } catch (error) {
    // An unreadable receipt is not a cancellation. The target may be open
    // with the queue still waiting for the user's directory confirmation.
    keepPending = Boolean(key && successor && !request.signal?.aborted)
    try {
      if (!keepPending) await withdraw()
    } finally { await release() }
    throw error
  } finally {
    delivering.delete(folder)
    request.signal?.removeEventListener('abort', cancel)
    try { await withdrawing } finally {
      await rm(cancelFile, {force: true})
      await marking.catch(() => {})
      if (key && !released && !keepPending) await rm(pendingFile, {force: true})
    }
  }
}

// A host can exit after a link was sent, outside the short usage-log rescan
// window. Only persisted, in-flight transfers are eligible for recovery.
// A switch-off or a removed supplier cancels handoffs that have not run yet.
export async function withdrawPending(home, codex, keep, open, xingchi = false) {
  const root = path.join(home, 'pirten-handoff')
  if (!existsSync(root)) return 0
  let withdrawn = 0
  for (const name of await readdir(root)) {
    const match = /^([a-f0-9-]{36})\.([a-f0-9]{24})$/.exec(name)
    if (!match) continue
    const folder = path.join(root, name)
    try {
      const request = JSON.parse(await readFile(path.join(folder, 'pending.json'), 'utf8'))
      // Previews before Magpie supplier selection could leave a queued direct handoff.
      if (Boolean(request.xingchi || request.direct) !== xingchi) continue
      if (!request.direct && !request.preemptive && keep(request.provider, request)) continue
      const saved = path.join(folder, 'successor.json')
      if (existsSync(saved)) {
        const record = JSON.parse(await readFile(saved, 'utf8'))
        const primary = await codex()
        try {
          await withdrawHandoff(primary, home, record.thread, match[1], open)
        } catch (error) {
          // An older CLI cannot edit the queue: try the other installed Codex.
          const other = await codex(1)
          if (!other || String(other) === String(primary)) throw error
          await withdrawHandoff(other, home, record.thread, match[1], open)
        }
        // A turn that already ran stays in its chain; only its pending record goes.
        if (!await handoffStarted(home, record.thread, match[1])) {
          await writeFile(saved, JSON.stringify({...record, cancelled: true}), {mode: 0o600})
        }
      }
      await rm(path.join(folder, 'pending.json'), {force: true})
      await clearNotice(home, match[1],
        ['needs-open', 'resume-unconfirmed', 'app-server-failed', 'resumed-background', 'forwarded'])
      withdrawn++
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[pirten-handoff]', match[1].slice(0, 8), 'withdraw-failed')
    }
  }
  return withdrawn
}

export async function recoverPending(home, providers, resumedAt = 0, xingchiOnly = false) {
  const root = path.join(home, 'pirten-handoff')
  if (!existsSync(root)) return []
  const requests = []
  for (const name of await readdir(root)) {
    const match = /^([a-f0-9-]{36})\.([a-f0-9]{24})$/.exec(name)
    if (!match || !threadId.test(match[1])) continue
    const folder = path.join(root, name)
    const file = path.join(folder, 'pending.json')
    if (!existsSync(file)) continue
    try {
      const {id, provider, startedAt, ended, model, turn, limit, trigger, surface, background, compact, run, waiting,
        preemptive, nativeError, xingchi, modelProvider, usage, direct} =
        JSON.parse(await readFile(file, 'utf8'))
      if (direct || Boolean(xingchi) !== xingchiOnly || id !== match[1] || !providers.has(provider) || typeof turn !== 'string' ||
          (xingchi ? !nativeError || !xingchiRoute({id, provider, modelProvider, model, ended, usage}) : !isModelRoute(model)) ||
          !Number.isFinite(startedAt) || !Number.isFinite(ended) || startedAt > ended || ended <= resumedAt ||
          await turnKey(home, id, turn) !== match[2]) continue
      // Waiting for the user, or already in a background run: watchRuns follows it.
      if (preemptive || waiting || run?.followup || (run && await handoffStarted(home, run.thread, id))) continue
      requests.push({id, provider, startedAt, ended, model, turn, limit, trigger, surface, background, compact, retry: 1,
        ...(nativeError && {nativeError}), ...(xingchi && {xingchi, modelProvider, usage})})
    } catch {
      // An incomplete record cannot identify a specific turn.
    }
  }
  return requests
}

// Recover only an interrupted focus wait with its original
// unsent marker. transfer re-reads the exact turn and the helper pins the
// Codex writer. A leftover brief by itself is never scheduled.
export async function recoverFocus(home, providers) {
  const root = path.join(home, 'pirten-handoff')
  const requests = []
  if (!existsSync(root)) return requests
  for (const name of await readdir(root)) {
    const id = /^([a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12})\.focus\.json$/.exec(name)?.[1]
    if (!id) continue
    try {
      const focus = JSON.parse(await readFile(path.join(root, name), 'utf8'))
      const ended = Date.parse(focus.stoppedAt)
      const {provider, model, pid, turn, owner} = focus
      if (!providers.has(provider) || !isModelRoute(model) || !Number.isFinite(ended) ||
          !Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff || !turn ||
          !existsSync(path.join(home, 'thread-writer-locks', id + '.lock'))) continue
      const lock = path.join(root, id, 'launch.lock')
      if (await readFile(lock, 'utf8') !== owner ||
          !await abandoned(lock, path.join(root, id, 'launch.unsent'))) continue
      requests.push({id, provider, model, ended, focus})
    } catch {
      // An incomplete marker or vanished source cannot authorize input.
    }
  }
  return requests
}

// Magpie may restart its plugin host while the CLI still owns both writers.
// Resume only the post-/new wait, never replay a 400 or open a second tab.
export async function recoverWaiting(home, providers, resume = switchTab, now = Date.now(), cliOnly = false) {
  const root = path.join(home, 'pirten-handoff')
  const results = []
  if (!existsSync(root)) return results
  for (const name of await readdir(root)) {
    const id = /^([a-f0-9-]{36})\.waiting\.json$/.exec(name)?.[1]
    if (!id) continue
    try {
      const marker = path.join(root, name)
      const raw = await readFile(marker, 'utf8')
      const pending = JSON.parse(raw)
      const age = now - pending.created
      if (!(age >= 0 && age <= 180000) || !providers.has(pending.provider) ||
          !isModelRoute(pending.model) || !Number.isSafeInteger(pending.pid) || pending.pid <= 0 ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(pending.target) ||
          pending.target === id) continue
      const folder = path.join(root, id)
      const saved = path.join(folder, 'brief.json')
      const owner = await readFile(path.join(folder, 'launch.lock'), 'utf8')
      if (!/^\d+$/.test(owner) || owner !== pending.owner) continue
      const brief = JSON.parse(await readFile(saved, 'utf8'))
      const source = await findRollout(home, id)
      if (!source || brief.source !== id) continue
      const original = await readHandoff(home, source, { id, model: pending.model, ended: Date.parse(brief.stoppedAt) })
      if (!original?.brief || original.version.size !== brief.sourceBytes || original.brief.cwd !== brief.cwd ||
          original.brief.stoppedAt !== brief.stoppedAt) continue
      if (cliOnly && (original.surface !== 'cli' || original.advanced || original.turn.model !== pending.model)) continue
      const code = await resume(original.turn, brief, saved, pending.askBranch === true, pending.provider, raw)
      results.push([id.slice(0, 8), code === 0 ? 'same-tab-recovered' : switchFailures.get(code) || 'recovery-stopped'])
    } catch (error) {
      if (error.code !== 'ENOENT') results.push([id.slice(0, 8), 'recovery-stopped'])
    }
  }
  return results
}

// Mac 后台记录仅含请求关联字段和轮次编号。所有消息、权限都从两端的最新记录重新核实。
const macRuns = home => path.join(home, 'pirten-handoff', 'desktop-runs')
const runFile = (home, id) => path.join(macRuns(home), id + '.json')
const macWriter = (home, id) => existsSync(path.join(home, 'thread-writer-locks', id + '.lock'))

function rememberTurn(home, record) {
  // 先查询分支时会有两轮，按事件顺序落盘。已经结束的任务不能重新登记。
  let saving = Promise.resolve()
  return id => {
    if (!id) return
    saving = saving.then(async () => {
      const file = runFile(home, record.id)
      const active = await readJson(file)
      if (active?.thread === record.thread && active.tries === record.tries && active.turn === record.turn) {
        await writeAtomic(file, JSON.stringify({...active, last: id}))
      }
    }).catch(() => console.warn('[pirten-handoff]', 'background-record-failed'))
  }
}

async function startMacRun(home, request, result, thread) {
  const {id, provider, startedAt, ended, model, kind, compact} = request
  const record = {id, provider, startedAt, ended, model, kind, compact, thread,
    turn: result.turn.turn_id, sourceDigest: result.sourceDigest, tries: 0, at: Date.now()}
  await mkdir(macRuns(home), {recursive: true, mode: 0o700})
  try { await createExclusive(runFile(home,id), JSON.stringify(record)) }
  catch (error) { if (error.code === 'EEXIST') return; throw error }
  return {onTurn: rememberTurn(home, record)}
}

async function checkMacRun(home, record, client, active, now) {
  const {id, thread, provider, ended, turn, tries, last} = record
  const file = runFile(home,id)
  async function finish(status, done) {
    await rm(file,{force:true})
    if (status) await notify(home,id,status,{thread, surface:'desktop', event:ended, done})
    return true
  }
  if (!await active(provider) || now-ended > pendingAge) return finish('run-stopped')
  const state = await threadProgress(home,thread,id)
  if (state.gone || state.takenOver || state.aborted) return finish('run-stopped')
  if (state.delivered && !state.open) return finish('resumed-background',state.failed ? 'failed' : true)
  if (macWriter(home,thread) || now-record.at < 60_000) return false
  // 没有明确的后台轮次、已经停止、分支查询尚未交接、用户新开了一轮时均不补发。
  if (!state.delivered || !last || last!==state.turn || !Number.isInteger(tries) || tries<0 || tries>=3) {
    return finish(state.delivered ? 'run-stopped' : 'needs-open')
  }
  const folder = handoffFolder(home,id)
  const target = await readJson(path.join(folder,'successor.json'))
  const source = await findRollout(home,id,'desktop')
  if (!source || target?.thread!==thread || target.turn!==turn || target.cancelled || target.macProvider!==provider) {
    return finish('run-stopped')
  }
  const result = await readHandoff(home,source,{...record,target:'codexhost',desktop:true,desktopOnly:true})
  if (!result?.turn || result.turn.turn_id!==turn || result.sourceDigest!==record.sourceDigest ||
      result.turn.approval_policy!=='never' || result.goal.triggered || result.goal.updated ||
      result.goal.status && result.goal.status!=='complete' || !await sameSettings(home,thread,result,true)) {
    return finish('run-stopped')
  }
  const current = async () => {
    if (!await active(provider) || macWriter(home,thread) || await findRollout(home,id,'desktop')!==source) return false
    const info = await stat(source), latest = await threadProgress(home,thread,id)
    return info.size===result.version.size && info.mtimeMs===result.version.mtimeMs && latest.turn===last &&
      latest.open && latest.delivered && !latest.aborted && !latest.takenOver
  }
  if (!await current()) return finish('run-stopped')
  // 先独占这次中断。RPC 回应丢失时也不再对同一轮发起第二次恢复。
  const claim = path.join(folder, 'recovery-' + digest(last).slice(0,24))
  try { await createExclusive(claim, String(now)) }
  catch (error) { if (error.code==='EEXIST') return false; throw error }
  const next = {...record,tries:tries+1,at:now,last:undefined}
  await writeAtomic(file,JSON.stringify(next))
  const input = [{type:'text',text:carryOn,text_elements:[]}]
  const status = await client.reuse(result,source,thread,{current,last,input,kind:record.kind,
    onTurn:rememberTurn(home,next),clientId:'pirten-resume-'+id+'-'+digest(last).slice(0,24)})
  if (!status) return finish('run-stopped')
  return true
}

export async function watchMacRuns(home, client, active, now = Date.now()) {
  const folder = macRuns(home)
  if (!existsSync(folder)) return false
  let changed = false
  for (const name of await readdir(folder)) {
    if (!name.endsWith('.json') || !threadId.test(name.slice(0,-5))) continue
    const record = await readJson(path.join(folder,name))
    if (record?.id!==name.slice(0,-5) || !threadId.test(record.thread) || record.id===record.thread) continue
    try { if (await checkMacRun(home,record,client,active,now)) changed=true }
    catch { console.warn('[pirten-handoff]',record.id.slice(0,8),'watch-failed') }
  }
  return changed
}

// 旧线程已经确认交接后再次撞限，只把两次失败间新增且未执行的要求排到原接手线程。
async function forwardMac(home, file, request, result, folder, client) {
  const {turn,brief,version} = result
  const {source} = brief
  const prior = await readJson(path.join(folder,'successor.json'))
  if (!prior || prior.turn===turn.turn_id || !threadId.test(prior.thread)) return 'duplicate'
  const thread = prior.thread, receipt = await readJson(path.join(folder,'launch.lock'))
  request.onReader?.(thread)
  const last = prior.forwardedTurn || prior.turn
  if (last===turn.turn_id) return 'duplicate'
  if (receipt?.reader!==thread || !receipt.digest || prior.cancelled || prior.macProvider!==request.provider ||
      await sourceAfter(home,source,last,true)!=='limited') return 'forward-refused'
  const progress = await threadProgress(home,thread,source)
  if (!progress.delivered || progress.open || progress.takenOver || progress.failed || progress.aborted ||
      !await sameSettings(home,thread,result,true)) return 'forward-refused'
  const added = await addedMessages(file,last,turn.turn_id,true)
  if (!added) return 'already-continued'
  const current = async () => {
    if (request.active && !request.active() || await findRollout(home,source,'desktop')!==file) return false
    const info = await stat(file), latest = await threadProgress(home,thread,source)
    return info.size===version.size && info.mtimeMs===version.mtimeMs && latest.turn===progress.turn && !latest.open && !latest.takenOver
  }
  const key = digest(turn.turn_id).slice(0,24)
  const input = [{type:'text',text:'【Pirten 原会话补充】以下是原会话再次撞限时的新增要求，请结合已完成的工作继续。\n\n'+added.text,text_elements:[]},
    ...(turn.attachments || []).filter(image=>added.images.includes(image.url)).map(image=>({type:'image',...image}))]
  const marker = path.join(folder,'followup-'+key)
  try { await createExclusive(marker, String(request.ended)) }
  catch (error) { if (error.code==='EEXIST') return 'duplicate'; throw error }
  const sent = await client.reuse(result,file,thread,{current,forward:true,last:progress.turn,kind:request.kind,
    backgroundOnly:request.deliveryMode==='background',
    input,clientId:'pirten-followup-'+source+'-'+key})
  if (!sent) return 'forward-refused'
  await writeAtomic(path.join(folder,'successor.json'),JSON.stringify({...prior,forwardedTurn:turn.turn_id}))
  return typeof sent==='string' ? sent : 'forwarded'
}

// The macOS helper can request a fresh tab only before claiming the first key.
export async function launchMacHandoff(turn, brief, saved, options, same = switchMacTab, separate = openMacTerminal) {
  const result = await same(turn, brief, saved, options.askBranch, options.provider)
  const code = helperResult(result.code, result.diagnostic || '')
  if (code !== 28 && !(code === 26 && !options.askBranch)) return launchHandoff(turn, brief, saved, options, async () => code)
  if (!await options.backgroundCurrent()) return 'session-changed'
  if (!options.claimTab()) return 'duplicate'
  await separate(turn, brief, saved, options.askBranch, {terminalHint: result.terminalHint})
  return 'background-tab'
}

export function recoverMacWaiting(home, providers) {
  return recoverWaiting(home, providers, async (...args) => (await switchMacTab(...args)).code, Date.now(), true)
}

// Mac 按真实会话来源分流。原对话恢复或用户手动接管后停止自动接续。
async function transferMac(home, request, launch, adapter, desktop, pause, tools) {
  const connect = adapter ?? archiveChannel
  const belay = request.target === 'belay'
  const desktopEnabled = request.target==='codexhost' && request.desktop===true
  const file = await findRollout(home, request.id, desktopEnabled || request.orca || request.cli ? undefined : request.target)
  if (!file) return 'missing'
  let result = await readHandoff(home, file, request)
  // 网关比客户端先写入失败记录。仅在确认本地文件增长时重读，最多等到本次请求结束后 10 秒。
  if (!result && request.startedAt && request.active) {
    let info = await stat(file)
    while (!result && request.active() && Date.now() < request.ended + 10000) {
      await sleep(200)
      const next = await stat(file)
      if (next.size === info.size && next.mtimeMs === info.mtimeMs) continue
      info = next
      result = await readHandoff(home,file,request)
    }
  }
  if (!result) return 'skipped'
  if (result.status) return result.status
  const active = () => !request.active || request.active(result.belayAgents)
  if (result.group && (request.groupHandoff!==true || result.group.blocked)) return 'group-check-needed'
  if (!active()) return 'continued'
  const { turn, brief, surface } = result
  if (request.manualBranch && (!request.manualTurn || surface!=='codexhost' || request.askBranch!==true)) return 'session-changed'
  if (!inScope(request.preferences, {surface, trigger:result.trigger, compact:request.compact})) return 'out-of-scope'
  const orca = surface==='orca'
  const macDesktop = desktopEnabled && surface === 'desktop'
  const cli = surface === 'cli'
  if (request.manualTurn && (turn.turn_id!==request.manualTurn || result.goal.triggered || result.goal.updated ||
      result.goal.status && result.goal.status!=='complete')) return 'session-changed'
  request.onSurface?.(surface)
  if ((belay || macDesktop || orca || cli) && (result.goal.triggered || result.goal.updated || result.goal.status && result.goal.status !== 'complete')) {
    return surface + '-goal-stopped'
  }
  // Reuse the checked app-server delivery and recovery path on Mac CLI.
  // Only an explicit original-tab preference needs terminal simulation.
  if (cli && request.deliveryMode && (request.nativePending || request.deliveryMode === 'background' ||
      (request.deliveryMode === 'auto' && !request.askBranch))) {
    if (existsSync(path.join(home, 'pirten-handoff', brief.source, 'launch.lock'))) return 'duplicate'
    const native = {...request, target:undefined, turn:turn.turn_id,
      deliveryMode: request.deliveryMode === 'background' ? 'background' : 'auto'}
    return transfer(home, native, undefined, tools.prepare, desktop, pause, {
      binaries: macBinaries, heldByDesktop: async () => false, terminal: openMacResume, ...tools
    })
  }
  let { version, sourceDigest, runningCommands, commandTurns } = result
  if (!await isDirectory(brief.cwd)) return 'missing-directory'
  const goal = surface === 'codexhost'
    ? await sourceGoal(home, request.id, result.goal, request.continueGoal === true, connect)
    : null
  if (goal === false) return 'codexhost-goal-stopped'
  if (goal) brief.goalHandoff = true
  const resumeBranch=request.manualBranch && await stoppedHostBranch(home,result,request.ended,tools.runHost)
  if (request.manualBranch && (!resumeBranch || resumeBranch.key!==request.manualBranch || goal)) return 'session-changed'
  const folder = path.join(home, 'pirten-handoff', brief.source)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const saved = path.join(folder, 'brief.json')
  const lock = path.join(folder, 'launch.lock')
  const owner = String(process.pid)
  async function release(rejected = false, keepBrief = false) {
    if (resumeBranch) return
    // cleanupReadBrief may already have replaced the PID with the receipt
    // for a reader that took over while this attempt was waiting.
    if (await readFile(lock, 'utf8') !== owner) return
    if (!rejected && !existsSync(unsentMarker(saved))) return
    if (!keepBrief) await removeBrief(home, folder, brief)
    await rm(unsentMarker(saved), { force: true })
    await unlink(lock)
  }
  try {
    if (!resumeBranch) {
      await writeFile(lock, owner, { flag: 'wx', mode: 0o600 })
      await writeFile(unsentMarker(saved), '', { mode: 0o600 })
    }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    // A recovered wait must never recreate a consumed first-key marker.
    if (!await abandoned(lock, unsentMarker(saved))) {
      if (macDesktop) return forwardMac(home,file,request,result,folder,request.macDesktop || createMacDesktop(home))
      return 'duplicate'
    }
    await writeFile(lock, owner, { mode: 0o600 })
  }
  try {
    brief.gitBranch = await currentBranch(brief.cwd)
    if (orca) brief.orca={askBranch:request.askBranch===true}
    if (!(belay && request.deleteBelayOriginal)) applyTemplate(request, brief, turn)
    await result.saveImages?.(folder)
    let briefDigest
    async function saveBrief() {
      brief.sourceBytes = version.size
      if ((belay ? request.deleteBelayOriginal : !macDesktop) && runningCommands.length && runningCommands.every(id=>/^\d+$/.test(id))) {
        brief.backgroundNote = '原会话交接时仍有 ' + runningCommands.length + ' 项后台命令。完成任务后请在原授权范围内核实并正常释放本任务独占且已用完的临时资源。保留仍在使用、归属不明或其他会话依赖的进程。'
      } else delete brief.backgroundNote
      const body = JSON.stringify(brief, null, 2)
      if (belay || macDesktop || orca || brief.groupHandoff) briefDigest = digest(body)
      await writeFile(saved, body, { mode: 0o600 })
    }
    if (!resumeBranch) await saveBrief()
    async function claimBranch() {
      // 单独抢占一次补发权，不删除或重建首次启动锁。回执丢失时也不能重发。
      const latest=await stoppedHostBranch(home,result,request.ended,tools.runHost)
      if (!latest || latest.key!==resumeBranch.key || !await current()) return false
      try { await createExclusive(path.join(folder,'branch-dispatch.claim'),resumeBranch.threadId) }
      catch (error) { if (error.code==='EEXIST') return false; throw error }
      await saveBrief()
      return current()
    }
    async function includeCommands(ids) {
      const merged = new Set([...runningCommands,...ids])
      if (merged.size === runningCommands.length) return
      runningCommands = [...merged]
      await saveBrief()
    }
    async function refresh() {
      if (!active()) return false
      const latest = await readHandoff(home, file, request)
      if (!latest || latest.surface!==surface || latest.version.size <= version.size || latest.turn.turn_id !== turn.turn_id ||
          latest.brief.stoppedAt !== brief.stoppedAt || await readFile(lock, 'utf8') !== owner) return false
      version = latest.version
      result.sourceDigest = sourceDigest = latest.sourceDigest
      result.hostSettingsDigest = latest.hostSettingsDigest
      runningCommands = latest.runningCommands
      commandTurns = latest.commandTurns
      brief.lastCommand = latest.brief.lastCommand
      await saveBrief()
      const info = await stat(file)
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        active()
    }
    async function current() {
      if (belay && await findRollout(home, request.id, 'belay') !== file) return false
      if ((macDesktop || orca || cli) && await findRollout(home,request.id)!==file) return false
      const info = await stat(file)
      if (resumeBranch) return active() && info.size===version.size && info.mtimeMs===version.mtimeMs &&
        await findRollout(home,request.id)===file
      if (info.size > version.size) return refresh()
      return info.size === version.size && info.mtimeMs === version.mtimeMs &&
        active()
    }
    function claimTab() {
      // Compete with claim_typing() in the helper using a single atomic unlink.
      // A surviving helper may have claimed it during the last source check.
      try {
        unlinkSync(unsentMarker(saved))
        return true
      } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
      }
    }
    if (!await current()) {
      await release()
      return 'continued'
    }
    if (cli) {
      const writer = path.join(home, 'thread-writer-locks', request.id + '.lock')
      async function backgroundCurrent() {
        if (!existsSync(writer) || !await current()) return false
        const latest = await readHandoff(home, file, request)
        return latest?.surface === 'cli' && latest.turn.turn_id === turn.turn_id &&
          latest.brief.stoppedAt === brief.stoppedAt && await readFile(lock, 'utf8') === owner &&
          await current() && existsSync(writer) && existsSync(saved)
      }
      const options = {provider: request.provider, askBranch: request.askBranch === true,
        current, refresh, claimTab, backgroundCurrent, claimed: () => !existsSync(unsentMarker(saved))}
      const status = await launchPending(turn, brief, saved, options, launch || launchMacHandoff)
      await release()
      return status
    }
    if (orca) {
      const client=request.orcaClient || createOrca(home)
      const code=await client.start(result,file,briefPrompt(brief,saved),{
        current,active,claimTab,onHandoff,provider:request.provider,kind:request.kind
      })
      // 只有未取得派发权时才释放锁。启动结果不明时保留摘要供已经接单的聊天读取。
      await release()
      return code
    }
    if (macDesktop) {
      const client = request.macDesktop || createMacDesktop(home)
      const resultCode = await client.start(result,file,briefPrompt(brief,saved),{
        deliveryMode:request.deliveryMode,
        background:reader=>startMacRun(home,request,result,reader),
        current,active,claimTab,onHandoff,provider:request.provider,askBranch:request.askBranch===true,kind:request.kind
      },desktop)
      // An unconfirmed queue/add may already have reached this reader. Retry
      // only against successor.json and keep its brief available in between.
      await release(false,resultCode==='desktop-unconfirmed' || resultCode==='already-continued')
      return resultCode
    }
    function onHandoff(reader, readerTurn, proof) {
      if (belay && (!request.deleteBelayOriginal || !proof || brief.pendingQuestions?.length)) return
      if (proof?.group) {
        request.onReader?.(reader)
        return rememberGroup(home,{source:brief.source,sourceTurn:turn.turn_id,cwd:brief.cwd,provider:request.provider,
          sourceBytes:version.size,sourceMtime:version.mtimeMs,sourceDigest,runningCommands,commandTurns,reader,readerTurn,
          group:{...proof.group,briefDigest,model:turn.model,effort:turn.effort,trigger:result.trigger,compact:!!request.compact},
          archive:request.archiveOriginal===true})
      }
      request.onHandoff?.({ source: brief.source, sourceTurn: turn.turn_id, cwd: brief.cwd,
        provider: request.provider, sourceBytes: version.size, sourceMtime: version.mtimeMs, sourceDigest, runningCommands,
        ...(belay ? {belay:{...proof,sourceFile:file,briefDigest,kind:request.kind},commandTurns,belayAgents:result.belayAgents} : {}),
        ...(macDesktop || orca ? {desktop:{...proof,briefDigest},commandTurns} : {}),
        ...(!macDesktop && !orca && !belay && commandTurns ? {commandTurns} : {}),
        ...(!goal && result.hostSettingsDigest && {hostSettingsDigest:result.hostSettingsDigest}),
        reader, readerTurn, ...(goal ? { goal } : {}) })
    }
    launch ??= belay ? launchBelay : (...args)=>launchCodexHost(...args,tools.runHost)
    const status = await launch(turn, brief, saved, { provider: request.provider, tabMode: request.tabMode, askBranch: request.askBranch === true,
      ...(belay ? {belayConnect:request.belayConnect,kind:request.kind,
        includeCommands:request.deleteBelayOriginal ? includeCommands : undefined} : {}),
      current, refresh, claimed: () => !existsSync(unsentMarker(saved)), claimTab, onHandoff, saveBrief,
      home,groupWake:result.group,groupHandoff:request.groupHandoff,resumeBranch,claimBranch,
      followHost:request.followHost,manual:!!request.manualTurn,questionTurns: result.questionTurns, connect: () => connect(home) })
    const rejected = request.target === 'codexhost' && /^codexhost-start-rejected-/.test(status)
    if (belay || rejected || status === 'group-check-needed' || status === 'session-changed' || status === 'codexhost-unavailable' || status === 'codexhost-question-pending') {
      await release(rejected)
    }
    return status ?? 'launched'
  } catch (error) {
    await release()
    throw error
  }
}
// A host that died while moving a draft leaves it in Codex's cut buffer.
export async function recoverDrafts(home) {
  const root = path.join(home, 'pirten-handoff')
  if (!existsSync(root)) return
  for (const name of await readdir(root)) {
    const source = /^([a-f0-9-]{36})(?:\.[a-f0-9]{24})?$/.exec(name)?.[1]
    const folder = path.join(root, name)
    if (!source || !existsSync(path.join(folder, 'draft.cut'))) continue
    const lock = path.join(folder, 'launch.lock')
    const holder = await lockHolder(lock).catch(() => 0)
    if (holder && await ownerAlive(holder, lock)) continue
    await reportDraft(home, source, folder)
  }
}

async function reportDraft(home, source, folder) {
  await notify(home, source, 'draft-cut', {kind: 'draft'})
  await rm(path.join(folder, 'draft.cut'), {force: true})
}

// A later turn of the source that succeeded means the user carried on there.
// A turn the user typed into. `!` commands, /compact and the plugin's own
// messages also end without error.
function typed(p) {
  if (p.type !== 'message' || p.role !== 'user') return false
  const text = userText(p)
  return Boolean(text) && !text.startsWith('<user_shell_command>') && !ownMessage(text)
}

// What the source did after the handed-over turn: a turn still running, one
// that answered, one that hit the limit again, or one the user stopped.
async function sourceAfter(home, source, turnId, strict = false) {
  const file = await findRollout(home, source)
  if (!file) return
  let passed = false, turn, open = false, spoke = false, answered = false, limited = false, stopped = false
  await rolloutRecords(file, ({type, payload: p}) => {
    if (type === 'response_item' && typed(p)) spoke = true
    if (type !== 'event_msg') return
    if (p.type === 'task_started') {
      turn = p.turn_id
      spoke = false
      open = passed && turn !== turnId
    } else if (p.type === 'task_complete' || p.type === 'turn_aborted') {
      if (passed && (p.turn_id ?? turn) !== turnId) {
        if (p.type === 'turn_aborted') stopped ||= strict || spoke
        else if (!p.error) answered ||= spoke
        else if (isLimitError(p.error.message)) limited = true
      }
      if (p.turn_id === turnId) passed = true
      open = false
    }
  })
  // A turn left open by a process that died is not running.
  if (open && await writerHeld(home, source)) return 'running'
  if (strict && stopped) return 'stopped'
  return answered ? 'answered' : limited ? 'limited' : stopped ? 'stopped' : undefined
}

async function sourceMovedOn(home, source, turnId) {
  const file = await findRollout(home, source)
  if (!file) return false
  return unchanged(file, 'moved\n' + turnId, async () => {
    let passed = false, moved = false, spoke = false
    await rolloutRecords(file, ({type, payload: p}) => {
      if (type === 'response_item' && typed(p)) spoke = true
      if (type !== 'event_msg') return
      if (p.type === 'task_started') spoke = false
      if (p.type !== 'task_complete') return
      if (passed && !p.error && spoke) moved = true
      if (p.turn_id === turnId) passed = true
    })
    return moved
  })
}

// A restart cut the turn off: start one more with the same checked settings. A
// thread that needs approvals is queued for the user instead.
async function continueRun(home, folder, record, thread, {binaries, now, stopped, resume = resumeThread,
    queue = queueMessage, withdraw = withdrawHandoff}) {
  const {run} = record
  const source = record.id
  const pendingFile = path.join(folder, 'pending.json')
  const update = patch => writeAtomic(pendingFile, JSON.stringify({...record, ...patch}))
  // Back off after failures, up to ten minutes apart.
  const wait = run.failures ? Math.min(10 * 60_000, 60_000 * 2 ** (run.failures - 1)) : 60_000
  if (now() - (run.triedAt || 0) < wait || await stopped()) return false
  const file = await findRollout(home, source)
  const read = file && await readSource(home, file, record)
  if (!read?.turn) {
    // The settings are unknown: the user decides.
    await rm(pendingFile, {force: true})
    await notify(home, source, 'run-stopped', {thread, surface: run.surface, event: record.ended})
    return true
  }
  if (run.resumes >= 3) {
    await rm(pendingFile, {force: true})
    await notify(home, source, 'run-stopped', {thread, surface: run.surface, event: record.ended})
    return true
  }
  const {turn, brief, surface, modelProvider} = read
  if (await sourceMovedOn(home, source, record.turn)) {
    await rm(pendingFile, {force: true})
    await clearNotice(home, source, ['resumed-background', 'forwarded'])
    return true
  }
  if (!await sameSettings(home, thread, read)) {
    await rm(pendingFile, {force: true})
    if (run.followup) {
      await usingCodex(binaries(surface), codex => withdraw(codex, home, thread, source)).catch(() => {})
    }
    await notify(home, source, 'run-stopped', {thread, surface: run.surface, event: record.ended})
    return true
  }
  const gated = turn.approval_policy !== 'never'
  // A forwarded message still in the queue only needs the thread to be loaded.
  const seen = await threadProgress(home, thread, source, run.followup)
  if (!seen.delivered && seen.aborted && !run.turns?.includes(seen.turn)) {
    // The user stopped it: leave the queued message to them.
    await update({run: undefined, waiting: {thread, surface, expect: run.followup}})
    await notify(home, source, 'needs-open', {thread, surface, event: record.ended})
    return true
  }
  const delivered = seen.delivered || seen.aborted
  const note = carryOn + (run.resumes ? '（第 ' + (run.resumes + 1) + ' 次）' : '')
  const input = delivered ? [{type: 'text', text: note, text_elements: []}] : undefined
  const clientId = 'pirten-resume-' + source + '-' + path.basename(folder).slice(source.length + 1) + '-' + (run.resumes || 0)
  // Only the shared daemon keeps approvals answerable; other threads wait.
  const servers = !gated ? [true, false] : surface === 'shared' ? [true] : []
  let failure
  const turns = [...(run.turns || [])]
  // Claim the attempt so another host does not start the same one.
  await update({run: {...run, triedAt: now()}})
  for (const shared of servers) {
    try {
      const {value} = await usingCodex(binaries(surface), codex =>
        resume(codex, home, {turn, cwd: brief.cwd, thread, modelProvider, input, clientId, onTurn: id => turns.push(id)}, shared))
      if (typeof value === 'string' && !turns.includes(value)) turns.push(value)
      await update({run: {...run, shared, resumes: (run.resumes || 0) + 1, triedAt: now(), failures: 0, turns}})
      await notify(home, source, gated ? 'needs-open' : 'resumed-background', {thread, surface, event: record.ended})
      return true
    } catch (error) {
      failure = error
    }
  }
  if (gated) {
    // Nobody can approve in a background server: queue it for the user.
    if (input) await usingCodex(binaries(surface), codex => queue(codex, home, thread, clientId, input))
    await update({run: undefined, waiting: {thread, surface, expect: input ? note : run.followup}})
    await notify(home, source, 'needs-open', {thread, surface, event: record.ended})
    return true
  }
  if (failure.message === 'app-server-profile') {
    await rm(pendingFile, {force: true})
    await notify(home, source, 'app-server-profile', {event: record.ended})
    return true
  }
  const failures = (run.failures || 0) + 1
  await update({run: {...run, triedAt: now(), failures}})
  if (failures === 3) await notify(home, source, 'app-server-failed', {thread, surface, event: record.ended})
  return failures === 3
}

async function xingchiSourceChanged(home, record) {
  const file = await findRollout(home, record.id)
  if (!file) return true
  const tail = await readTail(file)
  if (!tail.endsWith('\n')) return false
  const event = terminalEvent(tail)
  return !event || event.turn !== record.turn || event.ended !== record.ended || digest(JSON.stringify(event.error)) !== record.nativeError
}

async function watchRun(home, folder, record, thread, tools) {
  const source = record.id
  const {run, waiting} = record
  const finish = async () => {
    await rm(path.join(folder, 'pending.json'), {force: true})
    return true
  }
  const progress = await threadProgress(home, thread, source, waiting?.expect ?? run?.followup)
  if (progress.gone) {
    await clearNotice(home, source)
    return finish()
  }
  const expired = tools.now() - record.ended > pendingAge
  if (waiting && progress.delivered) {
    await clearNotice(home, source, ['needs-open', ...(waiting.shown ? [] : ['forwarded']), 'resume-unconfirmed'])
    return finish()
  }
  if (!progress.delivered && (waiting || expired)) {
    // Given up once the user has carried on in the original thread, or long
    // after: a message still queued must not redo the work then.
    if (tools.now() - (waiting?.failedAt || run?.triedAt || 0) < 10 * 60_000) return false
    if (!expired && !(record.xingchi ? await xingchiSourceChanged(home, record) : await sourceMovedOn(home, source, record.turn))) return false
    const saved = path.join(folder, 'successor.json')
    const successor = await readJson(saved)
    try {
      await usingCodex(tools.binaries((waiting || run).surface),
        codex => (tools.withdraw || withdrawHandoff)(codex, home, thread, source))
    } catch {
      // Try again later rather than start a server every few seconds.
      await writeAtomic(path.join(folder, 'pending.json'), JSON.stringify({...record,
        ...(waiting ? {waiting: {...waiting, failedAt: tools.now()}} : {run: {...run, triedAt: tools.now()}})}))
      return false
    }
    if (successor && !successor.forwarded) await writeAtomic(saved, JSON.stringify({...successor, cancelled: true}))
    await clearNotice(home, source, ['needs-open', 'forwarded', 'resume-unconfirmed'])
    return finish()
  }
  if (expired) return finish()
  if (!progress.delivered) {
    // A forwarded message no Codex has loaded yet. Handoffs are retried by transfer.
    return Boolean(run.followup) && !await writerHeld(home, thread) && continueRun(home, folder, record, thread, tools)
  }
  if (progress.takenOver) {
    await clearNotice(home, source, ['needs-open', 'forwarded', 'resumed-background'])
    return finish()
  }
  // Nobody can press Esc on our own standalone server, so an abort of a turn it
  // ran is that server shutting down.
  if (!progress.open && !(progress.aborted && run.turns?.includes(progress.turn))) {
    await finish()
    // A limit hit again is handed on by its own job.
    if (progress.aborted || progress.limited) {
      await clearNotice(home, source, ['needs-open', 'forwarded', 'resumed-background'])
      return true
    }
    const notice = (await readNotices(home)).find(item => item.source === source && !item.kind)
    await clearNotice(home, source, ['needs-open', 'forwarded', 'resume-unconfirmed', 'app-server-failed'])
    if (notice?.thread === thread && (notice.status === 'resumed-background' ||
        (notice.status === 'forwarded' && run.turns?.length))) {
      await notify(home, source, 'resumed-background',
        {thread, surface: run.surface, done: progress.failed ? 'failed' : true, event: record.ended})
      // Show the finished work once; the writer is free by now.
      if (tools.deliveryMode !== 'background' && run.surface === 'desktop' &&
          !progress.failed && tools.now() - progress.endedAt < 30 * 60_000) {
        await (tools.open || openDesktopThread)(thread).catch(() => {})
      }
    }
    return true
  }
  if (await writerHeld(home, thread)) return false
  return continueRun(home, folder, record, thread, tools)
}

// Background turns keep their pending record until Codex finishes them. A later
// host continues one that a restart cut off, and notes threads still waiting
// for the user.
export async function watchRuns(home, providers, options = {}) {
  const tools = {active: () => true, stopped: async () => false, binaries: codexBinaries, now: Date.now, ...options}
  const root = path.join(home, 'pirten-handoff')
  if (!existsSync(root)) return false
  let changed = false
  for (const name of await readdir(root)) {
    const match = /^([a-f0-9-]{36})\.[a-f0-9]{24}$/.exec(name)
    if (!match) continue
    const folder = path.join(root, name)
    // Finished handoffs keep their folder; only pending ones are read.
    if (!existsSync(path.join(folder, 'pending.json'))) continue
    const record = await readJson(path.join(folder, 'pending.json'))
    const thread = record?.run?.thread || record?.waiting?.thread
    if (record?.id !== match[1] || record.direct || Boolean(record.xingchi) !== Boolean(options.xingchi) || record.preemptive ||
        !threadId.test(thread) || !providers.has(record.provider) ||
        !tools.active(record.provider, record) || delivering.has(folder)) continue
    try {
      if (await watchRun(home, folder, record, thread, tools)) changed = true
    } catch {
      console.warn('[pirten-handoff]', match[1].slice(0, 8), 'watch-failed')
    }
  }
  return options.xingchi ? changed : await settleChildNotices(home) || changed
}

async function childRecords(home, root) {
  const folder = path.join(home, 'pirten-handoff', 'children')
  let names
  try { names = await readdir(folder) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const records = await Promise.all(names.filter(name => /^[a-f0-9-]{36}\.json$/i.test(name))
    .map(name => readJson(path.join(folder, name))))
  return records.filter(record => record?.root === root)
}

const notifiedAt = record => record.notified || record.attempt?.notified || 0

// The thread that a root's latest sub-agent notice was queued on.
export async function childThread(home, root) {
  const latest = (await childRecords(home, root)).sort((a, b) => notifiedAt(b) - notifiedAt(a))[0]
  const thread = latest?.thread || latest?.attempt?.thread
  return threadId.test(thread) ? thread : undefined
}

const childClosed = new Set(['delivered', 'cancelled', 'cancelling', 'withdrawn', 'parent-handled', 'missing',
  'unsupported-surface', 'subagent-early-limit', 'subagent-loop-guard'])

// A queued record stays 'queued' after its job ends; the history shows delivery.
async function childSettled(home, record) {
  if (childClosed.has(record.status)) return true
  const thread = record.thread || record.attempt?.thread
  if (record.status !== 'queued' || !threadId.test(thread)) return false
  const file = await findRollout(home, thread)
  if (!file) return false
  return unchanged(file, 'child\n' + record.child + notifiedAt(record), async () => {
    let received = false
    await rolloutRecords(file, ({type, timestamp, payload: p}) => {
      if (type !== 'response_item' || p.type !== 'message' || p.role !== 'user') return
      const text = userText(p)
      // An earlier notice for the same child does not prove this one arrived.
      if (childNotice.test(text) && text.includes(record.child) && !(Date.parse(timestamp) < notifiedAt(record))) received = true
    })
    return received
  })
}

async function settleChildNotices(home) {
  let changed = false
  for (const notice of await readNotices(home)) {
    if (notice.kind !== 'child' || !['subagent-queued', 'subagent-interrupted'].includes(notice.status)) continue
    const records = await childRecords(home, notice.source)
    if (!records.length) continue
    const settled = await Promise.all(records.map(record => childSettled(home, record)))
    if (!settled.every(Boolean)) continue
    await clearNotice(home, notice.source, undefined, 'child')
    changed = true
  }
  return changed
}
