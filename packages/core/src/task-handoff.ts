import type { ContextManifest } from '../../assets/src/context-assembler.js';
import type { WorkContext, HandoffSource } from '../../contracts/src/commands.js';
import type { TaskHandoffView } from '../../contracts/src/events.js';
import type { EvidenceRecord, VerificationInput } from '../../contracts/src/evidence.js';
import { canonicalJson } from '../../persistence/src/unit-of-work.js';
import type { CoreStore } from './store.js';
import type { Run, Task } from './control.js';
import type { CoreEvidenceService } from './evidence.js';

type Notes = Pick<TaskHandoffView, 'goal' | 'requirements' | 'acceptance' | 'candidate' | 'evidence'>;
type State = ReturnType<CoreStore['snapshot']>;
const emptyCandidate = () => ({ version: null, ref: null, digest: null });
function evidenceSummary(report: EvidenceRecord) {
  return {
    id: report.id,
    taskId: report.taskId,
    status: report.status,
    failedAssertions: report.assertions.filter((a) => a.status === 'FAIL').map((a) => a.id),
  };
}
function sameCandidate(report: EvidenceRecord, binding: VerificationInput) {
  return (
    Object.entries(binding).every(
      ([key, value]) => canonicalJson(report[key as keyof EvidenceRecord] ?? null) === canonicalJson(value),
    ) && !!report.continuation === !!binding.continuation
  );
}
export class TaskHandoffs {
  constructor(
    private readonly core: CoreStore,
    private readonly evidence: CoreEvidenceService,
    private readonly projectFor: (botId: string) => string,
    private readonly assetTitle: (id: string, version: number) => string,
  ) {}
  private get db() {
    return this.core.database;
  }
  private saved(taskId: string, revision: number): { context: WorkContext; source: Notes | null } {
    const row = this.db
      .prepare('SELECT context,source_card FROM p1_task_context WHERE task_id=? AND task_revision=?')
      .get(taskId, revision);
    return {
      context: row ? JSON.parse(String(row.context)) : {},
      source: row?.source_card ? JSON.parse(String(row.source_card)) : null,
    };
  }
  context(task: Pick<Task, 'id' | 'revision'>): WorkContext {
    return this.saved(task.id, task.revision).context;
  }
  private current(task: Task) {
    const { current, evidence } = this.evidence.inspect(task.id);
    if (!current || current.taskRevision !== task.revision) return { binding: null, reports: [], latest: undefined };
    const reports = evidence.filter((r) => sameCandidate(r, current));
    const last = this.db.prepare('SELECT id FROM evaluation WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(task.id);
    return { binding: current, reports, latest: reports.find((r) => r.id === last?.id) };
  }
  private issuedFor(report: EvidenceRecord, runId: string) {
    return (
      this.db.prepare('SELECT run_id FROM p1_handoff_evidence WHERE evidence_id=?').get(report.id)?.run_id === runId
    );
  }
  assertSource(ref: HandoffSource, targetBot: string, projectId: string, state: State = this.core.snapshot()) {
    const source = state.tasks.find((t) => t.id === ref.taskId);
    const run = state.runs.find((r) => r.id === ref.runId);
    const owns = (botId: string) => state.bots.some((b) => b.id === botId && b.owner === 'local-user');
    if (
      !source ||
      !run ||
      !owns(source.botId) ||
      !owns(targetBot) ||
      run.botId !== source.botId ||
      this.projectFor(targetBot) !== projectId
    )
      throw Error('HANDOFF_SCOPE_DENIED');
    const frozen = this.frozen(run.id, run.contextManifestRef);
    const sourceRequest = this.db
      .prepare("SELECT json_extract(request,'$.projectId') AS project_id FROM p1_run_request WHERE run_id=?")
      .get(run.id);
    if (!frozen || frozen.projectId !== projectId || sourceRequest?.project_id !== projectId)
      throw Error('HANDOFF_SCOPE_DENIED');
    if (
      run.taskId !== source.id ||
      run.taskRevision !== ref.taskRevision ||
      source.revision !== ref.taskRevision ||
      run.slotHeld ||
      run.state !== 'EXITED' ||
      !['VERIFYING', 'FAILED'].includes(source.status)
    )
      throw Error('HANDOFF_SOURCE_STALE');
    const { latest } = this.current(source);
    if (!latest || latest.status !== 'FAIL' || latest.id !== ref.evidenceId || !this.issuedFor(latest, run.id))
      throw Error('HANDOFF_EVIDENCE_REQUIRED');
    if (latest.stage !== 'A') throw Error('HANDOFF_STAGE_UNSUPPORTED');
    return { task: source, run, report: latest, card: frozen };
  }
  // Private data in an inherited goal or candidate retains the source manifests' processing restrictions.
  lineage(ref: HandoffSource, targetBot: string, projectId: string) {
    const state = this.core.snapshot(),
      chain: ReturnType<TaskHandoffs['assertSource']>[] = [];
    const seen = new Set<string>();
    let current: HandoffSource | undefined = ref;
    while (current) {
      if (seen.has(current.taskId)) throw Error('HANDOFF_SOURCE_CYCLE');
      seen.add(current.taskId);
      const parent = this.assertSource(current, targetBot, projectId, state);
      chain.push(parent);
      current = this.context(parent.task).source;
    }
    return chain;
  }
  selection(task: Task, defaults?: { required: NonNullable<WorkContext['requiredMaterials']>; topics?: string[] }) {
    const { context, source } = this.saved(task.id, task.revision);
    const required = new Map((defaults?.required ?? []).map((ref) => [ref.assetId, ref]));
    for (const ref of context.requiredMaterials ?? []) {
      const previous = required.get(ref.assetId);
      if (previous && previous.version !== ref.version) throw Error('REQUIRED_MATERIAL_VERSION_CONFLICT');
      required.set(ref.assetId, ref);
    }
    const topics = [
      ...new Set([
        task.text,
        ...(context.topics ?? []),
        ...(source ? [source.goal, ...source.requirements, ...source.acceptance] : []),
        ...(context.requirements ?? []),
        ...(context.acceptance ?? []),
        ...(defaults?.topics ?? []),
      ]),
    ];
    return { required: [...required.values()], topics };
  }
  save(task: Task, context: WorkContext) {
    let notes: Notes | null = null;
    if (context.source) {
      const { card, report } = this.assertSource(context.source, task.botId, this.projectFor(task.botId));
      notes = {
        goal: card.goal,
        requirements: card.requirements,
        acceptance: card.acceptance,
        candidate: {
          version: card.candidate.version,
          ref: report.immutableSnapshotRef,
          digest: report.candidateDigest,
        },
        evidence: [evidenceSummary(report)],
      };
    }
    this.db
      .prepare('INSERT INTO p1_task_context VALUES(?,?,?,?)')
      .run(task.id, task.revision, canonicalJson(context), notes ? canonicalJson(notes) : null);
  }
  private draft(task: Task, projectId: string): TaskHandoffView {
    const { context, source } = this.saved(task.id, task.revision);
    return {
      taskId: task.id,
      taskRevision: task.revision,
      botId: task.botId,
      projectId,
      runId: null,
      goal: source?.goal ?? task.text,
      requirements: [...new Set([...(source?.requirements ?? []), ...(context.requirements ?? [])])],
      acceptance: [...new Set([...(source?.acceptance ?? []), ...(context.acceptance ?? [])])],
      candidate: source?.candidate ?? emptyCandidate(),
      evidence: source?.evidence ?? [],
      nextWork: task.text,
      materials: context.requiredMaterials ?? [],
      sourceTaskId: context.source?.taskId ?? null,
      sourceEvidenceId: context.source?.evidenceId ?? null,
      eligibleSource: false,
      eligibleEvidenceId: null,
    };
  }
  freeze(task: Task, run: Run, manifest: ContextManifest, version: string | null) {
    const card = this.draft(task, manifest.scope.projectId);
    card.runId = run.id;
    card.runCandidateVersion = version;
    card.candidate.version = card.candidate.version ?? version;
    card.materials = manifest.assets.map((a) => {
      const matched = manifest.retrievalSources.find((hit) => hit.assetId === a.assetId && hit.version === a.version);
      return {
        assetId: a.assetId,
        version: a.version,
        title: this.assetTitle(a.assetId, a.version),
        reason: a.selectionReason ?? '已绑定资料',
        ...(matched ? { matchedPhrase: matched.query } : {}),
      };
    });
    this.db
      .prepare('INSERT INTO p1_run_handoff VALUES(?,?,?,?)')
      .run(run.id, task.id, manifest.manifestId, canonicalJson(card));
  }
  frozen(runId: string, manifestId: string): TaskHandoffView | null {
    const row = this.db.prepare('SELECT manifest_id,card FROM p1_run_handoff WHERE run_id=?').get(runId);
    if (!row) return null;
    if (row.manifest_id !== manifestId) throw Error('HANDOFF_MANIFEST_MISMATCH');
    return JSON.parse(String(row.card));
  }
  assertRepairContract(
    source: EvidenceRecord,
    target: Pick<VerificationInput, 'stage' | 'contractDigest' | 'oracleDigest' | 'verifierVersion' | 'executionKind'>,
  ) {
    for (const key of ['stage', 'contractDigest', 'oracleDigest', 'verifierVersion', 'executionKind'] as const) {
      if (source[key] !== target[key]) throw Error('HANDOFF_CONTRACT_MISMATCH');
    }
  }
  recordVerification(run: Run, report: EvidenceRecord, input: VerificationInput) {
    if (report.taskId !== run.taskId || report.taskRevision !== run.taskRevision || !sameCandidate(report, input))
      throw Error('VERIFICATION_BINDING_MISMATCH');
    this.evidence.persist(report);
    this.db.prepare('INSERT INTO p1_handoff_evidence VALUES(?,?)').run(report.id, run.id);
  }
  views(state: State): TaskHandoffView[] {
    const byTask = new Map(state.runs.map((r) => [r.taskId, r]));
    return state.tasks.map((task) => {
      const run = byTask.get(task.id);
      const frozen = run && run.taskRevision === task.revision ? this.frozen(run.id, run.contextManifestRef) : null;
      const card = frozen ?? this.draft(task, this.projectFor(task.botId));
      const { binding, reports, latest } = this.current(task);
      if (binding) {
        card.candidate = {
          version: card.runCandidateVersion ?? null,
          ref: binding.immutableSnapshotRef,
          digest: binding.candidateDigest,
        };
        card.evidence = reports.map(evidenceSummary);
      }
      if (task.status === 'SUCCEEDED') card.nextWork = '验收已通过。';
      else if (latest?.status === 'FAIL') {
        const failed = evidenceSummary(latest).failedAssertions;
        card.nextWork = failed.length
          ? '修复未通过的验收项：' + failed.join('、')
          : '检查失败的验证报告并修正候选版本。';
        if (
          latest.stage === 'A' &&
          frozen &&
          run &&
          !run.slotHeld &&
          run.state === 'EXITED' &&
          ['VERIFYING', 'FAILED'].includes(task.status) &&
          this.issuedFor(latest, run.id)
        ) {
          card.eligibleSource = true;
          card.eligibleEvidenceId = latest.id;
        }
      } else if (task.status === 'VERIFYING') card.nextWork = '等待当前候选版本的独立验证结果。';
      else if (task.status === 'FAILED' || task.status === 'CANCELLED')
        card.nextWork = '执行已停止，尚无可用于接手的当前失败验收证据。';
      return card;
    });
  }
}
