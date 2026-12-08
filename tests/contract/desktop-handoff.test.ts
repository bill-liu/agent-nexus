import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { BotView, MaterialView, Snapshot, TaskHandoffView } from '../../packages/contracts/src/events';
import { Inbox } from '../../apps/desktop/renderer/inbox';
import { eligibleHandoffs, submissionContext, WorkContextFields } from '../../apps/desktop/renderer/work-context';

const bot: BotView = {
  id: 'owner-bot',
  name: '研发',
  owner: 'local-user',
  version: 1,
  acceptingTasks: true,
  dispatchPaused: false,
  sandboxId: 'sb',
  generation: 1,
  projectId: 'project-a',
};
const source: TaskHandoffView = {
  taskId: 'source-task',
  taskRevision: 2,
  botId: bot.id,
  projectId: 'project-a',
  runId: 'run-7',
  goal: '修复时区',
  requirements: ['保留 UTC 偏移量'],
  acceptance: ['通过导出回归测试'],
  candidate: { version: 'candidate-v2', ref: 'snapshot-7', digest: 'candidate-digest' },
  evidence: [{ taskId: 'source-task', id: 'verification-7', status: 'FAIL', failedAssertions: ['offset-preserved'] }],
  nextWork: '修正时区偏移',
  materials: [{ assetId: 'source-doc', version: 2, reason: '时区格式约定' }],
  sourceTaskId: null,
  sourceEvidenceId: null,
  eligibleSource: true,
  eligibleEvidenceId: 'verification-7',
};
const material: MaterialView = {
  botId: bot.id,
  assetId: 'source-doc',
  version: 2,
  kind: 'knowledge',
  title: '时间规范',
  digest: 'doc-digest',
  policy: { mode: 'local-only' },
};
const snapshot: Snapshot = {
  mode: 'p1-preparation',
  tasks: [{ id: source.taskId, text: source.goal, revision: 2, botId: bot.id, status: 'VERIFYING' }],
  runs: [],
  bots: [bot],
  materials: [material],
  handoffs: [source],
  cursor: 0,
  epoch: 0,
  messages: [],
  available: true,
  sqliteVersion: 'test',
  observedAt: 'test',
  windowId: 1,
  view: 'workspace',
  quitPending: false,
};
const origin = { taskId: source.taskId, taskRevision: 2, runId: 'run-7', evidenceId: 'verification-7' };

function inbox(view: Snapshot) {
  return renderToStaticMarkup(createElement(Inbox, { snapshot: view, bot, disabled: false, cancel() {} }));
}

it('renders the current revision, material version and rationale, failure and candidate in the default queue', () => {
  const page = inbox(snapshot);
  for (const detail of [
    '任务交接单',
    '修复时区',
    'v2',
    '保留 UTC 偏移量',
    '通过导出回归测试',
    '时间规范',
    '时区格式约定',
    'verification-7',
    'offset-preserved',
    'snapshot-7',
    'candidate-digest',
    '修正时区偏移',
  ]) {
    expect(page).toContain(detail);
  }
  const outdated = inbox({ ...snapshot, handoffs: [{ ...source, taskRevision: 1 }] });
  expect(outdated).not.toContain('verification-7');
  expect(inbox({ ...snapshot, mode: 'p0-demo' })).not.toContain('任务交接单');
});

it('shows pending tasks without a result, and attributes inherited evidence to its source', () => {
  const pending: TaskHandoffView = {
    ...source,
    runId: null,
    sourceTaskId: 'prior-task',
    sourceEvidenceId: 'prior-report',
    candidate: { version: null, ref: null, digest: null },
    materials: [],
    evidence: [],
  };
  const page = inbox({ ...snapshot, handoffs: [pending] });
  for (const text of ['尚无候选产物', '尚无独立验收报告', 'prior-task', 'prior-report']) expect(page).toContain(text);
  const resumed = inbox({
    ...snapshot,
    handoffs: [
      {
        ...pending,
        evidence: [{ taskId: 'prior-task', id: 'old-report', status: 'FAIL', failedAssertions: ['old-failure'] }],
      },
    ],
  });
  expect(resumed).toContain('来源任务');
  expect(resumed).toContain('old-failure');
});

it('offers failed handoffs only from the same authorized project and owner', () => {
  const nextBot = { ...bot, id: 'new-bot', name: '新 Bot' };
  const unrelated = { ...source, taskId: 'other-project', projectId: 'project-b' };
  const foreign = { ...source, taskId: 'other-owner', botId: 'other-bot' };
  const closed = { ...source, taskId: 'passed', eligibleSource: false };
  const view = {
    ...snapshot,
    bots: [bot, nextBot, { ...bot, id: 'other-bot', owner: 'another-owner' }],
    handoffs: [source, unrelated, foreign, closed],
  };
  const sources = eligibleHandoffs(view, nextBot);
  expect(sources).toEqual([source]);
  expect(eligibleHandoffs(view, { ...nextBot, projectId: undefined })).toEqual([]);
  const fields = renderToStaticMarkup(
    createElement(WorkContextFields, {
      value: { source: origin },
      materials: [],
      sources,
      bots: view.bots,
      disabled: false,
      onChange() {},
      onSource() {},
    }),
  );
  expect(fields).toContain('source-task');
  expect(fields).toContain('verification-7');
  for (const unavailable of ['other-project', 'other-owner', 'passed']) expect(fields).not.toContain(unavailable);
});

it('keeps simple submission unchanged and pins exactly the selected source, evidence, and version', () => {
  expect(submissionContext({}, [], [])).toBeUndefined();
  const refs = [{ assetId: material.assetId, version: 2, reason: ' 核对时区 ' }];
  const draft = {
    source: origin,
    requirements: ['', ' 保留 UTF-8 '],
    acceptance: ['运行回归测试'],
    requiredMaterials: refs,
  };
  expect(submissionContext(draft, [source], [material])).toEqual({
    source: origin,
    requirements: ['保留 UTF-8'],
    acceptance: ['运行回归测试'],
    requiredMaterials: [{ assetId: material.assetId, version: 2, reason: '核对时区' }],
  });
  expect(() => submissionContext(draft, [{ ...source, eligibleEvidenceId: 'new-report' }], [material])).toThrow(
    '重新选择',
  );
  expect(() => submissionContext(draft, [source], [{ ...material, version: 3 }])).toThrow('版本已不可用');
});
