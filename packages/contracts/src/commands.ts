export const MAX_PAYLOAD_BYTES = 32_768;
export type Scope = { botId:string };
export interface HandoffSource { taskId:string; taskRevision:number; runId:string; evidenceId:string }
export interface WorkContext {
 requirements?:string[];
 acceptance?:string[];
 requiredMaterials?:{assetId:string;version:number;reason:string}[];
 topics?:string[];
 source?:HandoffSource;
}
type Base = { commandId:string; scope:Scope; expectedVersion:number };
export type Command = Base & (
 | {type:'bot.create';name:string}
 | {type:'work.submit';taskId:string;text:string;context?:WorkContext}
 | {type:'bot.pause';paused:boolean}
 | {type:'bot.accept';accepting:boolean}
 | {type:'run.cancel';runId:string}
 | {type:'run.interrupt';runId:string}
 | {type:'connection.select';connectionId:string}
 | {type:'approval.decide';approvalId:string;expectedRequestHash:string;decision:'APPROVED'|'DENIED'}
);
export type Input<T extends Command['type']> = Omit<Extract<Command,{type:T}>,'type'>;
function object(value:unknown):Record<string,unknown> { if(!value || typeof value!=='object' || Array.isArray(value)) throw Error('INVALID_SCHEMA');return value as Record<string,unknown>; }
function exact(value:Record<string,unknown>,keys:string[]) {if(Object.keys(value).some(key=>!keys.includes(key)) || keys.some(key=>!(key in value)))throw Error('INVALID_SCHEMA');}
function id(value:unknown):asserts value is string {if(typeof value!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value))throw Error('INVALID_ID');}
function boundedText(value:unknown,max:number):value is string {
 return typeof value==='string' && !!value.trim() && value.length<=max;
}
function checkWorkContext(raw:unknown):void {
 const c=object(raw),allowed=['requirements','acceptance','requiredMaterials','topics','source'];
 if(Object.keys(c).some(key=>!allowed.includes(key)))throw Error('INVALID_WORK_CONTEXT');
 for(const key of ['requirements','acceptance','topics']){
  if(!Object.hasOwn(c,key))continue;
  const items=c[key],topic=key==='topics';
  if(!Array.isArray(items)||items.length>(topic?8:16)||!items.every(x=>boundedText(x,topic?256:512)))throw Error('INVALID_WORK_CONTEXT');
 }
 if(Object.hasOwn(c,'requiredMaterials')){
  if(!Array.isArray(c.requiredMaterials)||c.requiredMaterials.length>16)throw Error('INVALID_WORK_CONTEXT');
  const seen=new Set<string>();
  for(const item of c.requiredMaterials){
   const m=object(item);exact(m,['assetId','version','reason']);
   if(!boundedText(m.assetId,256)||!boundedText(m.reason,256)||!Number.isSafeInteger(m.version)||Number(m.version)<1||seen.has(m.assetId))throw Error('INVALID_WORK_CONTEXT');
   seen.add(m.assetId);
  }
 }
 if(Object.hasOwn(c,'source')){
  const v=object(c.source);exact(v,['taskId','taskRevision','runId','evidenceId']);id(v.taskId);
  if(!Number.isSafeInteger(v.taskRevision)||Number(v.taskRevision)<1||!boundedText(v.runId,256)||!boundedText(v.evidenceId,1024))throw Error('INVALID_HANDOFF_SOURCE');
 }
}
export function parseCommand(value:unknown):Command {
 let encoded:string;try{encoded=JSON.stringify(value);}catch{throw Error('INVALID_SCHEMA');}
 if(typeof encoded!=='string' || new TextEncoder().encode(encoded).length>MAX_PAYLOAD_BYTES)throw Error('PAYLOAD_TOO_LARGE');
 const v=object(value); const fields:Record<string,string[]>={'bot.create':['name'],'work.submit':['taskId','text'],'bot.pause':['paused'],'bot.accept':['accepting'],'run.cancel':['runId'],'run.interrupt':['runId'],'connection.select':['connectionId'],'approval.decide':['approvalId','expectedRequestHash','decision']};
 if(typeof v.type!=='string' || !Object.hasOwn(fields,v.type))throw Error('UNKNOWN_COMMAND');
 exact(v,['type','commandId','scope','expectedVersion',...fields[v.type]!,...(v.type==='work.submit'&&Object.hasOwn(v,'context')?['context']:[])]);id(v.commandId);const scope=object(v.scope);exact(scope,['botId']);id(scope.botId);
 if(!Number.isSafeInteger(v.expectedVersion) || (v.expectedVersion as number)<(v.type==='bot.create'?0:1))throw Error('INVALID_VERSION');
 if(v.type==='bot.create' && (v.expectedVersion!==0 || typeof v.name!=='string' || !v.name.trim() || v.name.length>120))throw Error('INVALID_NAME');
 if(v.type==='work.submit'){id(v.taskId);if(Object.hasOwn(v,'context'))checkWorkContext(v.context);if(typeof v.text!=='string' || !v.text.trim() || v.text.length>12000)throw Error('INVALID_TEXT');}
 if(v.type==='bot.pause' && typeof v.paused!=='boolean')throw Error('INVALID_SCHEMA');
 if(v.type==='bot.accept' && typeof v.accepting!=='boolean')throw Error('INVALID_SCHEMA');
 if(v.type==='run.cancel'||v.type==='run.interrupt')id(v.runId);
 if(v.type==='connection.select'){if(typeof v.connectionId!=='string'||!v.connectionId||v.connectionId.length>160)throw Error('INVALID_ID');}
 if(v.type==='approval.decide'){if(typeof v.approvalId!=='string'||!v.approvalId||v.approvalId.length>256||typeof v.expectedRequestHash!=='string'||! /^[a-f0-9]{64}$/.test(v.expectedRequestHash)||!['APPROVED','DENIED'].includes(String(v.decision)))throw Error('INVALID_SCHEMA');}
 return v as Command;
}
