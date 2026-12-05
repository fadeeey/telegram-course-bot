import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyRelease } from '../tools/ops/release-evidence.mjs';

test('accepts a matching completed trusted main run and rejects altered evidence', () => {
  const sha = 'a'.repeat(40), digest = `sha256:${'b'.repeat(64)}`;
  const config = { repository: 'owner/repo', workflowId: 7, imageRepository: 'ghcr.io/owner/repo', platform: 'linux/amd64' };
  const run = { id: 8, workflow_id: 7, event: 'push', status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: sha, repository: { full_name: 'owner/repo' }, head_repository: { full_name: 'owner/repo' } };
  const artifact = { name: 'runtime-candidate', expired: false, workflow_run: { id: 8, head_sha: sha } };
  const manifest = { version: 1, repository: 'owner/repo', workflowRef: 'owner/repo/.github/workflows/checks.yml@refs/heads/main', runId: 8, sourceSha: sha, image: `ghcr.io/owner/repo@${digest}`, digest, platform: 'linux/amd64', sequence: 3, schema: { ids: [4] }, compatibility: { version: 1 }, contentRevision: 'v1' };
  const args = { config, run, artifact, manifest, currentSequence: 2 };
  assert.equal(verifyRelease(args).runId, 8);
  for (const patch of [
    { run: { ...run, event: 'pull_request' } }, { run: { ...run, head_branch: 'other' } },
    { run: { ...run, conclusion: 'failure' } }, { run: { ...run, head_repository: { full_name: 'attacker/repo' } } },
    { artifact: { ...artifact, name: 'other' } }, { manifest: { ...manifest, sourceSha: 'c'.repeat(40) } },
    { manifest: { ...manifest, digest: `sha256:${'c'.repeat(64)}` } }, { currentSequence: 3 }
  ]) assert.throws(() => verifyRelease({ ...args, ...patch }), /untrusted/);
});
