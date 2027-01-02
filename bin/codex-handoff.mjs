#!/usr/bin/env bun
import os from 'node:os'
import path from 'node:path'
import { rm } from 'node:fs/promises'
import { configuredXingchi, createNativeGuard } from '../codex-watcher.mjs'
import { readNotices } from '../runtime.mjs'
import { isStopped } from '../stop.mjs'

const help = '用法  bun bin/codex-handoff.mjs [--check] [--window | --queue] [--archive] [--resume]'
const args = new Set(process.argv.slice(2))
const known = new Set(['--check', '--window', '--queue', '--archive', '--resume', '--help', '-h'])
if (args.has('--help') || args.has('-h')) {
  console.log(help)
  process.exit(0)
}
if (typeof Bun === 'undefined' || [...args].some(arg => !known.has(arg)) || (args.has('--window') && args.has('--queue'))) {
  console.error(help)
  process.exit(2)
}
const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const messages = {
  off: '星驰守护已关闭。',
  waiting: '正在等待 Codex 创建本地会话。',
  listening: '正在监听 Codex 的星驰直连会话。按 Ctrl+C 退出。',
  missing: '请在 Codex 的 config.toml 里配置星驰直连供应商。',
  blocked: '检测到星驰历史校验或账号限制。检查直连设置后，可用 --resume 恢复。',
  unavailable: '暂时无法读取 Codex 配置或会话索引，正在重试。'
}
if (args.has('--check')) {
  try {
    const count = configuredXingchi(home).size
    const blocked = await isStopped(home, 0, true)
    console.log('星驰直连配置数', count)
    console.log(blocked ? messages.blocked : count ? '本地配置检查通过。' : messages.missing)
    if (blocked || !count) process.exitCode = 1
  } catch {
    console.error('无法解析 config.toml，请检查配置和 Bun 版本。')
    process.exitCode = 1
  }
} else {
  const settings = {enabled: true, providers: [], xingchiEnabled: true, delaySeconds: 3,
    deliveryMode: args.has('--queue') ? 'background' : args.has('--window') ? 'window' : 'auto',
    archiveOriginal: args.has('--archive')}
  if (args.has('--resume')) {
    settings.xingchiSince = Date.now()
    await rm(path.join(home, 'pirten-handoff', 'xingchi-stopped.json'), {force: true})
  }
  const guard = createNativeGuard(home, {
    standalone: true,
    options: () => settings,
    status: state => console.log(messages[state]),
    report(id, outcome) {
      console.log('星驰', id.slice(0, 8), outcome)
      if (outcome === 'needs-open') {
        void readNotices(home).then(list => {
          const next = list.find(item => item.source === id && item.status === 'needs-open')
          if (next) console.log('codex resume ' + next.thread)
        }).catch(() => console.error('无法读取接续会话编号。'))
      }
    }
  })
  guard.start().ref()
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void guard.close() })
}
