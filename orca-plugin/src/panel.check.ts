import {defineCheck} from 'orca/testing'
import type {Snapshot} from './protocol'

const fresh:Snapshot={auto:false,archive:true,canArchive:true,paired:false,problem:'',rows:[],history:[],pending:[]}
const sample:Snapshot={...fresh,auto:true,paired:true,rows:[
  {suffix:'aabbcc',rounds:100,roundLimit:100,peak:212500,contextLimit:250000,label:'轮数达到上限',project:'示例项目',key:'test',at:Date.now()-30000}
],pending:[{suffix:'ac4021',stage:'等待接手回执'}],history:[{suffix:'a4b32f',text:'原 Codex 记录已归档',at:Date.now()-200000}]}
export default defineCheck({
  first:{requests:{'relay.get':fresh}},
  limit:{requests:{'relay.get':sample}},
  paused:{requests:{'relay.get':{...fresh,canArchive:false,problem:'停止保护生效，暂停派发'}}}
})
