export type Reading={suffix:string;label:string;rounds:number;roundLimit:number;peak:number;contextLimit:number;
  project?:string;key?:string;at?:number}
export type Snapshot={auto:boolean;archive:boolean;canArchive:boolean;paired:boolean;problem:string;rows:Reading[];
  pending:{suffix:string;stage:string}[];history:{suffix:string;text:string;at:number}[]}

declare module 'orca' {
  interface PluginRequests {
    'relay.get': {output:Snapshot}
    'relay.refresh': {output:Snapshot}
    'relay.set': {input:{auto?:boolean;archive?:boolean};output:Snapshot}
    'relay.resume': {input:{key:string};output:Snapshot}
  }
  interface PluginPanelEvents { 'relay.changed':Snapshot }
}
