import type { Snapshot, TaskHandoffView } from '../../../packages/contracts/src/events.js';

export function TaskHandoff({
  card,
  snapshot,
  displayedGoal,
}: {
  card: TaskHandoffView;
  snapshot: Snapshot;
  displayedGoal: string;
}) {
  const { candidate } = card;
  const hasCandidate = Boolean(candidate.version || candidate.ref || candidate.digest);
  const verifiedCandidate = snapshot.evidence?.find((e) => e.taskId === card.taskId)?.current;
  const inherited = card.sourceTaskId && verifiedCandidate?.taskRevision !== card.taskRevision;
  return (
    <div className="task-handoff">
      {card.nextWork !== displayedGoal && (
        <p className="handoff-next">
          <strong>下一步</strong> {card.nextWork}
        </p>
      )}
      <dl>
        <dt>任务版本</dt>
        <dd>v{card.taskRevision}</dd>
        {card.sourceTaskId && (
          <>
            <dt>接手自任务</dt>
            <dd>{card.sourceTaskId}</dd>
          </>
        )}
        {card.sourceEvidenceId && (
          <>
            <dt>接手依据</dt>
            <dd>{card.sourceEvidenceId}</dd>
          </>
        )}
        <dt>任务要求</dt>
        <dd>
          <Items values={card.requirements} empty="尚未单列任务要求" />
        </dd>
        <dt>验收条件</dt>
        <dd>
          <Items values={card.acceptance} empty="尚未单列验收条件" />
        </dd>
        <dt>{card.runId ? '本次装载的资料' : '指定资料（待装载）'}</dt>
        <dd>
          {card.materials.length ? (
            <ul>
              {card.materials.map((ref) => {
                const match = snapshot.materials?.find(
                  (m) => m.botId === card.botId && m.assetId === ref.assetId && m.version === ref.version,
                );
                return (
                  <li key={ref.assetId}>
                    {ref.title ?? match?.title ?? ref.assetId} · v{ref.version} · {reasonLabel(ref.reason)}
                    {ref.matchedPhrase && <>（{ref.matchedPhrase}）</>}
                  </li>
                );
              })}
            </ul>
          ) : (
            '尚无任务资料记录'
          )}
        </dd>
        <dt>{inherited && hasCandidate ? '接手的候选产物' : '候选产物'}</dt>
        <dd>
          {hasCandidate ? (
            <ul>
              {candidate.version && <li>版本 {candidate.version}</li>}
              {candidate.ref && <li>快照 {candidate.ref}</li>}
              {candidate.digest && <li>摘要 {candidate.digest}</li>}
            </ul>
          ) : (
            '尚无候选产物'
          )}
        </dd>
        <dt>验收证据</dt>
        <dd>
          {card.evidence.length ? (
            <ul>
              {card.evidence.map((record) => (
                <li key={record.id}>
                  {record.taskId === card.taskId ? '本任务' : '来源任务'} ·{' '}
                  {record.status === 'PASS' ? '通过' : record.status === 'FAIL' ? '失败' : record.status} · {record.id}
                  {record.failedAssertions.length > 0 && <div>未通过的检查：{record.failedAssertions.join('、')}</div>}
                </li>
              ))}
            </ul>
          ) : (
            '尚无独立验收报告'
          )}
        </dd>
      </dl>
    </div>
  );
}

function Items({ values, empty }: { values: string[]; empty: string }) {
  return values.length ? (
    <ul>
      {values.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  ) : (
    <>{empty}</>
  );
}

function reasonLabel(reason: string) {
  if (reason === 'applicable-rule') return '适用规约';
  if (reason === 'topic-match') return '与任务主题匹配';
  return reason;
}
