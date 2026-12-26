import { existsSync } from 'node:fs'
import { mkdir, stat, writeFile, unlink } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { branchPrompt, findRollout, isModelRoute, promptFor, readHandoff } from './handoff.mjs'

const helper = fileURLToPath(new URL('./same_tab.py', import.meta.url))
const python = path.join(process.env.SystemRoot || 'C:\\Windows', 'py.exe')

const runGit = promisify(execFile)

async function currentBranch(cwd) {
  try {
    const { stdout } = await runGit('git', ['--no-optional-locks', '-C', cwd, 'branch', '--show-current'],
      { windowsHide: true, timeout: 2000, maxBuffer: 4096, encoding: 'utf8' })
    return stdout.trim() || undefined
  } catch {
    // Git may be unavailable, or the original working directory may not be a repository.
    return undefined
  }
}

function helperArgs(turn, brief, file, askBranch) {
  const args = ['-3', '-I', '-B', helper, file, turn.model, promptFor(brief.source, file)]
  if (askBranch === true) args.push(branchPrompt)
  return args
}

export function terminalArgs(turn, brief, file, codex, askBranch = false) {
  const { cwd, source } = brief
  const sandbox = turn.sandbox_policy?.type
  const args = ['-w', '0', 'new-tab', '--title', 'Pirten百轮守护', '-d', cwd,
    ...(askBranch === true ? [python, ...helperArgs(turn, brief, file, true)] : []),
    ...codex, '-C', cwd,
    '-m', turn.model, '-c', 'model_provider=magpie']
  if (!isModelRoute(turn.model) || !path.isAbsolute(cwd) ||
      !['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox) ||
      !['never', 'on-request'].includes(turn.approval_policy)) throw new Error('unsupported-profile')
  // Keep CLI defaults for unrestricted sessions. Never elevate a more restricted session.
  if (sandbox !== 'danger-full-access') args.push('-s', sandbox)
  if (turn.approval_policy === 'on-request') args.push('-a', 'on-request')
  if (/^[a-z-]+$/.test(turn.effort || '')) args.push('-c', 'model_reasoning_effort=' + turn.effort)
  if (askBranch !== true) args.push(promptFor(source, file))
  // Windows Terminal treats semicolons as command separators even inside arguments.
  if (args.some(arg => /[;\r\n\0]/.test(arg))) throw new Error('unsupported-path')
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
}

export function openTerminal(turn, brief, file, askBranch = false) {
  const wt = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe')
  const codex = findCodex()
  if (!codex || !existsSync(wt)) throw new Error('cli-missing')
  // Fall back to a direct handoff if the optional queue helper is unavailable.
  const args = terminalArgs(turn, brief, file, codex, askBranch === true && existsSync(python))
  return new Promise((resolve, reject) => {
    const child = spawn(wt, args, { stdio: 'ignore', windowsHide: true, shell: false })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('terminal-exit')))
  })
}

function switchTab(turn, brief, saved, askBranch) {
  if (!existsSync(python)) return Promise.resolve(11)
  const args = helperArgs(turn, brief, saved, askBranch)
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { stdio: 'ignore', windowsHide: true, shell: false })
    child.once('error', reject)
    child.once('exit', resolve)
  })
}

export async function launchHandoff(turn, brief, file, options = {}, same = switchTab, separate = openTerminal) {
  const askBranch = options.askBranch === true
  if (options.tabMode !== 'new') {
    const code = await same(turn, brief, file, askBranch)
    if (code === 0) return 'same-tab'
    // A closed terminal and a temporarily unavailable one look alike.
    // Only an explicit new-tab preference permits opening another window.
    if (code === 10 || code === 11) return 'busy'
    throw new Error('same-tab-incomplete')
  }
  await separate(turn, brief, file, askBranch)
  return 'new-tab'
}

export async function transfer(home, request, launch = launchHandoff) {
  const file = await findRollout(home, request.id)
  if (!file) return 'missing'
  const result = await readHandoff(home, file, request)
  if (!result) return 'skipped'
  const { turn, brief, version } = result
  if (!(await stat(brief.cwd)).isDirectory()) return 'missing-directory'
  const folder = path.join(home, 'pirten-handoff', brief.source)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const saved = path.join(folder, 'brief.json')
  const lock = path.join(folder, 'launch.lock')
  try {
    await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code === 'EEXIST') return 'duplicate'
    throw error
  }
  try {
    brief.gitBranch = await currentBranch(brief.cwd)
    await writeFile(saved, JSON.stringify(brief, null, 2), { mode: 0o600 })
    const current = await stat(file)
    if (current.size !== version.size || current.mtimeMs !== version.mtimeMs) {
      await unlink(lock)
      return 'continued'
    }
    const status = await launch(turn, brief, saved, { tabMode: request.tabMode, askBranch: request.askBranch === true })
    if (status === 'busy') await unlink(lock)
    return status ?? 'launched'
  } catch (error) {
    await unlink(lock)
    throw error
  }
}
