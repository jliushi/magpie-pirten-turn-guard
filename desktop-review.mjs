// 只读交接检查器。只给出处理建议，绝不从旧脚本拼出可执行命令或按会话号结束进程。
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {sessionId,threadLines} from './handoff.mjs'

const self=fileURLToPath(import.meta.url)

function category(input) {
  // 只传固定类别，避免带出命令、参数、密钥和工具输出。类别不能作为释放证明。
  if (/\bgradle(?:w)?\b|\bassemble(?:Debug|Release)|:assemble\w+|\bgradle\b/i.test(input)) return 'Gradle 构建'
  if (/\b(?:xcodebuild|cmake|ninja|make|cargo|kotlinc|javac|swiftc|clang)\b/.test(input)) return '构建'
  if (/\b(?:adb|emulator|xcrun)\b/.test(input)) return '设备或测试任务'
  if (/\bTemporaryDirectory\b/.test(input)) return '使用临时目录的任务'
  return '待核实'
}

async function describe(home,file,source,ids) {
  const jobs=new Map(ids.map(session=>[session,{session,kind:'待核实'}]))
  if (jobs.size) {
    const calls=new Map()
    let own=false
    for await (const line of threadLines(home,file)) {
      if (!line.trim()) continue
      const {type,payload:p,timestamp}=JSON.parse(line)
      if (type==='session_meta') {own=p.id===source;calls.clear()}
      if (!own || type!=='response_item' || !p.call_id) continue
      if (p.type==='custom_tool_call' && p.name==='exec') {
        calls.set(p.call_id,{kind:category(p.input),started:Date.parse(timestamp)})
      }
      if (p.type!=='custom_tool_call_output' || !calls.has(p.call_id)) continue
      for (const part of Array.isArray(p.output)?p.output:[]) {
        if (part.type!=='input_text' || !part.text?.startsWith('{')) continue
        let value
        try {value=JSON.parse(part.text)} catch {continue}
        const session=value?.session_id ?? value?.session
        const job=jobs.get(String(session))
        if (job && !job.started && Number.isSafeInteger(session)) Object.assign(job,calls.get(p.call_id))
      }
      calls.delete(p.call_id)
    }
  }
  return [...jobs.values()]
}

export async function desktopArchiveNote(home,file,source,ids) {
  if (!sessionId.test(source)) return
  return {
    source,commands:await describe(home,file,source,ids),
    check:"node '"+self.replaceAll("'","'\\''")+"' "+source,
    rules:'只处理 source 指定的上一个 Codex 对话。读取摘要并收到响应后运行 check 只读复核。若收据未就绪，稍后再查。'+
      'session 是旧对话的命令编号，不能作为系统 PID，也不能在新会话直接接管终端。逐项结合现有产物和工作进度判断。'+
      '需要的任务留在原处继续等待，读取已知的进度和结果，勿重复启动。共享、用途不明、仍在使用的构建或服务一律保留。'+
      '确实不需要且本任务独占的命令，说明判断依据后优先正常收尾。若剩余命令全部已核实可放弃，在 check 后追加 --unneeded 和全部剩余编号（空格分隔）复核。'+
      '只有本轮刚返回 native-ready、返回的 threadId 等于 source 且用户没有新要求时，才可调用 Codex 的 set_thread_archived 对该编号归档一次（archived=true）。'+
      '归档会终止该旧对话剩余命令。已归档不用重做，其他状态或工具不可用则保留，交由插件等待。禁止改数据库、删锁和按进程名清理。'
  }
}

// 使用自身所在的已启用插件、当前接手线程和只读回执。没有接手身份时不能通过参数指定。
export async function checkDesktopArchive(home,reader,args,queue,desktop) {
  const [source,flag,...ids]=args
  const hold={status:'hold'}
  if (!sessionId.test(source) || !sessionId.test(reader) || source===reader ||
      (args.length>1 && (flag!=='--unneeded' || !ids.length)) ||
      new Set(ids).size!==ids.length || !ids.every(id=>/^\d+$/.test(id))) return hold
  const ticket=await queue.desktopRecord(source,reader)
  if (!ticket) return hold
  const result=await desktop.review({...ticket,archive:true},()=>queue.current(ticket),ids)
  if (!['wait','native-ready'].includes(result?.status) ||
      JSON.stringify(ticket)!==JSON.stringify(await queue.desktopRecord(source,reader))) return hold
  return result
}

if (process.argv[1] && path.resolve(process.argv[1])===self) {
  const home=process.env.CODEX_HOME || path.join(os.homedir(),'.codex')
  try {
    const {archiveQueue}=await import('./mac-guard.mjs')
    const {createMacDesktop}=await import('./desktop.mjs')
    console.log(JSON.stringify(await checkDesktopArchive(home,process.env.CODEX_THREAD_ID,
      process.argv.slice(2),archiveQueue(home),createMacDesktop(home))))
  } catch {console.log(JSON.stringify({status:'hold'}))}
}
