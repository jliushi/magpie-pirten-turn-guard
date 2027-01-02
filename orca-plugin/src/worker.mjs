import {createRelay} from './relay.mjs'

let running
export default async function activate(orca) {
  const allowed=orca.grantedCapabilities
  if(!['agent:read','agent:launch','storage:own'].every(name=>allowed.includes(name)))throw Error('插件权限不完整')
  const relay=createRelay({storage:orca.storage,onChange:state=>{
    orca.panels.post('relay.changed',state)
    const label=state.problem?'请检查':state.pending.length?'交接中':state.auto?'自动':'手动'
    void orca.host.call('statusBar.update',{id:'guard',text:'Pirten · '+label,
      tooltip:state.problem||('本机 Codex 聊天 '+state.rows.length+' 个，打开右侧 Pirten 接续面板查看'),
      tone:state.problem?'warning':state.auto?'success':'neutral'}).catch(()=>orca.log('状态栏暂时不可用'))
  }})
  let timer,stopped=false
  function schedule(){
    if(stopped)return
    timer=setTimeout(()=>relay.poll().catch(()=>orca.log('本轮核对失败')).finally(schedule),3000)
    timer.unref?.()
  }
  running=()=>{stopped=true;clearTimeout(timer);relay.dispose()}
  orca.panels.handle('relay.get',()=>relay.view())
  orca.panels.handle('relay.refresh',()=>relay.poll())
  orca.panels.handle('relay.set',input=>relay.configure(input))
  orca.panels.handle('relay.resume',input=>relay.resume(input?.key))
  await relay.init()
  schedule()
}
export function deactivate(){running?.();running=undefined}
