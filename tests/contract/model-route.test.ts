import { test } from 'vitest';
import assert from 'node:assert/strict';
import { nextModelRoute } from '../../packages/core/src/model-route.js';

type Decision = ReturnType<typeof nextModelRoute>;
type Action = Extract<Decision, { kind: 'action' }>['action'];
type Strategy = 'tool' | 'single' | 'cascade' | 'critique';
type Outcome = 'pass' | 'fail' | 'blocked' | 'infra_error' | 'auth_error' | 'unknown';

const poolId = 'project-approved';
const bothRoles: ('generate' | 'review')[] = ['generate', 'review'];
const small = { id: 'small', poolId, model: 'small-v1', family: 'alpha', tier: 1, costRank: 1, roles: bothRoles };
const large = { id: 'large', poolId, model: 'large-v1', family: 'beta', tier: 2, costRank: 5, roles: bothRoles };

function request(strategy: Strategy) {
  return {
    task: {
      kind: strategy === 'tool' ? 'known-tool' as const : 'generation' as const,
      requiresReview: strategy === 'critique',
      retryOnQualityFailure: strategy === 'cascade',
    },
    taskRef: 'task-1@2',
    poolId,
    candidates: [large, small],
    maxCalls: 4,
    history: [] as ReturnType<typeof receipt>[],
  };
}

function action(input: unknown, step: Action['step']): Action {
  const result = nextModelRoute(input);
  assert.equal(result.kind, 'action', JSON.stringify(result));
  assert.equal(result.action.step, step);
  return result.action;
}

function receipt(action: Action, outcome: Outcome, artifactRef: string | null) {
  return {
    action, outcome, artifactRef,
    evidenceRef: artifactRef === null ? null : 'evidence-' + action.attempt,
    verifiedArtifactRef: artifactRef,
  };
}

function accepted(input: unknown, artifactRef: string) {
  const result = nextModelRoute(input);
  assert.equal(result.kind, 'accepted', JSON.stringify(result));
  assert.equal(result.artifactRef, artifactRef);
}

function blocked(input: unknown) {
  const result = nextModelRoute(input);
  assert.equal(result.kind, 'blocked', JSON.stringify(result));
  assert.ok(result.reason);
}

test('known tool uses zero model calls and accepts only the verified output', () => {
  const input = { ...request('tool'), candidates: [], maxCalls: 0 };
  const tool = action(input, 'tool');
  assert.equal(tool.strategy, 'tool');
  assert.equal(tool.model, null);
  assert.equal(tool.candidateId, null);
  accepted({ ...input, history: [receipt(tool, 'pass', 'test-report')] }, 'test-report');
  blocked({ ...input, history: [receipt(tool, 'fail', 'test-report')] });
});

test('single picks a permitted model once; a quality failure stays terminal', () => {
  const input = request('single');
  const first = action(input, 'generate');
  assert.equal(first.candidateId, small.id);
  assert.equal(first.poolId, poolId);
  assert.equal(first.strategy, 'single');
  accepted({ ...input, history: [receipt(first, 'pass', 'patch-1')] }, 'patch-1');
  blocked({ ...input, history: [receipt(first, 'fail', 'patch-1')] });
  blocked({ ...input, candidates: [] });
  blocked({ ...input, maxCalls: 0 });
});

test('cascade skips escalation on pass and escalates a quality failure once', () => {
  const input = request('cascade');
  const first = action(input, 'generate');
  assert.equal(first.candidateId, small.id);
  accepted({ ...input, history: [receipt(first, 'pass', 'patch-1')] }, 'patch-1');
  input.history.push(receipt(first, 'fail', 'patch-1'));
  const second = action(input, 'escalate');
  assert.equal(second.candidateId, large.id);
  assert.equal(second.attempt, 2);
  assert.equal(second.feedbackRef, input.history[0]!.evidenceRef);
  assert.equal(second.inputArtifactRef, 'patch-1');
  assert.throws(() => nextModelRoute({ ...input, history: [...input.history, receipt(second, 'pass', 'patch-1')] }));
  accepted({ ...input, history: [...input.history, receipt(second, 'pass', 'patch-2')] }, 'patch-2');
  blocked({ ...input, history: [...input.history, receipt(second, 'fail', 'patch-2')] });
  blocked({ ...input, maxCalls: 1 });
  blocked({ ...input, candidates: [small, { ...large, tier: small.tier }] });
});

test('non-quality outcomes never trigger a model escalation', () => {
  const input = request('cascade');
  const first = action(input, 'generate');
  for (const outcome of ['blocked', 'infra_error', 'auth_error', 'unknown'] as const) {
    blocked({ ...input, history: [receipt(first, outcome, null)] });
  }
});

test('critique requires a different family and acceptance binds to the reviewed artifact', () => {
  const input = request('critique');
  blocked({ ...input, candidates: [small, { ...large, family: small.family }] });
  blocked({ ...input, candidates: [small, { ...large, model: small.model }] });
  blocked({ ...input, maxCalls: 1 });
  const author = action(input, 'generate');
  input.history.push(receipt(author, 'pass', 'patch-1'));
  const reviewer = action(input, 'review');
  assert.notEqual(reviewer.candidateId, author.candidateId);
  assert.equal(reviewer.inputArtifactRef, 'patch-1');
  accepted({ ...input, history: [...input.history, receipt(reviewer, 'pass', 'patch-1')] }, 'patch-1');
});

test('cheap review-only candidates cannot author or escalate', () => {
  const cheapReviewer = { ...small, id: 'reviewer', model: 'review-model', costRank: 0, tier: 3, roles: ['review'] };
  const single = { ...request('single'), candidates: [cheapReviewer, small] };
  assert.equal(action(single, 'generate').candidateId, small.id);

  const cascade = { ...request('cascade'), candidates: [cheapReviewer, small] };
  cascade.history.push(receipt(action(cascade, 'generate'), 'fail', 'patch-1'));
  blocked(cascade);
});

test('critique chooses an author with an eligible independent reviewer', () => {
  const first = { ...small, roles: ['generate'] };
  const next = { ...large, roles: ['generate'] };
  const reviewer = { ...small, id: 'reviewer', model: 'review-model', costRank: 0, roles: ['review'] };
  const input = { ...request('critique'), candidates: [first, next, reviewer] };
  const author = action(input, 'generate');
  assert.equal(author.candidateId, next.id);
  input.history.push(receipt(author, 'pass', 'patch-1'));
  assert.equal(action(input, 'review').candidateId, reviewer.id);
});

test('critique permits one revision by the author followed by independent review of the revision', () => {
  const input = request('critique');
  const author = action(input, 'generate');
  input.history.push(receipt(author, 'pass', 'patch-1'));
  const reviewer = action(input, 'review');
  input.history.push(receipt(reviewer, 'fail', 'patch-1'));
  blocked({ ...input, maxCalls: 3 });
  const revision = action(input, 'revise');
  assert.equal(revision.candidateId, author.candidateId);
  assert.equal(revision.feedbackRef, input.history[1]!.evidenceRef);
  assert.equal(revision.inputArtifactRef, 'patch-1');
  blocked({ ...input, history: [...input.history, receipt(revision, 'fail', 'patch-2')] });
  input.history.push(receipt(revision, 'pass', 'patch-2'));
  const finalReview = action(input, 'review');
  assert.equal(finalReview.candidateId, reviewer.candidateId);
  assert.equal(finalReview.inputArtifactRef, 'patch-2');
  accepted({ ...input, history: [...input.history, receipt(finalReview, 'pass', 'patch-2')] }, 'patch-2');
  blocked({ ...input, history: [...input.history, receipt(finalReview, 'fail', 'patch-2')] });
});

test('failed initial critique validation goes straight to bounded repair before review', () => {
  const input = { ...request('critique'), maxCalls: 3 };
  const author = action(input, 'generate');
  input.history.push(receipt(author, 'fail', 'patch-1'));
  const revision = action(input, 'revise');
  assert.equal(revision.feedbackRef, input.history[0]!.evidenceRef);
  assert.equal(revision.candidateId, author.candidateId);
  input.history.push(receipt(revision, 'pass', 'patch-2'));
  const reviewer = action(input, 'review');
  assert.equal(reviewer.inputArtifactRef, 'patch-2');
  accepted({ ...input, history: [...input.history, receipt(reviewer, 'pass', 'patch-2')] }, 'patch-2');
  blocked({ ...input, history: [...input.history, receipt(reviewer, 'fail', 'patch-2')] });
});

test('mandatory review takes priority over retry policy and over zero-model tool routing', () => {
  const input = request('tool');
  input.task.requiresReview = true;
  input.task.retryOnQualityFailure = true;
  input.candidates = [small];
  input.maxCalls = 1;
  const tool = action(input, 'tool');
  assert.equal(tool.strategy, 'critique');
  input.history.push(receipt(tool, 'pass', 'test-report'));
  const review = action(input, 'review');
  assert.equal(review.candidateId, small.id);
  accepted({ ...input, history: [...input.history, receipt(review, 'pass', 'test-report')] }, 'test-report');
  blocked({ ...input, history: [...input.history, receipt(review, 'fail', 'test-report')] });
});

test('receipt replay rejects forged decisions, unverified or stale artifacts and trailing steps', () => {
  const input = request('critique');
  const author = action(input, 'generate');
  const first = receipt(author, 'pass', 'patch-1');
  const review = action({ ...input, history: [first] }, 'review');
  const verdict = receipt(review, 'pass', 'patch-1');
  const invalidHistories = [
    [{ ...first, action: { ...author, model: 'other-model' } }],
    [{ ...first, action: { ...author, candidateId: review.candidateId } }],
    [{ ...first, action: { ...author, poolId: 'other-pool' } }],
    [{ ...first, action: { ...author, attempt: 2 } }],
    [{ ...first, action: { ...author, taskRef: 'task-2@1' } }],
    [{ ...first, evidenceRef: '' }],
    [{ ...first, outcome: 'unrecognized' }],
    [{ ...first, verifiedArtifactRef: 'different-patch' }],
    [first, { ...verdict, verifiedArtifactRef: 'different-patch' }],
    [first, receipt(review, 'pass', 'different-patch')],
    [first, { ...verdict, evidenceRef: first.evidenceRef }],
    [first, verdict, verdict],
    [verdict],
  ];
  for (const history of invalidHistories) {
    assert.throws(() => nextModelRoute({ ...input, history }));
  }
});

test('model pool and schema exclude undeclared candidates and credential fields', () => {
  const input = request('single');
  assert.throws(() => nextModelRoute({ ...input, candidates: [small, { ...large, poolId: 'unapproved' }] }));
  assert.throws(() => nextModelRoute({ ...input, candidates: [small, { ...large, id: small.id }] }));
  for (const unsafe of [
    { ...input, apiKey: 'synthetic-key' },
    { ...input, maxCalls: -1 },
    { ...input, maxCalls: 0.5 },
    { ...input, candidates: [{ ...small, roles: [] }] },
    { ...input, candidates: [{ ...small, roles: ['generate', 'generate'] }] },
    { ...input, candidates: [{ ...small, roles: ['unknown'] }] },
    { ...input, candidates: [{ ...small, accessToken: 'synthetic-token' }] },
    { ...input, history: [{ ...receipt(action(input, 'generate'), 'pass', 'patch'), credentials: {} }] },
  ]) {
    assert.throws(() => nextModelRoute(unsafe));
  }
});

test('replay is deterministic across serialization, input order and repeated calls without input mutation', () => {
  const input = request('cascade');
  input.history.push(receipt(action(input, 'generate'), 'fail', 'patch-1'));
  const before = JSON.stringify(input);
  const next = nextModelRoute(input);
  assert.equal(next.kind, 'action');
  assert.equal(next.action.step, 'escalate');
  assert.deepEqual(nextModelRoute({ ...input, candidates: [...input.candidates].reverse() }), next);
  assert.deepEqual(nextModelRoute(JSON.parse(before)), next);
  assert.deepEqual(nextModelRoute(input), next);
  assert.equal(JSON.stringify(input), before);
});
