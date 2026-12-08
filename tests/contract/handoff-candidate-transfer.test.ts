import { afterEach, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Duplex } from 'node:stream';
import { CandidateStore } from '../../apps/verification-worker/src/candidate.js';
import { NodeController, type SandboxPolicy } from '../../apps/node-agent/src/control.js';
import { NodeRunnerChannel, serveNodeChannel } from '../../apps/node-agent/src/channel.js';

const channel = { nodeId: 'node', sandboxId: 'receiver', generation: 1, transportInstanceId: 't' };
const binding = {
  ...channel,
  runId: 'cold-run',
  turnId: 'turn',
  sessionId: 'fresh',
  processInstanceId: 'p',
  fencingToken: 1,
};
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'an-handoff-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source'),
    target = join(dir, 'bot');
  const stateDirectory = join(dir, 'state'),
    rootfsRoot = join(dir, 'rootfs');
  for (const path of [source, target, stateDirectory, rootfsRoot]) mkdirSync(path, { mode: 0o700 });
  const policy: SandboxPolicy = {
    network: 'none',
    discussion: false,
    rootfs: rootfsRoot,
    home: join(target, 'home'),
    project: join(target, 'project'),
    cache: join(target, 'cache'),
    limits: { cpuPercent: 100, memoryBytes: 64 * 1024 ** 2, pids: 32 },
  };
  for (const path of [policy.home, policy.project, policy.cache]) mkdirSync(path, { mode: 0o700 });
  const store = new CandidateStore(join(dir, 'source-snapshots'));
  writeFileSync(join(source, 'export.js'), 'export const timeZone = "local";');
  const failed = store.capture(source);
  const transfer = store.exportTransfer(failed.ref, failed.digest);
  const controller = new NodeController({
    ...channel,
    privateRoot: target,
    rootfsRoot,
    stateDirectory,
    authorization: {
      targetId: channel.sandboxId,
      expiresAt: Date.now() + 60000,
      actions: ['sandbox-exec', 'verify-candidate'],
    },
  });
  return { source, store, failed, transfer, controller, policy };
}

it('exports the frozen candidate even if the author has since edited the working tree', () => {
  const { source, store, failed, transfer } = fixture();
  writeFileSync(join(source, 'export.js'), 'different');
  expect(store.exportTransfer(failed.ref, failed.digest)).toEqual(transfer);
  expect(() => store.exportTransfer(failed.ref, '0'.repeat(64))).toThrow('SNAPSHOT_TAMPERED');
});

it.runIf(process.platform === 'linux')(
  'cold receiver obtains the exact candidate over the authenticated guest channel',
  async () => {
    const { policy, transfer, controller } = fixture();
    let left: Duplex, right: Duplex;
    left = new Duplex({
      read() {},
      write(chunk, _, done) {
        right.push(chunk);
        done();
      },
    });
    right = new Duplex({
      read() {},
      write(chunk, _, done) {
        left.push(chunk);
        done();
      },
    });
    const key = Buffer.alloc(32, 17);
    const guest = serveNodeChannel(
      right,
      key,
      channel,
      { receive: vi.fn(), query: vi.fn() },
      { observeStop: vi.fn() },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        attestRuntime: vi.fn(),
        seedCandidate: (b, snapshot) => controller.seedCandidate(b, policy, snapshot),
        captureCandidate: (b) => controller.captureCandidate(b, policy),
      },
    );
    const core = new NodeRunnerChannel(left, key, channel);
    cleanup.push(() => {
      core.close();
      guest();
      left.destroy();
      right.destroy();
    });
    await expect(core.seedCandidate({ ...binding, generation: 2 }, transfer)).rejects.toThrow();
    expect(readdirSync(policy.project)).toEqual([]);
    await core.seedCandidate(binding, transfer);
    expect((await core.captureCandidate(binding)).candidateDigest).toBe(transfer.candidateDigest);
    expect(readFileSync(join(policy.project, 'export.js'), 'utf8')).toContain('"local"');
    writeFileSync(join(policy.project, 'receiver-only.txt'), 'keep');
    await expect(core.seedCandidate(binding, transfer)).rejects.toThrow();
    expect(readFileSync(join(policy.project, 'receiver-only.txt'), 'utf8')).toBe('keep');
  },
);

it.runIf(process.platform === 'linux')(
  'rejects altered contents, non-project paths and read-only work before replacing a directory',
  async () => {
    const { controller, transfer, policy, source } = fixture();
    await expect(controller.seedCandidate(binding, { ...policy, discussion: true }, transfer)).rejects.toThrow();
    await expect(controller.seedCandidate(binding, { ...policy, project: policy.home }, transfer)).rejects.toThrow();
    const untrusted = structuredClone(transfer);
    untrusted.contents[0].data = Buffer.from('altered').toString('base64');
    await expect(controller.seedCandidate(binding, policy, untrusted)).rejects.toThrow();
    expect(readdirSync(policy.project)).toEqual([]);
    rmSync(policy.project, { recursive: true });
    symlinkSync(source, policy.project);
    await expect(controller.seedCandidate(binding, policy, transfer)).rejects.toThrow();
    expect(readdirSync(source)).toEqual(['export.js']);
  },
);
