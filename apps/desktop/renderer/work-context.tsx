import type { HandoffSource, WorkContext } from '../../../packages/contracts/src/commands.js';
import type { BotView, MaterialView, Snapshot, TaskHandoffView } from '../../../packages/contracts/src/events.js';

export function eligibleHandoffs(snapshot: Snapshot, bot: BotView) {
  return (
    snapshot.handoffs?.filter(
      (card) =>
        card.eligibleSource &&
        card.eligibleEvidenceId &&
        card.runId &&
        bot.projectId &&
        card.projectId === bot.projectId &&
        snapshot.bots.some((source) => source.id === card.botId && source.owner === bot.owner),
    ) ?? []
  );
}

export function sourceMatches(card: TaskHandoffView, source?: HandoffSource) {
  return (
    source &&
    card.taskId === source.taskId &&
    card.taskRevision === source.taskRevision &&
    card.runId === source.runId &&
    card.eligibleEvidenceId === source.evidenceId
  );
}

export function submissionContext(draft: WorkContext, sources: TaskHandoffView[], materials: MaterialView[]) {
  const context: WorkContext = {};
  for (const key of ['requirements', 'acceptance'] as const) {
    const lines = (draft[key] ?? []).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 16 || lines.some((line) => line.length > 512))
      throw Error('每项最多 512 个字符，每栏最多 16 项。');
    if (lines.length) context[key] = lines;
  }
  if (draft.source) {
    if (!sources.some((card) => sourceMatches(card, draft.source)))
      throw Error('来源任务或验收证据已更新，请重新选择。');
    context.source = draft.source;
  }
  const refs = draft.requiredMaterials ?? [];
  if (refs.length > 16) throw Error('每个任务最多指定 16 份资料。');
  if (refs.some((ref) => !materials.some((m) => m.assetId === ref.assetId && m.version === ref.version))) {
    throw Error('指定的资料版本已不可用，请移除后重选。');
  }
  if (refs.some((ref) => !ref.reason.trim() || ref.reason.trim().length > 256))
    throw Error('请为每份指定资料填写用途，最多 256 个字符。');
  if (refs.length) context.requiredMaterials = refs.map((ref) => ({ ...ref, reason: ref.reason.trim() }));
  return Object.keys(context).length ? context : undefined;
}

export function WorkContextFields({
  value,
  materials,
  sources,
  bots,
  disabled,
  onChange,
  onSource,
}: {
  value: WorkContext;
  materials: MaterialView[];
  sources: TaskHandoffView[];
  bots: BotView[];
  disabled: boolean;
  onChange: (value: WorkContext) => void;
  onSource: (source: TaskHandoffView | undefined) => void;
}) {
  const selected = sources.find((card) => sourceMatches(card, value.source));
  const refs = value.requiredMaterials ?? [];
  const expired = refs.filter((ref) => !materials.some((m) => m.assetId === ref.assetId && m.version === ref.version));
  return (
    <details className="handoff-details handoff-fields">
      <summary>接手任务或补充要求</summary>
      <fieldset disabled={disabled}>
        <legend>任务交接</legend>
        <label>
          接手来源
          <select
            value={selected?.taskId ?? (value.source ? '#unavailable' : '')}
            onChange={(event) => {
              onSource(sources.find((card) => card.taskId === event.target.value));
            }}
          >
            <option value="">新任务</option>
            {value.source && !selected && (
              <option value="#unavailable" disabled>
                原来源已更新，请重选
              </option>
            )}
            {sources.map((card) => (
              <option key={card.taskId} value={card.taskId}>
                {bots.find((bot) => bot.id === card.botId)?.name} · {card.goal} · v{card.taskRevision} · {card.taskId}
              </option>
            ))}
          </select>
        </label>
        {!sources.length && !value.source && <p className="small">当前项目暂无可接手的失败验收记录。</p>}
        {selected && <p className="small">继承原目标、要求和验收条件。依据 {selected.eligibleEvidenceId}。</p>}
        {(['requirements', 'acceptance'] as const).map((key) => (
          <label key={key}>
            {key === 'requirements' ? '补充要求' : '验收条件'}（每行一项）
            <textarea
              value={(value[key] ?? []).join('\n')}
              onChange={(event) => onChange({ ...value, [key]: event.target.value.split('\n') })}
            />
          </label>
        ))}
        {(materials.length > 0 || expired.length > 0) && (
          <fieldset>
            <legend>本次必需资料</legend>
            {materials.map((m) => {
              const ref = refs.find((r) => r.assetId === m.assetId && r.version === m.version);
              return (
                <div key={m.assetId}>
                  <label>
                    <input
                      type="checkbox"
                      checked={Boolean(ref)}
                      onChange={(event) => {
                        const keep = refs.filter((r) => r.assetId !== m.assetId);
                        onChange({
                          ...value,
                          requiredMaterials: event.target.checked
                            ? [...keep, { assetId: m.assetId, version: m.version, reason: '' }]
                            : keep,
                        });
                      }}
                    />
                    {m.title} · v{m.version}
                  </label>
                  {ref && (
                    <label>
                      资料用途 · {m.title}
                      <input
                        value={ref.reason}
                        maxLength={256}
                        onChange={(event) =>
                          onChange({
                            ...value,
                            requiredMaterials: refs.map((r) => (r === ref ? { ...r, reason: event.target.value } : r)),
                          })
                        }
                      />
                    </label>
                  )}
                </div>
              );
            })}
            {expired.map((ref) => (
              <p key={ref.assetId}>
                {ref.assetId} · v{ref.version} 已不可用{' '}
                <button
                  type="button"
                  onClick={() => onChange({ ...value, requiredMaterials: refs.filter((r) => r !== ref) })}
                >
                  移除旧版本
                </button>
              </p>
            ))}
          </fieldset>
        )}
      </fieldset>
    </details>
  );
}
