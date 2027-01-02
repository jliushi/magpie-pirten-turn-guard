// Only use Magpie's plugin commands. Leave the original package and its settings in place.
import { execFileSync } from 'node:child_process'
import { access, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { constants, writeFileSync, renameSync, rmSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { followChannel, followId } from './codexhost.mjs'
import { macCodex } from './desktop.mjs'
import { findCodex } from './mac-terminal.mjs'

const magpie = '/Applications/magpie.app/Contents/MacOS/magpie'
const original = 'github:jliushi/magpie-pirten-turn-guard'
const local = path.join(homedir(), '.local/share/magpie-pirten-codexhost')
const source = fileURLToPath(new URL('.', import.meta.url))
const restoring = process.argv[2] === '--restore'
const following = process.argv[2] === '--follow'

function plugin(...args) {
  try {
    return execFileSync(magpie, ['plugin', ...args], {
      stdio:['ignore','pipe','pipe'], timeout:45000, encoding:'utf8'
    })
  } catch {
    throw new Error('Magpie 插件命令失败，请检查 Magpie 日志。操作为 ' + args[0])
  }
}

function list() {
  const data = JSON.parse(plugin('list','--json'))
  return { ...data, plugins: data.plugins || [] }
}

// Only replace byte-for-byte, unmodified Mac builds. Keep custom
// installations untouched. Each rename is atomic, with the manifest last.
const knownBuilds = new Set([
  '42444f06ee5c42c918e30f94bd54f6d908fdbf590e4fc5c6146c3ba910b77239',
  '33a6ab6b3b937c48403193a88139327db9d7a6fc53bc3825e34a2498c712c797',
  'd0ba2f076fcc90d5e8dded97690cf21bfc44a3e076441ad944924285d1d7cc9a',
  'd0951f61199eb3e4c53c338a244f2999fb2f5bbbf35da89bc6a637e4460b310b',
  'b46584d6f11d6b60bbeb4349a51e9207f82041b5ce1995318af817c9420a841d',
  'b22f3f0c275856e28add014040ab9a4dd5a8386603abe511bdf677286353c43e',
  '0a528c87a5be45f453b982f6a82c8dd7b5d5f5aa16e1cfc520d90baed2ea5185',
  '6cbd89a2af84833286154b298e12456b46e33433b87763a34ce80d29f7a7da49',
  '5bb80a44e1eb11daa6d2a807b79beea2a2a4b164af333bab96afca81e74b0f45',
  '95fffb6380547ae3d042059c11703a6c2520d6536ee6700d23069bade5f68e04',
  '924899edc5ffcec74110c957a0f6a2bf65b6e56da4bd8be27075cff45cc5f87f',
  '28d254b515e65ce4c862f8e0b67f7d3b36e1cbce8b9c1ca29fcf7ce4a0da0dc6',
  '49ff822146303efcc3a378f517f4b569cafdc526c30e488f64dc55fa1b00949b',
  'be06f3d42a1eb0c7b3de8c3b0df1bc355bf34b6103d838f0c3e7d77a4613bd57',
  '8e244cbed760b16992776a2bfc8d38aec4e7a0e05c11e0111cff50c28e062d6b',
  '606cd3fe2a054b12c48a991e6862d4a5c4d3628ad894593576afc33a5a47f981',
  '9442d10ed73b7990c10d8fa11dcdf807280c381b9f3299394f877c46d2f5da4a',
  'a4fed6115a0ff6ea197a60fde6318ee6578df615a39ab6d828db4edc7acfa8a2',
  '93fca2cddc8809aa0635b81a06599d50f75f3e9460435f58f876814179e6c445',
  'f3286e5ddfe966b7901f97e68cf1c47d3025fbcd22de69c8d695f2502cf31d73',
  'e4845045913c8c2401ce29796e7deeef97b01a479cba8c8232bacb52d29f8d9c',
  '7e728e4c8fb8fd94fecb49a40232d4c130cac314dafec439ae0e6b5f98e705d6',
  'b93a159c1f7a53d3a19a7f88104a87e8f6953e93234dae46273dde054dbb299d',
  'e301b75be34069a8a565d0c1c9fd7b1abbdd959408f9bb735c5addb555b15681',
  '61d41d78a1995b3e77656f3ee7a068e9ef4c57dd59a8d9cde282634cf58f7de4',
  '38ecade38f14365ad08ef777cee9205053112f97f2b58dbaf7173e9b93b8f559',
  'dc46818108331fc365616a47ec5149bb500fc33a5bc1a2f55d3d44f080fd6451',
  '2e575fada63c8ffad25f351e6b88232e8c11dcc3cce0217e9b7960623d8e80df',
  'b65c5e0c0e809a48b23ec23edf71c7a4012251f00d308b7ed56985e89e495e32',
  '545d66adbb72720591c387a6eae84d3cb8fe23c98e591f45116465848eb6d509',
  '8a3593f8f12bb63dc055b70c888e78719d06655506fd52debfd50eff6e553723',
  'd0051747f5dee05996a12578f9912713940a7fd91faa9af17eab8fc901bab914',
  '98a8c91513f5cff7aae2ceb0c1e4274d5b2bc07db1d0afa91b7a4489f5a2a6a7',
  '651d285b67edf127f84af397d27c0fd3b767fd4196e426e5726a3d21027269db',
  '615acc48e3a024d71154635fdf3688441d9778c4e8cd471cc9e92cf9102c75b5',
  '688c3dd8b04e50eee30677503e0cf916589cb0e0a0c8cd19b3c641655e2cdef9'
])
const installMode = file => file === path.join(local,'bin/codex-guard') ? 0o700 : 0o600

async function ensureDirectory(file) {
  const dir = path.dirname(file)
  await mkdir(dir,{recursive:true,mode:0o700})
  if (!(await lstat(dir)).isDirectory()) throw new Error('安装子目录异常')
}

const addedModules = new Set([
  'desktop-review.mjs',
  'worker-tools.mjs', 'workers.mjs', 'worker-session.mjs', 'worker-gateway.mjs', 'images.mjs',
  'belay.mjs', 'belay-sync.mjs', 'successor.mjs', 'stop.mjs',
  'idle_review.py', 'desktop.mjs', 'runtime.mjs', 'usage.mjs',
  'subagent.mjs', 'mac-guard.mjs', 'manual.mjs', 'LICENSE',
  'mac-terminal.mjs', 'same_tab_macos.py', 'bin/codex-guard', 'codexhost-follow/manifest.json',
  'codexhost-follow/follow.mjs', 'config.mjs', 'logs.mjs', 'threads.mjs',
  'review.mjs', 'review.worker.mjs', 'history.mjs', 'reader.html',
  'reader.js', 'page/customize.js', 'page/history.js', 'group.mjs', 'monitor.mjs', 'orca.mjs', 'windows-archive.mjs',
])

async function upgradeKnownBuild(pkg) {
  const files = ['package.json', ...pkg.files]
  const hash = createHash('sha256')
  const updates = []
  let retired
  for (const name of files) {
    const file = path.resolve(local,name)
    if (!file.startsWith(local+path.sep)) throw new Error('无效文件路径')
    const info = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    // 旧版清单不含新增模块，校验原有全部文件后才添加新模块。
    if (!info && addedModules.has(name) && updates.length) {
      updates.unshift({file,next:await readFile(path.join(source,name))})
      continue
    }
    if (!info) return
    if (!info.isFile() || !(await lstat(path.dirname(file))).isDirectory()) throw new Error('安装目录异常')
    const old = await readFile(file)
    // 1.15.2 清单最后一项随旧版一起校验，绝不按同名文件猜测归属。
    if (name==='package.json' && JSON.parse(old).files?.at(-1)==='preempt.mjs') {
      retired=path.join(local,'preempt.mjs')
    }
    const next = await readFile(path.join(source,name))
    hash.update(name).update('\0').update(old).update('\0')
    if (!old.equals(next)) updates.unshift({file,next})
  }
  if (!updates.length) return
  let retiredContents
  if (retired) {
    if (!(await lstat(retired)).isFile()) throw new Error('旧版提前接续模块异常')
    retiredContents=await readFile(retired)
    hash.update('preempt.mjs').update('\0').update(retiredContents).update('\0')
  }
  if (!knownBuilds.has(hash.digest('hex'))) {
    throw new Error('检测到已有不同版本或本地修改，未覆盖 ' + local)
  }
  for (const {file} of updates) await ensureDirectory(file)
  for (const {file,next} of updates) {
    const tmp = file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(tmp,next,{flag:'wx',mode:installMode(file)})
      renameSync(tmp,file)
    } finally {
      rmSync(tmp,{force:true})
    }
  }
  if (retired && (await lstat(retired)).isFile() && retiredContents.equals(await readFile(retired))) {
    rmSync(retired)
  }
}

async function stage() {
  const pkg = JSON.parse(await readFile(path.join(source,'package.json'), 'utf8'))
  await mkdir(local,{recursive:true,mode:0o700})
  if (!(await lstat(local)).isDirectory()) throw new Error('安装目录异常')
  await upgradeKnownBuild(pkg)
  for (const name of ['package.json',...pkg.files]) {
    const file = path.resolve(local,name)
    if (!file.startsWith(local+path.sep)) throw new Error('无效文件路径')
    const contents = await readFile(path.join(source,name))
    await ensureDirectory(file)
    try {
      await writeFile(file,contents,{flag:'wx',mode:installMode(file)})
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (!(await lstat(file)).isFile() || !contents.equals(await readFile(file))) {
        throw new Error('检测到已有不同版本，未覆盖 ' + file)
      }
    }
  }
}

// 仅在显式指定 --follow 时安装本地窗口扩展。保留其他扩展和用户的启用顺序。
async function enableFollow(folder) {
  const dir = path.join(folder, 'codexhost-follow')
  const files = ['follow.mjs','manifest.json']
  if ((await readdir(dir)).sort().join('/') !== files.join('/') ||
      JSON.parse(await readFile(path.join(dir,'manifest.json'),'utf8')).id !== followId) {
    throw new Error('跳转扩展目录有其他内容，已停止安装。')
  }
  const channel = await followChannel(process.env.CODEX_HOME || path.join(homedir(),'.codex'))
  const find = state => state.extensions.find(item => item.id === followId)
  let state = await channel.list()
  if (!find(state)) {
    await channel.install(dir)
    state = await channel.list()
  }
  const item = find(state)
  if (item?.state !== 'valid' || item.source?.type !== 'localDir') throw new Error('未确认本地跳转扩展，已保留原配置。')
  const root = path.join(homedir(), '.codexhost/host-extensions', followId)
  const active = JSON.parse(await readFile(path.join(root,'active.json'),'utf8'))
  if (active.activationId !== item.activationId || active.digest !== item.digest || !/^[a-f0-9-]{36}$/.test(active.generation)) {
    throw new Error('跳转扩展的启用记录已变化，请重试。')
  }
  for (const file of files) {
    const installed = await readFile(path.join(root,active.generation,file))
    if (!installed.equals(await readFile(path.join(dir,file)))) throw new Error('已存在内容不同的同名扩展，未覆盖。')
  }
  if (!item.enabled) {
    const saved = await channel.enable(state.configuration.revision)
    if (saved.state !== 'saved' || !saved.configuration.enabled.includes(followId)) throw new Error('未能启用跳转扩展。')
  }
}

async function install() {
  if (process.platform !== 'darwin' || process.argv.length > (restoring || following ? 3 : 2)) {
    throw new Error('请在 Mac 上运行 node install-macos.mjs，附加 --follow 启用 CodexHost 跳转，或附加 --restore 恢复原版。')
  }
  const before = list()
  const old = before.plugins.find(p => p.spec === original)
  const previous = before.plugins.find(p => p.spec === local)
  // 已有 GitHub 安装时，只为当前安装启用窗口扩展。
  if (following && old && !old.off && !old.disabled && (!previous || previous.off || previous.disabled)) {
    await enableFollow(source)
    if (old.options?.followCodexHost !== true) {
      plugin('options', original, JSON.stringify({...old.options, followCodexHost:true}))
    }
    if (!list().plugins.find(p => p.spec === original)?.options?.followCodexHost) {
      throw new Error('跳转开关未保存。')
    }
    console.log('已为 GitHub 安装的 Pirten百轮守护启用 CodexHost 接续跳转。')
    return
  }
  const [active, inactive] = restoring ? [original, local] : [local, original]
  if (restoring && (!old || !previous)) throw new Error('未找到可恢复的原版或本地版')
  if (!restoring) {
    const clients = ['/Applications/Orca.app/Contents/Resources/bin/orca','/Applications/codexhost.app/Contents/MacOS/codexhost','/Applications/Belay.app/Contents/MacOS/desktop',...(macCodex()||[]),...(findCodex()||[]).slice(0,1)]
    await Promise.any(clients.map(file=>access(file,constants.X_OK))).catch(()=>{
      throw new Error('未找到 Codex CLI、Codex 桌面端、CodexHost、Orca 或 Belay，请先在本机安装客户端。')
    })
    await stage()
    if (following) await enableFollow(local)
  }
  const enabledBefore = before.plugins.filter(p => !p.off).map(p => p.spec)
  try {
    if (!previous) {
      plugin('add', local)
      const options = old?.options ?? {enabled:true, providers:['pirten'], protectTools:true, delaySeconds:3}
      plugin('options', local, JSON.stringify(options))
    } else if (!enabledBefore.includes(active)) plugin('on', active)
    const loaded = list()
    if (!loaded.loaded?.some(p=>p.spec === active) || !loaded.middleware?.[active]?.hooks.includes('onProvider')) {
      throw new Error('新插件尚未加载，保持原设置')
    }
    if (following) {
      const options = loaded.plugins.find(p=>p.spec===local)?.options || {}
      if (options.followCodexHost !== true) plugin('options',local,JSON.stringify({...options, followCodexHost:true}))
    }
    if (enabledBefore.includes(inactive)) plugin('off', inactive)
    const after = list()
    if (!after.loaded?.some(p=>p.spec === active) || after.plugins.some(p=>p.spec===inactive && !p.off) ||
        !after.middleware?.[active]?.hooks.includes('onProvider')) throw new Error('切换后的插件状态不符')
    if (following && !after.plugins.find(p=>p.spec===local)?.options?.followCodexHost) throw new Error('跳转开关未保存。')
    if (following) console.log('已启用 CodexHost 原生窗口接续跳转。')
    console.log(restoring ? '已恢复 GitHub 安装，保留本地版及其设置。' : '已启用 Pirten百轮守护，安装目录为 ' + local)
  } catch (error) {
    if (enabledBefore.includes(inactive)) plugin('on', inactive)
    if (!enabledBefore.includes(active) && list().plugins.some(p=>p.spec===active && !p.off)) plugin('off', active)
    throw error
  }
}

install().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
