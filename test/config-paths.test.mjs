import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { magpieConfigDir } from '../config.mjs'

test('magpieConfigDir respects XDG_CONFIG_HOME and falls back to ~/.config', () => {
  assert.equal(magpieConfigDir('/home/tester', { XDG_CONFIG_HOME: '/xdg/config' }), path.join('/xdg/config', 'magpie'))
  assert.equal(magpieConfigDir('/home/tester', {}), path.join('/home/tester', '.config', 'magpie'))
})
