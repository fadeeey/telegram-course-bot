import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
const { IMAGE: image, REPOSITORY: repository, SOURCE_SHA: sourceSha, WORKFLOW_REF: workflowRef, RUN_ID: runId, RUN_NUMBER: sequence } = process.env;
if (!/^ghcr\.io\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/.test(image || '') || !/^[a-f0-9]{40}$/.test(sourceSha || '') || !/^\d+$/.test(runId || '') || !/^\d+$/.test(sequence || '') || !repository || !workflowRef) throw Error('missing trusted build context');
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const manifest = { version: 1, repository, workflowRef, runId: Number(runId), sourceSha, image, digest: image.split('@')[1], platform: 'linux/amd64', sequence: Number(sequence), schema: { demo: { version: 4, sourceSha256: hash('src/store.mjs') }, learning: { ids: [1, 2, 3, 4], sourceSha256: hash('src/learning/store.mjs') } }, compatibility: { version: 1, status: 'unverified' }, contentRevision: 'operator-must-confirm' };
console.log(JSON.stringify(manifest));
