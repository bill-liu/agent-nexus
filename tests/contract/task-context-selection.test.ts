import { test } from 'vitest';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AssetBindings,
  AssetRegistry,
  ContextAssembler,
  type AssembleContext,
  type AssetKind,
  type AssetScope,
  type DataPolicy,
} from '../../packages/assets/src/index';

const scope = { projectId: 'project', botId: 'bot' };
const local: DataPolicy = { mode: 'local-only' };

function setup() {
  const path = mkdtempSync(join(tmpdir(), 'an-task-assets-'));
  const db = new DatabaseSync(':memory:');
  const registry = new AssetRegistry(db, path);
  const bindings = new AssetBindings(registry);
  const assembler = new ContextAssembler(registry, bindings);
  const input: AssembleContext = {
    runId: 'run',
    turnId: 'turn',
    scope,
    projectPolicy: local,
    maxBytes: 1000,
    rules: [],
    permissions: { directories: [], accounts: [], network: [], tools: [], maxBytes: 1000, requireApproval: true },
    taskMaterials: { required: [] },
  };
  function add(
    id: string,
    title: string,
    content: string,
    kind: AssetKind = 'knowledge',
    bindScope: AssetScope = scope,
    policy: DataPolicy = local,
  ) {
    const metadata = registry.import({ id, title, content, kind, source: 'knowledge-base', policy });
    bindings.bind(id, bindScope, metadata.version);
    return metadata;
  }
  return {
    input,
    add,
    bindings,
    registry,
    assembler,
    db,
    close() {
      db.close();
      rmSync(path, { recursive: true, force: true });
    },
  };
}

test('pins applicable rules and explicit task references, then reads only scoped topic matches', () => {
  const f = setup();
  try {
    f.add('rule', '公司规约', '规则', 'rule');
    f.add('acceptance', '验收清单', '验收');
    f.add('api', 'API 规范', '规范');
    f.add('different', '另一个项目的 API 规范', '私有', 'knowledge', { ...scope, projectId: 'other' });
    f.add('disabled', 'API 规范', '技能', 'skill');
    const unrelated = f.add('company', '年会计划', '单次任务不应读到');
    const legacy = f.assembler.assemble({ ...f.input, runId: 'legacy', taskMaterials: undefined });
    assert.equal(legacy.materials.length, 4);
    assert.equal(legacy.manifest.contextBudget.usedBytes, 42);
    unlinkSync(unrelated.contentPath);
    unlinkSync(unrelated.indexPath);
    const { manifest, materials } = f.assembler.assemble({
      ...f.input,
      taskMaterials: {
        required: [{ assetId: 'acceptance', version: 1, reason: 'task-input' }],
        topics: ['请按 API 规范交付第一版'],
      },
    });
    assert.deepEqual(
      materials.map((m) => m.assetId),
      ['acceptance', 'rule', 'api'],
    );
    assert.deepEqual(
      manifest.assets.map((a) => a.selectionReason),
      ['task-input', 'applicable-rule', 'topic-match'],
    );
    assert.equal(manifest.contextBudget.usedBytes, 18);
    assert.deepEqual(manifest.retrievalSources, [
      { assetId: 'api', version: 1, source: 'knowledge-base', query: 'api 规范' },
    ]);
    assert.throws(() => f.assembler.read(manifest.manifestId, 'company'), /ASSET_ACCESS_DENIED/);
  } finally {
    f.close();
  }
});

test('required UTF-8 material takes priority; oversize or out-of-policy optional material is skipped', () => {
  const f = setup();
  try {
    f.add('required', '规约', '中', 'rule');
    f.add('a-big', 'review guide', '很大的资料');
    f.add('b-private', 'review samples', 'x', 'knowledge', scope, {
      mode: 'restricted',
      locations: ['private-gateway'],
    });
    f.add('c-fit', 'review checklist', 'ok');
    const result = f.assembler.assemble({ ...f.input, query: 'review', maxBytes: 5 });
    assert.deepEqual(
      result.materials.map((m) => m.assetId),
      ['required', 'c-fit'],
    );
    assert.deepEqual(result.manifest.allowedProcessingLocations, ['local']);
    assert.equal(result.manifest.contextBudget.usedBytes, 5);
    assert.throws(
      () => f.assembler.assemble({ ...f.input, runId: 'overflow', maxBytes: 2 }),
      /CONTEXT_BUDGET_EXCEEDED/,
    );
    assert.throws(
      () =>
        f.assembler.assemble({
          ...f.input,
          runId: 'policy',
          taskMaterials: {
            required: [{ assetId: 'b-private', version: 1, reason: 'mandatory' }],
          },
        }),
      /DATA_POLICY_DENIED/,
    );
  } finally {
    f.close();
  }
});

test('explicit requests fail closed for another Bot, an incorrect version or a disabled Skill', () => {
  const f = setup();
  try {
    f.add('foreign', 'foreign', 'x', 'knowledge', { ...scope, botId: 'other' });
    f.add('known', 'known', 'content');
    f.add('skill', 'skill', 'content', 'skill');
    for (const [assetId, version] of [
      ['foreign', 1],
      ['known', 2],
      ['skill', 1],
      ['missing', 1],
    ] as const) {
      assert.throws(
        () =>
          f.assembler.assemble({
            ...f.input,
            taskMaterials: {
              required: [{ assetId, version, reason: 'task-input' }],
            },
          }),
        /ASSET_ACCESS_DENIED/,
      );
    }
    const ref = { assetId: 'known', version: 1, reason: 'task-input' };
    assert.throws(
      () => f.assembler.assemble({ ...f.input, taskMaterials: { required: [ref, ref] } }),
      /INVALID_TASK_MATERIALS/,
    );
    assert.equal(f.db.prepare('SELECT count(*) AS total FROM assets_context').get()?.total, 0);
  } finally {
    f.close();
  }
});

test('selective contexts replay their pinned version, reject changed requests and enforce immediate revocation', () => {
  const f = setup();
  try {
    f.add('guide', '规范', 'first');
    const input = { ...f.input, taskMaterials: { required: [{ assetId: 'guide', version: 1, reason: 'task-input' }] } };
    const first = f.assembler.assemble(input);
    f.registry.update('guide', { title: '规范', content: 'updated', source: 'local' });
    f.bindings.bind('guide', scope, 2);
    assert.deepEqual(f.assembler.assemble(input), first);
    assert.throws(
      () => f.assembler.assemble({ ...input, taskMaterials: { required: [] } }),
      /CONTEXT_IDEMPOTENCY_CONFLICT/,
    );
    assert.throws(() => f.assembler.assemble({ ...input, runId: 'other' }), /ASSET_ACCESS_DENIED/);
    f.bindings.revoke('guide', scope);
    assert.throws(() => f.assembler.read(first.manifest.manifestId, 'guide'), /ASSET_ACCESS_DENIED/);
    assert.throws(() => f.assembler.assemble(input), /ASSET_ACCESS_DENIED/);
  } finally {
    f.close();
  }
});

test('task phrases use Latin word boundaries and never match an unmentioned body', () => {
  const f = setup();
  try {
    f.add('api', 'api', 'contract');
    f.add('ti', '时间列说明', 'tools');
    f.add('misc', '无关资料', '时间列说明');
    const result = f.assembler.assemble({
      ...f.input,
      taskMaterials: {
        required: [],
        topics: ['查看 rapid 修订，再按时间列说明输出'],
      },
    });
    assert.deepEqual(
      result.materials.map((m) => m.assetId),
      ['ti'],
    );
    const legacy = f.assembler.assemble({ ...f.input, runId: 'legacy', taskMaterials: undefined });
    assert.deepEqual(
      legacy.materials.map((m) => m.assetId),
      ['api', 'misc', 'ti'],
    );
  } finally {
    f.close();
  }
});

test('a natural Chinese goal selects relevant titles that share words; optional private material never displaces the remote route', () => {
  const f = setup();
  try {
    const both: DataPolicy = { mode: 'restricted', locations: ['local', 'openai'] };
    f.add('zones', '时区格式约定', '公开规则', 'knowledge', scope, both);
    f.add('a-local', '时区专用内部清单', '本机数据');
    f.add('other', '年度招聘预算', '时区也在正文中');
    const { manifest } = f.assembler.assemble({
      ...f.input,
      projectPolicy: both,
      taskMaterials: {
        required: [],
        topics: ['给导出功能补上时区'],
        processingLocation: 'openai',
      },
    });
    assert.deepEqual(
      manifest.assets.map((ref) => ref.assetId),
      ['zones'],
    );
    assert.equal(manifest.retrievalSources[0].query, '时区');
    assert.throws(
      () =>
        f.assembler.assemble({
          ...f.input,
          runId: 'incompatible',
          projectPolicy: both,
          taskMaterials: {
            required: [{ assetId: 'a-local', version: 1, reason: '必须核对' }],
            processingLocation: 'openai',
          },
        }),
      /DATA_POLICY_DENIED/,
    );
  } finally {
    f.close();
  }
});
