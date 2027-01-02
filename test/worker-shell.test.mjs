import assert from 'node:assert/strict'
import test from 'node:test'
import { Sessions } from '../worker-session.mjs'

test('worker commands exclude inherited Windows proxies without overwriting user exclusions', async () => {
  const exclude = ['INTERNAL_*', 'HTTPS_PROXY']
  const config = {shell_environment_policy:{exclude, set:{KEEP:'yes'}}}
  const pool = new Sessions({call:async method => {
    assert.equal(method, 'config/read')
    return {config}
  }})
  for (const write of [false,true]) {
    const options = await pool.settings({cwd:process.cwd(), model:'pirten/model', write})
    assert.equal(options.permissions,write ? ':workspace' : ':read-only')
    const actual = options.config['shell_environment_policy.exclude']
    if (process.platform === 'win32') {
      assert.deepEqual(new Set(actual), new Set([...exclude,
        'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy']))
      assert.equal(actual.length,new Set(actual).size)
    } else assert.equal(actual,undefined)
    assert.equal(options.config['shell_environment_policy.set'],undefined)
    assert.deepEqual(exclude,['INTERNAL_*','HTTPS_PROXY'])
  }
})
