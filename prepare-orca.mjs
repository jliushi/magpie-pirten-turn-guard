// 生成供 Orca 选择的独立目录。只打入仓库里的代码和 Node 内置模块。
import {execFileSync} from 'node:child_process'
import {copyFile,mkdir,mkdtemp,rename,rm,lstat} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import path from 'node:path'

const root=fileURLToPath(new URL('.',import.meta.url))
const out=path.resolve(process.argv[2] || path.join(root,'../outputs/Pirten-Orca'))
if(await lstat(out).catch(e=>{if(e.code!=='ENOENT')throw e}))throw Error('请另选一个尚不存在的目录')
await mkdir(path.dirname(out),{recursive:true})
const temp=await mkdtemp(path.join(path.dirname(out),'.pirten-orca-'))
try {
  await mkdir(path.join(temp,'src'))
  for(const file of ['orca-plugin.json','README.md','tsconfig.json','src/protocol.ts','src/panel.tsx',
    'src/panel.check.ts','src/panel.test.tsx','src/worker.mjs','src/worker.test.ts']){
    await copyFile(path.join(root,'orca-plugin',file),path.join(temp,file))
  }
  await copyFile(path.join(root,'LICENSE'),path.join(temp,'LICENSE'))
  execFileSync('bun',['build','./orca-plugin/src/relay.mjs','--target=node','--format=esm',
    '--outfile='+path.join(temp,'src','relay.mjs')],{cwd:root,stdio:'inherit'})
  execFileSync(process.execPath,['--check',path.join(temp,'src','relay.mjs')])
  await rename(temp,out)
  console.log(out)
} finally {await rm(temp,{force:true,recursive:true})}
