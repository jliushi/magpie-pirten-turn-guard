import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { installedPlugin } from './config.mjs'
import { selectedProviders } from './handoff.mjs'
import { finishReviews, reviewScanner } from './review.mjs'
import { isStopped } from './stop.mjs'

let scan, current, stopped = false
const cache = {keepOpen: true}

async function settings({home, config, folder, since}) {
  if (stopped) return
  const {plugins} = JSON.parse((await readFile(config, 'utf8')).replace(/^\uFEFF/, ''))
  const plugin = installedPlugin(plugins, folder)
  const options = plugin?.options
  if (plugin?.disabled || plugin?.off || options?.idleReview !== true ||
      !Number.isSafeInteger(since) || since <= 0 || options.reviewSince !== since) return
  const paused = options.stopOnRejection !== false && await isStopped(home, options.resumeAfterStop)
  return {reviewSince: since, providers: paused ? [] : [...selectedProviders(options)].sort(),
    reviewRepo: String(options.reviewRepo || '').trim()}
}

self.onmessage = async ({data}) => {
  if (data.stop) {
    stopped = true
    await current?.catch(() => {})
    await cache.reader?.close()
    await finishReviews()
    // Bun releases the worker when the last message listener is removed.
    self.onmessage = null
    return
  }
  try {
    const options = await settings(data)
    if (!options) return self.postMessage({stopped: true})
    scan ||= reviewScanner(data.home, data.usage, {cache})
    current = scan(options, data.commands, async () => isDeepStrictEqual(options, await settings(data)))
    await current
    self.postMessage({available: data.commands.length > 0})
  } catch {
    self.postMessage({available: 'unavailable'})
  }
}
