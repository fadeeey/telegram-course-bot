import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHostAdapter } from '../tools/ops/host-adapter.mjs';
import { deployTransaction } from '../tools/ops/deploy-transaction.mjs';

test('synthetic host adapter validates evidence, snapshots state and commits staging', async () => {
  const dir=await mkdtemp(join(tmpdir(),'ops-adapter-'));
  try {
    const stateDir=join(dir,'state'), contentDir=join(dir,'content'), ledger=join(dir,'ledger');
    await Promise.all([mkdir(stateDir),mkdir(contentDir),mkdir(ledger)]);
    await writeFile(join(stateDir,'offset.json'),'{}'); await writeFile(join(contentDir,'media'),'x');
    const contractFile=join(dir,'contract.json');
    const h=s=>createHash('sha256').update(s).digest('hex');
    await writeFile(contractFile,JSON.stringify({version:1,environment:'staging',bot:{id:1,username:'test_bot'},courseMode:'learning',paymentMode:'sandbox',stateDir:'/var/lib/telegram-bot',contentRoot:'/app/course-media',content:[{path:'media',sha256:h('x')}]}));
    const sha='a'.repeat(40), digest=`sha256:${'b'.repeat(64)}`, archive=Buffer.from('fixture'), schema='d'.repeat(64);
    const config={repository:'owner/repo',workflowId:7,imageRepository:'ghcr.io/owner/repo',platform:'linux/amd64',artifactHosts:['archive.example'],stateDir,contentDir,contractFile,contentRevision:'v1',allowedSchemaHashes:[schema]};
    const run={id:8,workflow_id:7,event:'push',status:'completed',conclusion:'success',head_branch:'main',head_sha:sha,repository:{full_name:'owner/repo'},head_repository:{full_name:'owner/repo'}};
    const artifact={id:9,name:'runtime-candidate',expired:false,digest:`sha256:${h(archive)}`,workflow_run:{id:8,head_sha:sha}};
    const manifest={version:1,repository:'owner/repo',workflowRef:'owner/repo/.github/workflows/checks.yml@refs/heads/main',runId:8,sourceSha:sha,image:`ghcr.io/owner/repo@${digest}`,digest,platform:'linux/amd64',sequence:3,schema:{learning:{sourceSha256:schema}},compatibility:{version:1,status:'verified'},contentRevision:'v1'};
    const fetchImpl=async url => url.endsWith('/runs/8')?Response.json(run):url.includes('/runs/8/artifacts?')?Response.json({total_count:1,artifacts:[artifact]}):url.endsWith('/artifacts/9/zip')?new Response(null,{status:302,headers:{location:'https://archive.example/file'}}):new Response(archive);
    const calls=[]; const port={allocateSnapshot:async()=>join(dir,'snapshot')};
    for (const name of ['pullAndCheckSpace','stopAllAndConfirm','encryptedOffsiteAndVerify','checkSchemaWithoutWrite','startAndSmoke','recordStagingEvidence']) port[name]=async()=>{calls.push(name);return true;};
    const adapter=createHostAdapter({config,token:'synthetic',port,fetchImpl,extract:async()=>manifest});
    assert.equal((await deployTransaction({directory:ledger,environment:'staging',request:{runId:8},adapter})).sequence,3);
    assert.deepEqual(calls,['pullAndCheckSpace','stopAllAndConfirm','encryptedOffsiteAndVerify','checkSchemaWithoutWrite','startAndSmoke','recordStagingEvidence']);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('host adapter uses injected volume operations before offsite verification', async () => {
  const calls = [];
  const config = { imageRepository: 'ghcr.io/a/b', contractFile: '/contract', contentDir: '/content', stateDir: '/state' };
  const port = {
    pullAndCheckSpace: async () => { calls.push('pull'); return true; },
    allocateSnapshot: async () => '/snapshot',
    encryptedOffsiteAndVerify: async () => { calls.push('offsite'); return true; }
  };
  const adapter = createHostAdapter({ config, port,
    preflightImpl: async x => { assert.equal(x.environment, 'staging'); calls.push('preflight'); return { paymentMode: 'sandbox' }; },
    snapshotImpl: async x => { assert.deepEqual(x, { source: '/state', destination: '/snapshot' }); calls.push('snapshot'); },
    verifySnapshotImpl: async path => { assert.equal(path, '/snapshot'); calls.push('verify'); }
  });
  await adapter.preflight({ image: 'image' }, 'staging');
  assert.equal(await adapter.backupAndVerify({}), true);
  assert.deepEqual(calls, ['preflight', 'pull', 'snapshot', 'verify', 'offsite']);
});

test('preflight passes only a verified payment mode to staging evidence', async () => {
  const modes = [];
  const port = { pullAndCheckSpace: async () => true, recordStagingEvidence: async (_candidate, mode) => { modes.push(mode); return true; } };
  const config = { imageRepository: 'ghcr.io/a/b' };
  for (const paymentMode of ['sandbox', 'simulated']) {
    const adapter = createHostAdapter({ config, port, preflightImpl: async () => ({ paymentMode }) });
    const c = { image: 'image' }; await adapter.preflight(c, 'staging'); await adapter.recordStagingEvidence(c);
  }
  assert.deepEqual(modes, ['sandbox', 'simulated']);
  const missing = createHostAdapter({ config, port, preflightImpl: async () => ({}) });
  await assert.rejects(missing.preflight({ image: 'image' }, 'staging'), /payment mode/);
  const simulated = createHostAdapter({ config, port, preflightImpl: async () => ({ paymentMode: 'simulated' }) });
  await assert.rejects(simulated.preflight({ image: 'image' }, 'production'), /payment mode/);
});
