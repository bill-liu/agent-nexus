// Offline policy. The caller supplies trusted task facts, the eligible pool and verifier receipts.
// This module describes the next action. It cannot authorize a Connection or dispatch work.
type Strategy = 'tool' | 'single' | 'cascade' | 'critique';
type Step = 'tool' | 'generate' | 'escalate' | 'review' | 'revise';
type Role = 'generate' | 'review';
interface Profile {
  id: string;
  poolId: string;
  model: string;
  family: string;
  roles: Role[];
  tier: number;
  costRank: number;
}
interface TaskFacts {
  kind: 'known-tool' | 'generation';
  requiresReview: boolean;
  retryOnQualityFailure: boolean;
}
interface RouteContext {
  task: TaskFacts;
  taskRef: string;
  poolId: string;
  candidates: Profile[];
  maxCalls: number;
}
interface RouteAction {
  strategy: Strategy;
  taskRef: string;
  poolId: string;
  attempt: number;
  step: Step;
  candidateId: string | null;
  model: string | null;
  inputArtifactRef: string | null;
  feedbackRef: string | null;
}
type Terminal =
  | { kind: 'accepted'; strategy: Strategy; artifactRef: string }
  | { kind: 'blocked'; strategy: Strategy; reason: string };
type RouteResult = Terminal | { kind: 'action'; strategy: Strategy; action: RouteAction };
interface QualityReceipt {
  outcome: 'pass' | 'fail';
  artifactRef: string;
  evidenceRef: string;
}
interface BlockedReceipt { outcome: 'blocked'; reason: string }

function invalid(field: string): never {
  throw new TypeError('Invalid model route input: ' + field);
}

function fields(value: unknown, expected: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('object');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== expected.length || !expected.every(key => Object.hasOwn(record, key))) {
    invalid('fields');
  }
  return record;
}

function reference(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) invalid(field);
  return value;
}

function natural(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(field);
  return value;
}

function taskFacts(raw: unknown): TaskFacts {
  const { kind, requiresReview, retryOnQualityFailure } = fields(raw, ['kind', 'requiresReview', 'retryOnQualityFailure']);
  if (kind !== 'known-tool' && kind !== 'generation') invalid('task.kind');
  if (typeof requiresReview !== 'boolean' || typeof retryOnQualityFailure !== 'boolean') invalid('task flags');
  return { kind, requiresReview, retryOnQualityFailure };
}

function profileRoles(raw: unknown): Role[] {
  if (!Array.isArray(raw) || raw.length === 0) invalid('roles');
  const result: Role[] = [];
  for (const role of raw) {
    if ((role !== 'generate' && role !== 'review') || result.includes(role)) invalid('roles');
    result.push(role);
  }
  return result;
}

function profiles(raw: unknown, poolId: string): Profile[] {
  if (!Array.isArray(raw)) invalid('candidates');
  const seen = new Set<string>();
  const result: Profile[] = [];
  for (const item of raw) {
    const row = fields(item, ['id', 'poolId', 'model', 'family', 'tier', 'costRank', 'roles']);
    const id = reference(row.id, 'id');
    if (row.poolId !== poolId || seen.has(id)) invalid('candidate scope or duplicate ID');
    seen.add(id);
    result.push({
      id, poolId, model: reference(row.model, 'model'), family: reference(row.family, 'family'),
      tier: natural(row.tier, 'tier'), costRank: natural(row.costRank, 'costRank'), roles: profileRoles(row.roles),
    });
  }
  // Use a locale-independent tie break so replay is identical on different hosts.
  return result.sort((a, b) => a.costRank - b.costRank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function chooseStrategy(task: TaskFacts): Strategy {
  if (task.requiresReview) return 'critique';
  if (task.kind === 'known-tool') return 'tool';
  return task.retryOnQualityFailure ? 'cascade' : 'single';
}

function* plan(context: RouteContext, strategy: Strategy): Generator<RouteAction, Terminal, QualityReceipt> {
  const { task, taskRef, poolId, candidates, maxCalls } = context;
  let attempt = 0;
  const action = (step: Step, profile: Profile | null, inputArtifactRef: string | null, feedbackRef: string | null = null): RouteAction => ({
    strategy, taskRef, poolId, attempt: ++attempt, step, candidateId: profile?.id ?? null,
    model: profile?.model ?? null, inputArtifactRef, feedbackRef,
  });
  const blocked = (reason: string): Terminal => ({ kind: 'blocked', strategy, reason });
  const accepted = (artifactRef: string): Terminal => ({ kind: 'accepted', strategy, artifactRef });
  const reviewers = candidates.filter(profile => profile.roles.includes('review'));

  if (task.kind === 'known-tool') {
    const reviewer = reviewers[0];
    if (task.requiresReview && !reviewer) return blocked('NO_REVIEWER');
    if (task.requiresReview && maxCalls < 1) return blocked('CALL_LIMIT');
    const run = yield action('tool', null, null);
    if (run.outcome === 'fail') return blocked('TOOL_CHECK_FAILED');
    if (!task.requiresReview) return accepted(run.artifactRef);
    const review = yield action('review', reviewer!, run.artifactRef);
    return review.outcome === 'pass' ? accepted(run.artifactRef) : blocked('REVIEW_FAILED');
  }

  const authors = candidates.filter(profile => profile.roles.includes('generate'));
  if (!authors.length) return blocked('NO_CANDIDATE');
  const findReviewer = (author: Profile) => reviewers.find(p => p.family !== author.family && p.model !== author.model);
  const primary = strategy === 'critique' ? authors.find(author => findReviewer(author)) : authors[0];
  if (!primary) return blocked('NO_INDEPENDENT_REVIEWER');
  if (maxCalls < (strategy === 'critique' ? 2 : 1)) return blocked('CALL_LIMIT');

  const draft = yield action('generate', primary, null);
  if (strategy === 'critique') {
    const reviewer = findReviewer(primary)!;
    let feedbackRef = draft.evidenceRef;
    // A failed artifact check may go directly to repair. Every accepted version has its own passing review.
    if (draft.outcome === 'pass') {
      const review = yield action('review', reviewer, draft.artifactRef);
      if (review.outcome === 'pass') return accepted(draft.artifactRef);
      feedbackRef = review.evidenceRef;
    }
    if (maxCalls - attempt < 2) return blocked('CALL_LIMIT');
    const revision = yield action('revise', primary, draft.artifactRef, feedbackRef);
    if (revision.outcome === 'fail') return blocked('REVISION_FAILED');
    const finalReview = yield action('review', reviewer, revision.artifactRef);
    return finalReview.outcome === 'pass' ? accepted(revision.artifactRef) : blocked('REVIEW_FAILED');
  }

  if (draft.outcome === 'pass') return accepted(draft.artifactRef);
  if (strategy !== 'cascade') return blocked('QUALITY_CHECK_FAILED');
  if (maxCalls < 2) return blocked('CALL_LIMIT');
  const stronger = authors.find(p => p.tier > primary.tier && p.model !== primary.model);
  if (!stronger) return blocked('NO_HIGHER_TIER');
  const escalation = yield action('escalate', stronger, draft.artifactRef, draft.evidenceRef);
  return escalation.outcome === 'pass' ? accepted(escalation.artifactRef) : blocked('ESCALATION_FAILED');
}

const operationalFailures = new Set<unknown>(['blocked', 'infra_error', 'auth_error', 'unknown']);

function receipt(raw: unknown, expected: RouteAction, usedEvidence: Set<string>): QualityReceipt | BlockedReceipt {
  const row = fields(raw, ['action', 'outcome', 'artifactRef', 'evidenceRef', 'verifiedArtifactRef']);
  const actual = fields(row.action, Object.keys(expected));
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value) invalid('history.action.' + key);
  }
  if (operationalFailures.has(row.outcome)) {
    for (const key of ['artifactRef', 'evidenceRef', 'verifiedArtifactRef']) {
      if (row[key] !== null) reference(row[key], key);
    }
    return { outcome: 'blocked', reason: 'ATTEMPT_' + String(row.outcome).toUpperCase() };
  }
  if (row.outcome !== 'pass' && row.outcome !== 'fail') invalid('history.outcome');
  const artifactRef = reference(row.artifactRef, 'artifactRef');
  const evidenceRef = reference(row.evidenceRef, 'evidenceRef');
  if (row.verifiedArtifactRef !== artifactRef) invalid('verifiedArtifactRef');
  if (usedEvidence.has(evidenceRef)) invalid('reused evidenceRef');
  usedEvidence.add(evidenceRef);
  if (expected.step === 'review' && artifactRef !== expected.inputArtifactRef) invalid('review artifact');
  if ((expected.step === 'escalate' || expected.step === 'revise') && artifactRef === expected.inputArtifactRef) {
    invalid('replacement artifact');
  }
  return { outcome: row.outcome, artifactRef, evidenceRef };
}

/** Replay from immutable, version-bound inputs. Malformed or out-of-order records are rejected. */
export function nextModelRoute(input: unknown): RouteResult {
  const row = fields(input, ['task', 'taskRef', 'poolId', 'candidates', 'maxCalls', 'history']);
  const task = taskFacts(row.task);
  const taskRef = reference(row.taskRef, 'taskRef');
  const poolId = reference(row.poolId, 'poolId');
  const candidates = profiles(row.candidates, poolId);
  const maxCalls = natural(row.maxCalls, 'maxCalls');
  if (!Array.isArray(row.history)) invalid('history');
  const strategy = chooseStrategy(task);
  const policy = plan({ task, taskRef, poolId, candidates, maxCalls }, strategy);
  const usedEvidence = new Set<string>();
  let state = policy.next();
  for (const [index, previous] of row.history.entries()) {
    if (state.done) invalid('trailing history');
    const result = receipt(previous, state.value, usedEvidence);
    if (result.outcome === 'blocked') {
      if (index + 1 !== row.history.length) invalid('trailing history');
      return { kind: 'blocked', strategy, reason: result.reason };
    }
    state = policy.next(result);
  }
  if (state.done) return state.value;
  return { kind: 'action', strategy, action: state.value };
}
