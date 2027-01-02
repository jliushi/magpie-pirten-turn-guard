import {existsSync} from 'node:fs'
import {lstat, mkdir, readFile, readdir, unlink, writeFile} from 'node:fs/promises'
import path from 'node:path'
import {createDesktop} from './desktop.mjs'
import {archiveDirectory as directory, digest, handoffFolder} from './handoff.mjs'
import {findDesktopCodex, threadId, writerHeld} from './successor.mjs'
import {archiveRow} from './threads.mjs'

// One short-lived record per new receiving thread. No transcript, prompt,
// credential or command line. Never enumerate old handoffs to opt them in.
const deadline = 20 * 60_000
const maxAge = 7 * 24 * 60 * 60_000
const hash = /^[a-f0-9]{64}$/
function valid(t, reader) {
  return t?.surface === 'desktop' && threadId.test(t.source) && threadId.test(reader) && t.reader === reader &&
    t.source !== reader && typeof t.sourceTurn === 'string' && t.sourceTurn && t.key === digest(t.sourceTurn).slice(0, 24) &&
    (t.desktop?.kind === 'xingchi' ? t.provider !== 'magpie' && t.desktop.modelProvider === t.provider : ['magpie', 'openai'].includes(t.desktop?.modelProvider)) &&
    hash.test(t.desktop.briefDigest) && hash.test(t.promptDigest) &&
    Number.isSafeInteger(t.at) && Number.isSafeInteger(t.sourceBytes) && t.sourceBytes > 0 &&
    Array.isArray(t.runningCommands) && t.runningCommands.every(id => /^\d+$/.test(id))
}

export async function queueDesktopArchive(home, ticket) {
  const job = {...ticket, at: Date.now()}
  if (!valid(job, job.reader)) return
  await mkdir(directory(home), {recursive: true, mode: 0o700})
  await writeFile(path.join(directory(home), job.reader + '.json'), JSON.stringify(job), {flag:'wx',mode:0o600})
}

async function json(file) {
  const info = await lstat(file)
  if (!info.isFile() || info.size > 32768) throw new Error('archive-record')
  return JSON.parse(await readFile(file, 'utf8'))
}

// Run outside the gateway request and the delivery loop. On Windows a lock
// file can outlive its owner, so check whether it is actually held. A busy
// source never starts a second server and survives a plugin restart.
export async function pollDesktopArchives(home, {active, cleanup, stopped, direct = false, locked = id => writerHeld(home, id),
    find = findDesktopCodex, lookup = archiveRow, server, report = () => {}}) {
  const dir = directory(home)
  if (!existsSync(dir)) return
  for (const name of await readdir(dir)) {
    const reader = name.slice(0, -5)
    if (!name.endsWith('.json') || !threadId.test(reader)) continue
    const file = path.join(dir, name)
    const forget = () => unlink(file).catch(error => {
      if (error.code !== 'ENOENT' && existsSync(file)) throw error
    })
    try {
      const job = await json(file)
      if ((job?.desktop?.kind === 'xingchi') !== direct) continue
      const enabled = () => active(job) && Date.now() - job.at <= maxAge
      if (!valid(job, reader) || !enabled() || await stopped()) { await forget(); continue }
      const folder = handoffFolder(home, job.source, job.key)
      const next = await json(path.join(folder, 'successor.json'))
      if (next.thread !== reader || next.turn !== job.sourceTurn || !next.submitted || next.cancelled ||
          next.forwarded || next.initializing || existsSync(path.join(folder, 'superseded'))) {
        await forget()
        continue
      }
      const receipt = await json(path.join(folder, 'launch.lock'))
      if (!receipt?.reader) {
        // The lock still contains the delivery PID. Recover even if the host
        // restarted between the final usage event and the delayed cleanup.
        if (Date.now() - job.at > deadline) await forget()
        else cleanup(reader)
        continue
      }
      if (receipt.reader !== reader || receipt.digest !== job.desktop.briefDigest || !receipt.readerTurn ||
          !Number.isSafeInteger(receipt.verifiedAt) || receipt.verifiedAt < job.at || receipt.verifiedAt - job.at > deadline ||
          receipt.promptDigest !== job.promptDigest) { await forget(); continue }
      if (await locked(job.source)) continue
      const codex = await find()
      if (!codex) continue
      const desktop = createDesktop(home, {codex, locked, lookup, server})
      const result = await desktop.archive({...job, archive: true, readerTurn: receipt.readerTurn,
        async claimArchive() {
          if (!enabled() || await stopped()) return false
          // Two Windows handles can both mark a file for deletion. Exclusive
          // creation elects one host and prevents replay after an ambiguous RPC.
          await writeFile(path.join(folder, 'archive.claim'), reader, {flag:'wx',mode:0o600})
          return true
        }}, enabled)
      await forget()
      report(job.source, result)
    } catch (error) {
      if (error.code === 'ENOENT') await forget()
      else if (!(error instanceof SyntaxError)) throw error
    }
  }
}
