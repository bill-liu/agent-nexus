import { expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalDigest } from '../../packages/core/src/approvals.js';
import { P1Application, type P1Capabilities } from '../../packages/core/src/p1-application.js';
import { CandidateStore } from '../../apps/verification-worker/src/candidate.js';
import { VerificationWorker } from '../../apps/verification-worker/src/evidence.js';
import { oracleRoot, setup } from '../fixtures/p1-oracle/harness.js';
import type { HandoffSource } from '../../packages/contracts/src/commands.js';

const owner = 'local-user';
const projectFor = (bot: string) => (bot === 'unrelated' ? 'other-project' : 'export-project');
const goal = 'Implement bounded export of records while preserving order and leaving the input untouched.';
const requirement = 'Preserve the original array.';
const acceptance = 'A missing limit defaults to 1000; the ordered output must be a fresh array.';

async function provisionTestBot(app: P1Application, bot: string) {
  await app.command(
    { type: 'bot.create', commandId: 'create-' + bot, scope: { botId: bot }, expectedVersion: 0, name: bot },
    owner,
  );
  app.grants.grant({
    id: 'grant-' + bot,
    connectionId: 'synthetic',
    userId: owner,
    projectId: projectFor(bot),
    botId: bot,
    nodeId: 'node',
    generation: 1,
    action: 'model.request',
    approvedBy: owner,
    expiresAt: Date.now() + 60_000,
    maxBudget: 0,
  });
  await app.command(
    {
      type: 'connection.select',
      commandId: 'select-' + bot,
      scope: { botId: bot },
      expectedVersion: 1,
      connectionId: 'synthetic',
    },
    owner,
  );
  // The provisioner and device are scripted. Evidence, context and task state below use the real services.
  const provision = app.environment(bot);
  app.core.database.prepare('UPDATE bot_provision SET record=? WHERE operation_id=?').run(
    JSON.stringify({
      ...provision,
      errorCode: undefined,
      stage: 'ready',
      readinessObservedAt: Date.now(),
      evidenceKind: 'live',
      generation: 1,
      liveReady: true,
      readiness: { environment: true, runner: true, runtime: true, auth: true },
    }),
    provision.operationId,
  );
}

it.each(['all-bound', 'task-selected'] as const)(
  'cold handoff with %s context passes the original oracle',
  async (mode) => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'an-cold-handoff-'));
    const dbPath = join(dir, 'p1.sqlite');
    const source = setup(join(dir, 'source'), 'wrong', 'A');
    const trustedStore = join(dir, 'source/trusted');
    const targetWorkspace = join(dir, 'fresh-reviewer-workspace');
    let transferCount = 0;
    let changeVerifierContract = false;
    function configure(app: P1Application): P1Capabilities {
      // Reopen the immutable store and create a new worker for every Core instance.
      const store = new CandidateStore(trustedStore);
      const worker = new VerificationWorker({ ...source.options, store });
      return {
        assertAdmitted() {},
        materialScope: projectFor,
        transport: {
          receive: async (command) => ({
            commandId: command.commandId,
            runId: command.runId,
            requestDigest: canonicalDigest(command),
            state: 'ACCEPTED',
          }),
          query: async () => null,
        },
        nodeVerifier: {
          observeStop: async (binding, evidenceRef) => ({
            protocolVersion: 2,
            binding,
            evidenceRef,
            observationId: 'stop-' + binding.runId,
            observedAt: Date.now(),
            processTree: { complete: true, writableProcesses: 0, state: 'stopped' },
            exitCode: 0,
          }),
        },
        auth: {
          begin() {
            throw Error('NO_LOGIN');
          },
          inspectAuth() {
            throw Error('USE_ASYNC');
          },
        },
        asyncAuth: {
          evidenceKind: 'runtime_reported',
          inspectAuth: async (r) => ({
            status: 'valid',
            authMethod: 'runtime_managed_login',
            billingSource: 'unknown',
            billingEvidence: 'unknown',
            authSessionRef: 'scripted-' + r.botId,
            nodeId: r.nodeId,
            botId: r.botId,
            generation: r.generation,
            runtime: r.runtime,
            executionBinding: r.executionBinding,
            observedAt: Date.now(),
            expiresAt: r.expiresAt,
          }),
        },
        candidateVersion: (run) => (run.botId === 'author' ? 'author-generation-1' : 'repairer-generation-1'),
        binding: async (run, sandboxId) => {
          const binding = {
            nodeId: 'node',
            sandboxId,
            generation: run.generation,
            transportInstanceId: 'scripted',
            processInstanceId: 'process-' + run.botId,
            runId: run.id,
            fencingToken: run.fencingToken,
            sessionId: run.sessionId,
            turnId: run.turnId,
          };
          const previous = app.handoffForSeed(run, binding);
          if (previous) {
            const receiver = new CandidateStore(join(dir, 'receiver-store'));
            const received = receiver.captureTransferred(
              store.exportTransfer(previous.immutableSnapshotRef, previous.candidateDigest),
            );
            receiver.materialize(received.ref, received.digest, targetWorkspace);
            const observed = receiver.capture(targetWorkspace);
            expect(observed.digest).toBe(previous.candidateDigest);
            app.core.database
              .prepare('INSERT INTO p1_run_input VALUES(?,?,?)')
              .run(run.id, observed.digest, previous.immutableSnapshotRef);
            transferCount++;
          }
          return binding;
        },
        request: (run, binding, connection) => ({
          userId: owner,
          projectId: projectFor(run.botId),
          botId: run.botId,
          nodeId: binding.nodeId,
          generation: run.generation,
          action: 'model.request',
          defaultConnectionId: connection,
          explicitConnectionId: connection,
          runId: run.id,
          taskId: run.taskId,
          runtimeSessionRef: run.sessionId,
          runtime: 'codex',
          model: 'scripted',
          budget: 0,
          expiresAt: run.leaseExpiresAt,
          nodeLocation: 'local',
          processingSources: [{ stage: 'model', location: 'remote' }],
          requireAccount: false,
          requireKnownBilling: false,
          runtimePolicy: { nativeLoginAllowed: true, authMethods: ['runtime_managed_login'] },
          executionMode: 'live',
          executionBinding: binding,
        }),
        context: (run) => ({
          projectId: projectFor(run.botId),
          projectPolicy: { mode: 'restricted', locations: ['openai'] },
          maxBytes: 65536,
          permissions: {
            directories: [],
            network: [],
            tools: ['read'],
            accounts: [],
            maxBytes: 65536,
            requireApproval: true,
          },
          rules: [],
        }),
        preflight: async () => {},
        driver: () => undefined,
        revalidateApproval: () => true,
        evidenceAuthority: worker,
        verification: {
          prepare: async (run) => {
            const workspace = run.botId === 'author' ? source.workspace : targetWorkspace;
            const captured = store.capture(workspace);
            return {
              input: {
                ...source.input,
                taskId: run.taskId,
                taskRevision: run.taskRevision,
                candidateDigest: captured.digest,
                immutableSnapshotRef: captured.ref,
                contractDigest: changeVerifierContract ? '1'.repeat(64) : source.input.contractDigest,
              },
            };
          },
          verifyCandidate: (input) => worker.verifyCandidate(input),
        },
      };
    }
    let app = new P1Application(dbPath, configure);
    try {
      app.registry.create({
        id: 'synthetic',
        name: 'Scripted connection for a synthetic oracle',
        provider: 'openai',
        runtimeProfiles: ['codex'],
        authMethod: 'runtime_managed_login',
        billingSource: 'unknown',
        billingEvidence: 'unknown',
        route: 'direct',
        endpoint: 'https://example.invalid',
        allowedModels: ['scripted'],
        dataPolicy: 'cloud_allowed',
        allowedNodes: ['node'],
        fallbackPolicy: 'deny',
        status: 'ready',
        revision: 1,
      });
      for (const bot of ['author', 'repairer', 'unrelated']) await provisionTestBot(app, bot);
      const receiverScope = { projectId: projectFor('repairer'), botId: 'repairer' };
      for (const [id, title, content, kind] of [
        ['preserve', '项目规约', '规则', 'rule'],
        ['criteria', '项目验收', '清单', 'knowledge'],
        ['export', 'export', '格式', 'knowledge'],
        ['unrelated', '年会计划', '单次任务不应读到', 'knowledge'],
      ] as const) {
        app.assets.import({
          id,
          title,
          content,
          kind,
          source: 'fixture',
          policy: { mode: 'restricted', locations: ['openai'] },
        });
        app.bindings.bind(id, receiverScope);
      }

      await app.command(
        {
          type: 'work.submit',
          commandId: 'submit-original',
          scope: { botId: 'author' },
          expectedVersion: 2,
          taskId: 'original',
          text: goal,
          context: { requirements: [requirement], acceptance: [acceptance] },
        },
        owner,
      );
      const firstRun = app.core.snapshot().runs.find((run) => run.taskId === 'original')!;
      const failure = (await app.completeRun(firstRun.id, 'test-stop-' + firstRun.id)).evidence[0];
      expect(failure.status).toBe('FAIL');
      expect(failure.source).toBe('synthetic-subprocess');
      const failedAssertions = failure.assertions.filter((check) => check.status === 'FAIL').map((check) => check.id);
      expect(failedAssertions).toEqual([
        'ordered-limit',
        'fresh-empty',
        'fresh-nonmutating',
        'default-1000',
        'valid-boundaries',
      ]);
      const sourceRef: HandoffSource = {
        taskId: firstRun.taskId,
        taskRevision: firstRun.taskRevision,
        runId: firstRun.id,
        evidenceId: failure.id,
      };
      app.close();
      // Destroy the original writable working directory and any transient conversation. Only durable evidence can be used.
      rmSync(source.workspace, { recursive: true });
      app = new P1Application(dbPath, configure);
      if (mode === 'all-bound') {
        // Run the old assembler on the identical task. Only the material selection differs between arms.
        const assemble = app.context.assemble.bind(app.context);
        vi.spyOn(app.context, 'assemble').mockImplementation(({ taskMaterials: _selection, ...input }) =>
          assemble(input),
        );
      }
      const submit = {
        type: 'work.submit',
        commandId: 'handoff',
        scope: { botId: 'repairer' },
        expectedVersion: 2,
        taskId: 'repair',
        text: 'Repair the failures from the prior attempt.',
        context: { source: sourceRef, requiredMaterials: [{ assetId: 'criteria', version: 1, reason: '验收清单' }] },
      };
      await expect(app.command({ ...submit, scope: { botId: 'unrelated' } }, owner)).rejects.toThrow(
        'HANDOFF_SCOPE_DENIED',
      );
      await expect(
        app.command(
          { ...submit, context: { source: { ...sourceRef, taskRevision: firstRun.taskRevision + 1 } } },
          owner,
        ),
      ).rejects.toThrow('HANDOFF_SOURCE_STALE');
      await expect(
        app.command({ ...submit, context: { source: { ...sourceRef, evidenceId: 'foreign-evidence' } } }, owner),
      ).rejects.toThrow('HANDOFF_EVIDENCE_REQUIRED');
      expect(app.core.snapshot().tasks.some((task) => task.id === 'repair')).toBe(false);
      const submitted = await app.command(submit, owner);
      expect(await app.command(submit, owner)).toEqual(submitted);
      expect(app.snapshot().schedulerError).toBeNull();
      const repairRun = app.core.snapshot().runs.find((run) => run.taskId === 'repair')!;
      expect(repairRun.state).toBe('RUNNING');
      const manifest = app.context.get(repairRun.contextManifestRef);
      const selected = manifest.assets.map((a) => a.assetId);
      expect(selected).toEqual(expect.arrayContaining(['preserve', 'criteria', 'export']));
      expect(selected.length).toBe(mode === 'all-bound' ? 4 : 3);
      expect(manifest.contextBudget.usedBytes).toBe(mode === 'all-bound' ? 42 : 18);
      expect(transferCount).toBe(1);
      expect(repairRun.sessionId).not.toBe(firstRun.sessionId);
      const card = app.handoffs.frozen(repairRun.id, repairRun.contextManifestRef);
      expect(card).toMatchObject({
        goal,
        requirements: [requirement],
        acceptance: [acceptance],
        nextWork: submit.text,
        sourceTaskId: 'original',
        sourceEvidenceId: failure.id,
        candidate: {
          ref: failure.immutableSnapshotRef,
          digest: failure.candidateDigest,
          version: 'author-generation-1',
        },
        evidence: [{ id: failure.id, taskId: 'original', status: 'FAIL', failedAssertions }],
      });
      expect(readFileSync(join(targetWorkspace, 'src/export-records.mjs'), 'utf8')).toBe(
        readFileSync(join(oracleRoot, 'controls/wrong.mjs'), 'utf8'),
      );
      // Script the fresh Bot's edit so that the independent oracle, rather than a model or canned verdict, determines the result.
      writeFileSync(
        join(targetWorkspace, 'src/export-records.mjs'),
        readFileSync(join(oracleRoot, 'controls/task-a.mjs')),
      );
      changeVerifierContract = true;
      await expect(app.completeRun(repairRun.id, 'test-stop-' + repairRun.id)).rejects.toThrow(
        'HANDOFF_CONTRACT_MISMATCH',
      );
      expect(app.evidence.inspect('repair').evidence).toEqual([]);
      changeVerifierContract = false;
      const accepted = (await app.completeRun(repairRun.id, 'test-stop-' + repairRun.id)).evidence[0];
      expect(accepted.status).toBe('PASS');
      expect(accepted.assertions).toHaveLength(7);
      expect(accepted.source).toBe('synthetic-subprocess');
      expect(accepted.contractDigest).toBe(failure.contractDigest);
      expect(accepted.oracleDigest).toBe(failure.oracleDigest);
      expect(accepted.candidateDigest).not.toBe(failure.candidateDigest);
      expect(app.core.snapshot().tasks.find((task) => task.id === 'repair')?.status).toBe('SUCCEEDED');
    } finally {
      app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
