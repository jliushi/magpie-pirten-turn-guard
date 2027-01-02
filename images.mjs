import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, renameSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { lstat, readdir, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const types = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'tiff', 'heic', 'heif', 'svg'])
const fileName = /^[a-f0-9]{32}\.[a-z]{2,5}$/
const cache = home => path.join(home, 'pirten-handoff', 'input-images')
const maxIdle = 24 * 60 * 60_000

// A provider retry or a later turn can contain the same image again.
export function saveImage(directory, url, refresh = false) {
  if (typeof url !== 'string') return
  const header = /^data:image\/([a-z0-9.+-]+);base64,/i.exec(url)
  if (!header) return
  const type = header[1].toLowerCase().split('+')[0]
  const extension = types.has(type) ? type : 'img'
  const name = createHash('sha256').update(url).digest('hex').slice(0, 32) + '.' + extension
  const file = path.resolve(directory, name)
  const existing = lstatSync(file, {throwIfNoEntry: false})
  if (existing?.isFile() && existing.size) {
    if (refresh && Date.now() - existing.mtimeMs > 60_000) utimesSync(file, new Date(), new Date())
    return file
  }
  const data = url.slice(header[0].length).replace(/\s/g, '')
  if (!data || data.length % 4 === 1 || !/^[a-z0-9+/]+={0,2}$/i.test(data)) return
  const bytes = Buffer.from(data, 'base64')
  if (!bytes.length) return
  mkdirSync(directory, {recursive: true, mode: 0o700})
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, bytes, {flag: 'wx', mode: 0o600})
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    throw error
  }
  return file
}

export function imageText(url, home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  try {
    const file = saveImage(cache(home), url, true)
    if (file) return '[图片本地路径] ' + file
  } catch { /* Do not fall back to sending image data to a text-only model. */ }
  return '[图片未能保存到本机]'
}

// Bun can write files before routing. For a group the actual provider is
// unknown here, so hand the path to the request-local middleware instead.
export function prepareImagePaths(body, ctx, home, providers) {
  if (ctx.options?.imagesAsPaths !== true || !providers.size || !Array.isArray(body?.input)) return
  if (ctx.origin && !['local', 'magpie-key'].includes(ctx.origin)) return
  if (!['codex', 'pirten_guard'].includes(ctx.agent) && !(ctx.agent === 'belay' && ctx.options.belay === true)) return
  const model = ctx.model || body.model || ''
  const route = model.includes('/') ? model.split('/')[0] : ''
  const direct = route && route !== 'group'
  if (direct && !providers.has(route)) return
  let changed = false
  for (const item of body.input) {
    const parts = item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output'
      ? item.output : item?.content
    if (!Array.isArray(parts)) continue
    for (const [i, part] of parts.entries()) {
      if (part?.type !== 'input_image') continue
      const text = imageText(part.image_url, home)
      parts[i] = direct ? {type: 'input_text', text} : {...part, pirtenLocalImage: text}
      changed = true
    }
  }
  if (changed) return body
}

export function isImagePath(home, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !fileName.test(path.basename(file))) return false
  const parts = path.relative(path.join(home, 'pirten-handoff'), file).split(path.sep)
  return parts.length === 3 && /^[a-f0-9-]{36}(?:\.[a-f0-9]{24})?$/i.test(parts[0]) && parts[1] === 'images'
}

export async function expireInputImages(home, now) {
  const directory = cache(home)
  let entries
  try {
    if (!(await lstat(directory)).isDirectory()) return
    entries = await readdir(directory, {withFileTypes: true})
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (!entry.isFile() || !fileName.test(entry.name)) continue
    const file = path.join(directory, entry.name)
    try {
      if (now - (await lstat(file)).mtimeMs >= maxIdle) await unlink(file)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}
