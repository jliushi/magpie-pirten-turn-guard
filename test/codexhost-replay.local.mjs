// Explicit opt-in. Reconstruct the actual end of a failed turn, never call the
// Host or alter usage, rollouts, real lock files or a project working directory.
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { candidate, desktopOrigins, findRollout, readHandoff } from '../handoff.mjs'
import { magpieConfigDir } from '../config.mjs'

test('local CodexHost limit failures qualify only at the failed turn', async t => {
  const home = process.env.CODEX_HOME || path.join(os.homedir(),'.codex')
  const usage = path.join(magpieConfigDir(),'usage.jsonl')
  const history = createInterface({input:createReadStream(usage),crlfDelay:Infinity})
  let hits = 0, resumed = 0, compact = 0, foreign = 0, orca = 0, desktop = 0
  for await (const line of history) {
    if (!line.includes('上限') && !line.includes('不支持上下文压缩')) continue
    const r = JSON.parse(line)
    const refusal = r.kind === 'compact' && r.err?.includes('本站不支持上下文压缩，请直接新开一个会话继续')
    if (r.provider !== 'pirten' || r.agent !== 'codex' || r.status !== 400 ||
        r.ep !== '/backend-api/codex/responses' ||
        (!refusal && (r.kind || !/(?:(?:80|100|130)\s*轮|(?:95|100|140)\s*次(?:调用)?|(?:250|400)\s*K|1\s*M)\s*上限/i.test(r.err)))) continue
    const ended = Date.parse(r.t)+r.ms
    const request = candidate(r,ended,'pirten','codexhost')
    assert.ok(request,'unrecognized usage event')
    let file = await findRollout(home,r.session).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    // A successful handoff can move its source out of sessions. Only replay
    // our receipted sources, never pass an archived path to the live watcher.
    if (!file) {
      const receipt = await readFile(path.join(home,'pirten-handoff',r.session,'launch.lock'),'utf8')
        .then(JSON.parse).catch(()=>null)
      if (!receipt?.reader || !receipt?.digest) continue
      const archived = path.join(home,'archived_sessions')
      const name = (await readdir(archived).catch(()=>[]))
        .find(n=>n.startsWith('rollout-') && n.endsWith('-'+r.session+'.jsonl'))
      if (name) file = path.join(archived,name)
    }
    if (!file) continue
    const lines = (await readFile(file,'utf8')).split('\n')
    const end = lines.findIndex(line => {
      if (!line.includes('task_complete')) return false
      const record = JSON.parse(line)
      return record.type === 'event_msg' && record.payload.type === 'task_complete' &&
        record.payload.error && Math.abs(Date.parse(record.timestamp)-ended) < 1000
    })
    assert.ok(end >= 0,'no nearby failure')
    const dir = await mkdtemp(path.join(os.tmpdir(),'pirten-replay-'))
    try {
      const snapshot = path.join(dir,'snapshot.jsonl')
      await writeFile(snapshot, lines.slice(0,end+1).join('\n')+'\n', {mode:0o600})
      const matched = await readHandoff(home,snapshot,request)
      const live = candidate(r,ended,'pirten','codexhost',true,{extended:true})
      assert.ok(live,'live guard omitted the gateway event')
      const actual = await readHandoff(home,snapshot,{...live,desktop:true})
      const meta = JSON.parse(lines.find(line=>line.trim()))
      assert.equal(meta.type,'session_meta')
      assert.equal(meta.payload.id,r.session)
      // A background Codex compact request can reuse a Belay session ID.
      // It must not be replayed in CodexHost or the desktop app.
      if (meta.payload.originator === 'belay') {
        assert.equal(matched,undefined,'Belay activity treated as a Host turn')
        assert.equal(actual,undefined,'Belay activity crossed Mac clients')
        foreign++
        continue
      }
      if (meta.payload.originator==='orca_desktop') {
        assert.equal(matched,undefined,'Orca routed to CodexHost')
        assert.equal(actual,undefined,'Orca routed to desktop')
        const result=await readHandoff(home,snapshot,{...live,desktop:true,orca:true})
        assert.equal(result?.surface,'orca')
        assert.equal(result.turn.turn_id,JSON.parse(lines[end]).payload.turn_id)
        assert.ok(result.brief.user.length)
        orca++
        continue
      }
      if (desktopOrigins.has(meta.payload.originator)) {
        assert.equal(matched,undefined,'Desktop routed to CodexHost')
        assert.equal(actual?.surface,'desktop')
        assert.equal(actual.turn.turn_id,JSON.parse(lines[end]).payload.turn_id)
        assert.ok(actual.brief.user.length)
        desktop++
        continue
      }
      assert.equal(meta.payload.originator,'codexhost_identity_reader')
      assert.ok(matched && matched.brief.user.length)
      assert.ok(actual?.brief.user.length)
      assert.equal(actual.turn.turn_id,matched.turn.turn_id)
      assert.equal(matched.turn.turn_id,JSON.parse(lines[end]).payload.turn_id)
      assert.equal(matched.turn.model,r.req)
      assert.ok(!JSON.stringify(matched.brief).includes('pirten_ref:v'))
      if (refusal) {
        assert.equal(request.kind,'compact')
        compact++
      }
      if (lines.slice(end+1).some(line=>line.includes('"type":"task_started"'))) {
        assert.ok(!await readHandoff(home,file,request),'old error replayed after new activity')
        assert.ok(!await readHandoff(home,file,{...live,desktop:true}),'live guard replayed an old error')
        resumed++
      }
      hits++
    } finally {
      await rm(dir,{recursive:true,force:true})
    }
  }
  t.diagnostic('matched failures: '+hits+' / compression refusals: '+compact+' / suppressed after further activity: '+resumed+' / excluded Belay: '+foreign+' / Orca only: '+orca+' / Desktop only: '+desktop)
  assert.ok(hits > 0,'no real CodexHost limit errors available')
})
