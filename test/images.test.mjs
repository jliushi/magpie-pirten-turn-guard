import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { prepareImagePaths, expireInputImages } from '../images.mjs'
import { selectedProviders } from '../handoff.mjs'
import { onRequest, onProvider } from '../privacy.middleware.mjs'

const url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cq9sAAAAASUVORK5CYII='
const image = {type:'input_image', image_url:url, detail:'high'}
const input = [
  {role:'user', content:[{type:'input_text', text:'第一张'}, image]},
  {type:'function_call_output', output:[image]},
  {type:'custom_tool_call_output', output:[{type:'input_image', image_url:'data:image/jpeg;base64,AQID'}]}
]
const body = () => ({input:structuredClone(input), tools:[], stream:true})
const ctx = {agent:'codex', protocol:'responses', origin:'local', model:'pirten/model',
  options:{providers:['pirten'], imagesAsPaths:true, enabled:false, protectTools:false, protectSubagents:false}}
const prepare = (home, data, context=ctx) => prepareImagePaths(data, context, home, selectedProviders(context.options))

async function temp(t) {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pirten-images-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  return home
}

test('ordinary messages and tool images become reusable local files even with handoff off', async t => {
  const home = await temp(t)
  const request = prepare(home, body())
  assert.deepEqual(request.input[0].content[0], input[0].content[0])
  assert.doesNotMatch(JSON.stringify(request), /input_image|image_url|base64|pirtenLocalImage/)
  const part = request.input[0].content[1]
  assert.equal(part.type, 'input_text')
  assert.deepEqual(request.input[1].output[0], part)
  const file = part.text.slice('[图片本地路径] '.length)
  assert.ok(path.isAbsolute(file))
  assert.deepEqual(await readFile(file), Buffer.from(url.split(',')[1], 'base64'))
  assert.deepEqual(prepare(home, body()), request)
  assert.equal(prepare(home, request), undefined)
  assert.equal((await readdir(path.dirname(file))).length, 2)
  await expireInputImages(home, Date.now() + 86_401_000)
  assert.deepEqual(await readdir(path.dirname(file)), [])
})

test('group routes remove annotations before routing and change only selected provider attempts', async t => {
  const home = await temp(t)
  const grouped = {...ctx, model:'group/shared', state:{}}
  const prepared = prepare(home, body(), grouped)
  const routed = onRequest(prepared, grouped)
  assert.deepEqual(routed, body())
  const untouched = structuredClone(routed)
  assert.equal(onProvider(untouched, {...grouped, provider:{id:'elsewhere'}}), undefined)
  assert.deepEqual(untouched, body())
  for (let i = 0; i < 2; i++) {
    const result = onProvider(structuredClone(routed), {...grouped, provider:{id:'pirten'}})
    assert.deepEqual(result, prepare(home, body()))
  }
})

test('disabled, unselected and remote clients leave no files or request changes', async t => {
  const home = await temp(t)
  for (const patch of [{options:{}}, {options:{...ctx.options,imagesAsPaths:false}},
    {options:{...ctx.options,providers:[]}}, {model:'another/model'}, {agent:'other'}, {origin:'remote'}]) {
    const data = body()
    assert.equal(prepare(home, data, {...ctx, ...patch}), undefined)
    assert.deepEqual(data, body())
  }
  assert.deepEqual(await readdir(home), [])
})
