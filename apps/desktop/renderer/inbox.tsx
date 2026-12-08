import type {BotView, RunView, Snapshot} from '../../../packages/contracts/src/events.js';
import {TaskHandoff} from './task-handoff.js';

export function Inbox({bot, snapshot, disabled, cancel}: {
  bot: BotView; snapshot: Snapshot; disabled: boolean; cancel: (run: RunView) => void;
}) {
  const tasks = snapshot.tasks.filter(task => task.botId === bot.id);
  const p1 = snapshot.mode === 'p1-preparation';
  return <div aria-label="持久队列">
    <h4>当前执行与待执行</h4>
    {tasks.length ? tasks.map(task => {
      const run = snapshot.runs.find(r => r.botId === bot.id && r.taskId === task.id && r.slotHeld);
      const card = p1 && snapshot.handoffs?.find(h => h.botId === bot.id && h.taskId === task.id && h.taskRevision === task.revision);
      return <article key={task.id}>
        <p>{task.text}</p>
        <p className="small">平台状态：{run?.state ?? task.status} · 来源：用户 · {p1 ? 'P1' : '演示'} · Task {task.id.slice(0, 8)}</p>
        {card && <details className="handoff-details" open={task.id === tasks.at(-1)?.id || Boolean(run) || undefined}>
          <summary>任务交接单</summary>
          {card.goal !== task.text && <p><strong>原始目标</strong> {card.goal}</p>}
          <TaskHandoff card={card} snapshot={snapshot} displayedGoal={task.text}/>
        </details>}
        {run && <button disabled={disabled || ['CANCEL_REQUESTED','INTERRUPT_REQUESTED','LOST','UNKNOWN'].includes(run.state)}
          onClick={() => cancel(run)}>取消当前工作</button>}
      </article>;
    }) : <p>队列为空，Bot 仍在，可以继续交工作。</p>}
    <p className="small">队列顺序不承诺开始时间。{p1 ? '准备、派工、停止与独立验收分别记录。' : 'Fake 运行不会调用真实 CLI 或模型。'}</p>
  </div>;
}
