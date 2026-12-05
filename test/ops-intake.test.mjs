import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fetchCandidate } from '../tools/ops/github-intake.mjs';

test('authenticated run and artifact metadata bind the candidate, rejecting changed archive', async () => {
  const sha='a'.repeat(40), digest=`sha256:${'b'.repeat(64)}`, archive=Buffer.from('synthetic archive');
  const config={repository:'owner/repo',workflowId:7,imageRepository:'ghcr.io/owner/repo',platform:'linux/amd64',artifactHosts:['archive.example']};
  const run={id:8,workflow_id:7,event:'push',status:'completed',conclusion:'success',head_branch:'main',head_sha:sha,repository:{full_name:'owner/repo'},head_repository:{full_name:'owner/repo'}};
  const artifact={id:9,name:'runtime-candidate',expired:false,digest:`sha256:${createHash('sha256').update(archive).digest('hex')}`,workflow_run:{id:8,head_sha:sha}};
  const manifest={version:1,repository:'owner/repo',workflowRef:'owner/repo/.github/workflows/checks.yml@refs/heads/main',runId:8,sourceSha:sha,image:`ghcr.io/owner/repo@${digest}`,digest,platform:'linux/amd64',sequence:3,schema:{version:4},compatibility:{version:1},contentRevision:'v1'};
  const fetchImpl=async (url, opts) => {
    if (url.endsWith('/runs/8')) return Response.json(run);
    if (url.includes('/runs/8/artifacts?')) return Response.json({total_count:1,artifacts:[artifact]});
    if (url.endsWith('/artifacts/9/zip')) return new Response(null,{status:302,headers:{location:'https://archive.example/file'}});
    assert.equal(opts.headers, undefined); return new Response(archive);
  };
  const args={config,token:'synthetic',runId:8,currentSequence:2,fetchImpl,extract:async()=>manifest};
  assert.equal((await fetchCandidate(args)).digest,digest);
  artifact.digest=`sha256:${'c'.repeat(64)}`;
  await assert.rejects(fetchCandidate(args),/digest mismatch/);
});
