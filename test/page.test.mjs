import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const read = file => readFile(new URL(file, root), 'utf8')

test('the desktop sidebar can still load either cached entry after a plugin upgrade', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.magpie.page.file, 'page/index.html')
  const html = await read(pkg.magpie.page.file)
  // Magpie retains the parsed sidebar URL while resolving files from the live package.
  for (const entry of ['page/index.html', 'page/providers.html']) {
    assert.ok(pkg.files.includes(entry), entry)
    assert.equal(await read(entry), html, entry)
  }
  const resources = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1])
  assert.ok(resources.includes('_magpie/bridge.js'))
  for (const resource of resources) {
    if (resource === '_magpie/bridge.js') continue
    const file = 'page/' + resource
    assert.ok(pkg.files.includes(file), file)
    assert.ok((await read(file)).trim(), file)
  }
})
