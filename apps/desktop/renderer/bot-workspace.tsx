import {useEffect,useRef,useState} from 'react';
import type {Input, WorkContext} from '../../../packages/contracts/src/commands.js';
import type {BotView,Snapshot,TaskHandoffView} from '../../../packages/contracts/src/events.js';
import {Inbox} from './inbox.js';
import {TaskHandoff} from './task-handoff.js';
import {eligibleHandoffs, sourceMatches, submissionContext, WorkContextFields} from './work-context.js';
import {Connections} from './connections.js';
import {Environment} from './environment.js';
import {CommandRetries} from './retry-state.js';
export function BotWorkspace({bot,snapshot,refresh,disabled}:{bot:BotView;snapshot:Snapshot;refresh:()=>Promise<void>;disabled:boolean}){
 const [text,setText]=useState(''),[error,setError]=useState(''),[tab,setTab]=useState('队列'),[busy,setBusy]=useState(false);const guard=useRef(false);const pending=useRef(new CommandRetries<()=>Promise<unknown>>());const draftKey=`an-draft:${snapshot.windowId}:${bot.id}:new-work`;
 const [context,setContext]=useState<WorkContext>({});
 const sources=eligibleHandoffs(snapshot,bot), materials=snapshot.materials?.filter(m=>m.botId===bot.id)??[];
 useEffect(()=>{
   setText(localStorage.getItem(draftKey)??'');setError('');
   try{setContext(JSON.parse(localStorage.getItem(`${draftKey}:context`)??'{}'));}
   catch{setContext({});setError('无法读取交接草稿，请重新选择来源和资料。');}
 },[draftKey]);
 function editDraft(body:string,details:WorkContext){
   setText(body);setContext(details);setError('');localStorage.setItem(draftKey,body);
   localStorage.setItem(`${draftKey}:context`,JSON.stringify(details));
   pending.current.clear('submit');localStorage.removeItem(`${draftKey}:request`);
 }
 function chooseSource(source:TaskHandoffView|undefined){
   const previous=sources.find(card=>sourceMatches(card,context.source));
   const reference=source?.runId&&source.eligibleEvidenceId
     ? {taskId:source.taskId,taskRevision:source.taskRevision,runId:source.runId,evidenceId:source.eligibleEvidenceId}
     : undefined;
   const textFromSource=!text.trim()||text===previous?.nextWork;
   editDraft(textFromSource?(source?.nextWork??''):text,{...context,source:reference});
 }
 async function perform(key:string,operation:()=>Promise<unknown>){if(guard.current || disabled)return;guard.current=true;setBusy(true);setError('');const retained=pending.current.getOrCreate(key,()=>operation);try{await retained();pending.current.clear(key);if(key==='submit'){setText('');setContext({});localStorage.removeItem(`${draftKey}:context`);localStorage.removeItem(draftKey);localStorage.removeItem(`${draftKey}:request`);}await refresh();}catch(e){const outcome=pending.current.fail(key,e);if(outcome==='rejected'&&key==='submit')localStorage.removeItem(`${draftKey}:request`);setError(`${outcome==='rejected'?'操作被拒绝，请检查更新后重试':'操作结果未知，重试保留原请求'}，草稿保留：${String(e)}`);await refresh();}finally{guard.current=false;setBusy(false);}}
 function submit(){
   if(disabled||busy||!bot.acceptingTasks||!text.trim())return;
   let input:Input<'work.submit'>;
   const saved=localStorage.getItem(`${draftKey}:request`);
   if(saved){
     try{input=JSON.parse(saved);}catch{setError('无法读取原请求，请编辑草稿建立新请求');return;}
   }else{
     try{
       const extra=snapshot.mode==='p1-preparation'?submissionContext(context,sources,materials):undefined;
       input={commandId:crypto.randomUUID(),scope:{botId:bot.id},expectedVersion:bot.version,taskId:crypto.randomUUID(),text,...(extra?{context:extra}:{})};
     }catch(error){setError(error instanceof Error?error.message:'请检查交接资料。');return;}
   }
   localStorage.setItem(`${draftKey}:request`,JSON.stringify(input));void perform('submit',()=>window.an.submitWork(input));
 }
 function pause(){const input={commandId:crypto.randomUUID(),scope:{botId:bot.id},expectedVersion:bot.version,paused:!bot.dispatchPaused};void perform('pause',()=>window.an.setPaused(input));}
 function accept(){const input={commandId:crypto.randomUUID(),scope:{botId:bot.id},expectedVersion:bot.version,accepting:!bot.acceptingTasks};void perform('accept',()=>window.an.setAcceptingTasks(input));}
 return <section className="bot-workspace"><h3>{bot.name}</h3><p>{snapshot.mode==='p1-preparation'?'P1 准备':'演示'} · 专属持久 Sandbox · 版本 {bot.version}</p><div className="controls"><button disabled={disabled||busy} onClick={pause}>{bot.dispatchPaused?'恢复后续派工':'暂停后续派工'}</button><button disabled={disabled||busy} onClick={accept}>{bot.acceptingTasks?'暂停接收新工作':'恢复接收新工作'}</button></div><p className="small">暂停派工保留当前工作；暂停接单拒绝新提交。取消未确认前不显示已停止。</p><div role="tablist" aria-label="Bot 工作区">{(snapshot.mode==='p1-preparation'?['队列','环境','连接','上下文与证据','审批']:['队列','环境']).map(item=><button role="tab" key={item} aria-selected={tab===item} onClick={()=>setTab(item)}>{item}</button>)}</div>{tab==='环境'?<Environment bot={bot} snapshot={snapshot}/>:tab==='连接'?<Connections snapshot={snapshot} bot={bot} disabled={disabled||busy} select={connectionId=>{const input={commandId:crypto.randomUUID(),scope:{botId:bot.id},expectedVersion:bot.version,connectionId};void perform('connection',()=>window.an.selectConnection(input));}}/>:tab==='上下文与证据'?<ContextAndEvidence bot={bot} snapshot={snapshot} disabled={disabled||busy} refresh={refresh}/>:tab==='审批'?<section><h4>精确权限审批</h4>{snapshot.approvals?.filter(a=>a.botId===bot.id).map(a=><article key={a.id}><p>{a.action} · {a.status} · 到期 {new Date(a.expiresAt).toLocaleString()}</p><pre>{JSON.stringify(a.parameters,null,2)}</pre>{(['APPROVED','DENIED'] as const).map(decision=><button key={decision} disabled={disabled||busy||a.status!=='PENDING'} onClick={()=>{const input={commandId:crypto.randomUUID(),scope:{botId:bot.id},expectedVersion:bot.version,approvalId:a.id,expectedRequestHash:a.requestHash,decision};void perform(`approval:${a.id}`,()=>window.an.decideApproval(input));}}>{decision==='APPROVED'?'批准此请求':'拒绝此请求'}</button>)}</article>)}<p>决定、响应送达、实际效果与任务验收分别记录。</p>{snapshot.runs.filter(r=>r.botId===bot.id&&r.slotHeld).map(run=><button key={run.id} disabled={disabled||busy} onClick={()=>{const input={commandId:crypto.randomUUID(),scope:{botId:bot.id},expectedVersion:run.version,runId:run.id};void perform(`interrupt:${run.id}`,()=>window.an.interruptRun(input));}}>中断当前执行</button>)}</section>:<Inbox bot={bot} snapshot={snapshot} disabled={disabled||busy} cancel={run=>{const input={commandId:crypto.randomUUID(),scope:{botId:bot.id},expectedVersion:run.version,runId:run.id};void perform(`cancel:${run.id}`,()=>window.an.cancelRun(input));}}/>}{error&&<p className="error" role="alert">{error}</p>}<label>交新工作<textarea id="work-composer" value={text} maxLength={12000} disabled={busy} onChange={e=>editDraft(e.target.value,context)} onKeyDown={e=>{if((e.metaKey||e.ctrlKey)&&e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();submit();}}}/></label>{snapshot.mode==='p1-preparation' && <WorkContextFields value={context} materials={materials} sources={sources} bots={snapshot.bots} disabled={busy} onChange={value=>editDraft(text,value)} onSource={chooseSource}/>}<button disabled={disabled||busy||!text.trim()||!bot.acceptingTasks} onClick={submit}>提交到队列</button><p className="small">⌘Return 提交 · Return 换行 · 中文选词不发送。受理不代表执行或完成。</p></section>;
}

type ContextPanelProps = {bot:BotView; snapshot:Snapshot; disabled:boolean; refresh:()=>Promise<void>};

function ContextAndEvidence(props: ContextPanelProps) {
 const {bot, snapshot} = props;
 const cards = snapshot.handoffs?.filter(card=>card.botId===bot.id) ?? [];
 const contexts = snapshot.contexts?.filter(c=>c.scope.botId===bot.id) ?? [];
 const reports = snapshot.evidence?.filter(e=>snapshot.tasks.some(t=>t.id===e.taskId && t.botId===bot.id)) ?? [];
 return <section>
   <MaterialImport {...props}/>
   <h4>任务交接单</h4>
   {cards.length ? cards.map(card=><article key={card.taskId}>
     <h5>{card.goal}</h5><TaskHandoff card={card} snapshot={snapshot} displayedGoal={card.goal}/>
   </article>) : <p>尚无任务交接单。</p>}
   <details className="handoff-details">
     <summary>原始运行快照与验收记录</summary>
     {contexts.length ? contexts.map(c=><div key={c.manifestId}>
       <p>上下文 {c.manifestId} · 资料 {c.assets.length} · Skill {c.skillVersions.length} · 规约 {c.ruleSet.length}</p>
       <pre>{JSON.stringify({assets:c.assets,skills:c.skillVersions,rules:c.ruleSet},null,2)}</pre>
     </div>) : <p>尚无固定运行快照。</p>}
     {reports.map(e=><div key={e.taskId}>
       <p>任务 {e.taskId} · {e.current?`候选 ${e.current.candidateDigest}`:'尚未冻结验收候选'}</p>
       {e.evidence.length ? <pre>{JSON.stringify(e.evidence,null,2)}</pre> : <p>尚无独立验收证据。</p>}
     </div>)}
   </details>
 </section>;
}

function MaterialImport({bot,snapshot,disabled,refresh}:{bot:BotView;snapshot:Snapshot;disabled:boolean;refresh:()=>Promise<void>}){
 const [kind,setKind]=useState<'knowledge'|'skill'|'rule'>('knowledge'),[error,setError]=useState('');
 async function add(){setError('');try{await window.an.importMaterial({botId:bot.id,expectedVersion:bot.version,kind});await refresh();}catch{setError('资料未绑定，请检查当前版本和文本文件。');}}
 return <section><h4>此 Bot 的本机资料</h4><label>资料类型<select value={kind} onChange={e=>setKind(e.target.value as typeof kind)}><option value="knowledge">知识资料</option><option value="skill">文本 Skill</option><option value="rule">规约文本</option></select></label><button disabled={disabled||snapshot.runs.some(r=>r.botId===bot.id&&r.slotHeld)} onClick={()=>void add()}>选择非秘密文本并绑定</button><p>默认仅本机；不授予脚本执行或远程处理权限。含本机资料的远程派工会受数据策略阻挡。</p>{snapshot.materials?.filter(m=>m.botId===bot.id).map(m=><p key={m.assetId}>{m.title} · {m.kind} · v{m.version} · {m.digest} · {m.policy.mode}</p>)}{error&&<p role="alert">{error}</p>}</section>;
}
