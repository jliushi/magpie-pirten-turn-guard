import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { installedPlugin, magpieConfigDir } from './config.mjs'
import { selectedProviders } from './handoff.mjs'
import { Workers, WorkerError } from './workers.mjs'
import { reportWorker } from './runtime.mjs'

const folder = fileURLToPath(new URL('.', import.meta.url))
const config = magpieConfigDir()
async function settings() {
  const data = JSON.parse((await readFile(path.join(config, 'plugins.json'), 'utf8')).replace(/^\uFEFF/, ''))
  const plugin = installedPlugin(data.plugins, folder)
  if (plugin && !plugin.off && !plugin.disabled) return plugin.options
}

const id = {type:'string', format:'uuid', description:'为每个任务生成不同的小写 UUID v4。重试必须使用同一编号。'}
const task = {type:'string', minLength:1, maxLength:24000}
const dispatch = {id, cwd:{type:'string', description:'已允许的项目内的工作目录绝对路径'},
  model:{type:'string', description:'在 Pirten 守护中勾选的供应商 ID/模型名'},
  task:{...task, description:'完整任务、适用规则、最新修正和已有进度'},
  write:{type:'boolean', description:'仅当用户授权改代码且明确分配了修改任务才为 true，默认只读'}}
const followUp = {id, requestId:{...id, description:'本次追加的唯一 UUID v4'}, text:task}
const timeoutMs = {type:'integer', minimum:0, maximum:120000}
function tool(description, properties, required, run) {
  return {description, args:{type:'object', additionalProperties:false, properties, required},
    async execute(args, ctx) {
      try { return await run(args, ctx?.abort) }
      catch (error) {
        return {error:error instanceof WorkerError ? error.message : '无法核实执行状态。请用原任务编号查询进度，不要重复派遣。'}
      }
    }}
}

// Magpie loads this alongside the gateway hook and middleware, once per host.
export default async function workerPlugin() {
  const service = new Workers({home:process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    usage:path.join(config, 'usage.jsonl'), settings, change:reportWorker})
  const ready = settings().then(options => options?.workerRoot && service.recover()).catch(() => {})
  setInterval(() => { void service.expire().catch(() => {}) }, 3600000).unref()
  const afterLoad = fn => async (...args) => { await ready; return fn(...args) }
  const simple = (description, action) => tool(description, {id}, ['id'], afterLoad(({id}) => service.act(id, action)))
  return {tool:{
    run_workers:tool('用户要求独立子代理或 Pirten 并行编程时优先用此工具。并行派遣并等待任一提问、完成或失败，默认等待45秒。' +
      '新任务传 id、cwd、model、task 和可选 write。只分派获授权的真实编程工作，明确范围及约束，禁止探测或虚构工作。' +
      '遇到 needs-input，读 question，在 jobs 中用原 id、replyTo=原 turn、新 requestId、text 答复。' +
      '同次调用把 waitingIds 中仍需等待的任务逐个仅传 id。超时后仍须继续等待，勿重派或提前结束主回合。',
    {jobs:{type:'array', minItems:1, maxItems:8, items:{type:'object', required:['id'], additionalProperties:false,
      properties:{...dispatch, ...followUp, replyTo:{type:'string', format:'uuid', description:'仅答复问题时传入，值为提问的 turn'}}}},
      timeoutMs}, ['jobs'], afterLoad(({jobs, timeoutMs}, signal) => service.run(jobs, timeoutMs, signal))),
    spawn_worker:tool('主代理需同时执行其他工作时，后台派遣一项独立任务。需要自动等待时优先用 run_workers。' +
      '只传必要的授权、约束、进度和验收目标。独立会话不继承主聊天。禁止探测或为计数虚构工作。' +
      '保留任务编号，主动用 wait_workers 等待。遇到 needs-input 时读取 question，用 send_worker 在原会话答复。原生 spawn_agent 不经此工具。',
    dispatch,
    ['id','task','model','cwd'], afterLoad((args, signal) => service.spawn(args, signal))),
    worker_status:tool('查询独立子代理的状态、轮次、进度、待答问题和结果。省略编号查看设置。',
      {id, history:{type:'boolean',description:'同时取最近 20 条公开进度、追加要求、问题和结果摘要'}}, [],
      afterLoad(async ({id, history}) => {
        if (id !== undefined) return service.act(id, 'status', {history})
        const options = await settings()
        return {configured:Boolean(options?.workerRoot), write:Boolean(options?.workerRoot && options.workerWrite),
          providers:[...selectedProviders(options)]}
      })),
    wait_workers:tool('等待全部、任一任务结束或进度更新。需要主代理答复时提前返回 needs-input。超时后任务继续。',
      {ids:{type:'array', items:id, minItems:1, maxItems:8}, timeoutMs,
        mode:{type:'string',enum:['all','any','update'],default:'all'},
        revisions:{type:'array',items:{type:'integer',minimum:0},minItems:1,maxItems:8,
          description:'update 模式必填，按 ids 的顺序传入各自上次看到的 revision'}},
      ['ids'], afterLoad(({ids, timeoutMs, mode, revisions}, signal) => service.wait(ids, timeoutMs, signal, {mode, revisions}))),
    send_worker:tool('给执行中的子代理追加要求，答复 needs-input 问题，或在原会话继续任务。每条新指令使用新编号，重试沿用原编号。',
      followUp, ['id','requestId','text'],
      afterLoad((args, signal) => service.act(args.id, 'send', args, signal))),
    cancel_worker:simple('中止指定独立子代理的当前轮次。用 worker_status 确认结束。', 'cancel'),
    close_worker:simple('结果已收齐后，关闭指定独立子代理并清除插件保存的任务正文和结果。', 'close')
  }}
}
