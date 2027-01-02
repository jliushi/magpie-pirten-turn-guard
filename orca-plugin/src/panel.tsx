import {atom, Badge, Button, Card, Heading, IconButton, plugin, Progress, read, RelativeTime, Row,
  set, Stack, Switch, Text, type PanelContext} from 'orca'
import type {Reading, Snapshot} from './protocol'

const state=atom<Snapshot|null>(null), busy=atom(false), confirmKey=atom(''), fault=atom(false)
const tokens=(n:number)=>n===1000000?'1M':n>=1000?Math.round(n/100)/10+'K':String(n)
async function run(work:()=>Promise<Snapshot>){
  if(read(busy))return
  set(busy,true);set(fault,false);set(confirmKey,'')
  try{set(state,await work())}catch{set(fault,true)}finally{set(busy,false)}
}
export function setup(ctx:PanelContext){
  ctx.subscriptions.push(plugin.on('relay.changed',value=>{
    set(state,value)
    if(!value.rows.some(row=>row.key===read(confirmKey)))set(confirmKey,'')
  }))
  void run(()=>plugin.request('relay.get'))
}
function chat(row:Reading){
  const {key,rounds,peak,roundLimit,contextLimit}=row
  const ratio=Math.max(rounds/roundLimit,peak/contextLimit)
  const warn=ratio>=0.85
  return <Card key={row.suffix}>
    <Stack gap="sm">
      <Row justify="between" wrap>
        <Text weight="medium" truncate>{(row.project?row.project+' · ':'')+row.suffix}</Text>
        <Badge tone={key || warn?'warning':'neutral'}>{row.label}</Badge>
      </Row>
      <Progress label="本地估算" labelHidden value={Math.min(1,ratio)}/>
      <Row justify="between" wrap>
        <Text muted size="xs">{rounds+' / '+roundLimit+' 轮'}</Text>
        <Text muted size="xs">{'输入 '+tokens(peak)+' / '+tokens(contextLimit)}</Text>
      </Row>
      {key && <Row justify="between" wrap>
        {row.at && <RelativeTime at={row.at} muted/>}
        {read(confirmKey)!==key ? <Button variant="outline" disabled={read(busy)} onPress={()=>set(confirmKey,key)}>手动补接</Button> :
          <Row gap="xs" wrap>
            <Button variant="ghost" onPress={()=>set(confirmKey,'')}>取消</Button>
            <Button disabled={read(busy)} onPress={()=>run(()=>plugin.request('relay.resume',{key}))}>确认补接</Button>
          </Row>}
      </Row>}
      {key && read(confirmKey)===key && <Text tone="warning" size="xs">将在原工作区新建聊天，使用 Pirten 额度。</Text>}
    </Stack>
  </Card>
}
export default function Panel(){
  const s=read(state),waiting=read(busy)
  return <Stack gap="md">
    <Row justify="between">
      <Heading>Pirten 接续</Heading>
      <IconButton label="刷新状态" icon="refresh" disabled={waiting} onPress={()=>run(()=>plugin.request('relay.refresh'))}/>
    </Row>
    {read(fault) && <Text tone="warning">状态未确认，请刷新后检查已有聊天。</Text>}
    {s ? <Stack gap="md">
      {s.problem && <Text tone="warning">{s.problem}</Text>}
      <Stack gap="sm">
        <Switch label="自动接续" checked={s.auto} disabled={waiting} onChange={auto=>run(()=>plugin.request('relay.set',{auto}))}/>
        <Text size="xs" muted>仅接续开启后撞限或压缩失败的聊天。新聊天沿用原模型，会消耗额度。</Text>
        <Switch label="接手后归档原 Codex 记录" checked={s.archive} disabled={waiting || !s.canArchive}
          onChange={archive=>run(()=>plugin.request('relay.set',{archive}))}/>
        <Text size="xs" muted>{s.canArchive?'只归档本插件发起且确认接手的记录。Orca 旧标签保留。':'未检测到 Mac 版 Codex，暂时无法归档。'}</Text>
      </Stack>
      {s.paired && <Text tone="accent" size="xs">Magpie 也在守护 Orca。自动模式优先等它处理，手动模式只暂停本插件。</Text>}
      {s.pending.map(p=><Card key={p.suffix}><Text weight="medium">{p.suffix+' · '+p.stage}</Text></Card>)}
      <Row justify="between"><Heading level={2}>本机聊天</Heading><Badge>{String(s.rows.length)}</Badge></Row>
      {s.rows.length>0?s.rows.map(chat):<Card><Stack gap="xs">
        <Text weight="medium">暂无符合条件的聊天</Text>
        <Text muted size="sm">在 Orca 新建 Codex 聊天，选择 pirten/ 开头的模型。保持原标签打开。</Text>
      </Stack></Card>}
      {s.rows.length>0 && <Text muted size="xs">按成功响应和单次输入估算用量，达到 85% 时提醒。累计调用含重发，以供应商实际计数为准。</Text>}
      {s.history.length>0 && <Stack gap="sm">
        <Heading level={2}>本次运行</Heading>
        {s.history.map((e,i)=><Stack gap="xs" key={String(i)}>
          <Row justify="between"><Text size="xs" muted>{e.suffix}</Text><RelativeTime at={e.at} muted/></Row>
          <Text size="sm">{e.text}</Text>
        </Stack>)}
      </Stack>}
    </Stack> : <Text muted>正在核对本机聊天…</Text>}
  </Stack>
}
