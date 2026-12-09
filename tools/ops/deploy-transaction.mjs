import { open, readFile, mkdir, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function durableWrite(path, value) {
  const tmp = `${path}.new`;
  const f = await open(tmp, 'wx', 0o600);
  try { await f.writeFile(JSON.stringify(value) + '\n'); await f.sync(); } finally { await f.close(); }
  await rename(tmp, path);
  const dir = await open(path.slice(0, path.lastIndexOf('/')) || '.', 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}
async function readLedger(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { version: 1, phase: 'committed', sequence: 0, operation: 0 }; throw error; }
}
// adapter is trusted host code, never loaded from SSH, Git checkout or the image.
export async function deployTransaction({ directory, environment, request, adapter }) {
  const rollback = request?.rollback === true;
  if (!['staging', 'production'].includes(environment) || (rollback ? Object.keys(request).length !== 1 : !Number.isSafeInteger(request?.runId) || request.runId < 1)) throw Error('invalid request');
  const lock = join(directory, 'deploy.lock');
  await mkdir(lock, { mode: 0o700 });
  try {
    const path = join(directory, 'ledger.json'); let ledger = await readLedger(path);
    if (ledger.version !== 1 || ledger.phase !== 'committed' || !Number.isSafeInteger(ledger.sequence) || !Number.isSafeInteger(ledger.operation)) throw Error('reconciliation required');
    const previousCurrent = ledger.currentRelease;
    let candidate;
    if (rollback) {
      const prior = ledger.previousRelease;
      if (!prior || !previousCurrent || ledger.current !== previousCurrent.image || prior.image === previousCurrent.image || !Number.isSafeInteger(prior.runId) || prior.runId < 1 || !Number.isSafeInteger(prior.sequence) || prior.sequence > ledger.sequence || !/^ghcr\.io\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/.test(prior.image || '')) throw Error('no trusted previous release');
      candidate = { ...prior, digest: prior.image.split('@')[1], compatibility: 'verified', rollbackFrom: previousCurrent.image };
    } else {
      candidate = await adapter.fetchTrustedCandidate(request.runId, ledger.sequence);
      if (!candidate || candidate.runId !== request.runId || !Number.isSafeInteger(candidate.sequence) || candidate.sequence <= ledger.sequence || !/^ghcr\.io\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/.test(candidate.image || '') || candidate.compatibility !== 'verified' || (environment === 'production' && await adapter.verifyStaging(candidate) !== true)) throw Error('candidate not eligible');
    }
    await adapter.preflight(candidate, environment); // pull, disk, contract, media, schema compatibility
    ledger = { ...ledger, operation: ledger.operation + 1, phase: 'prepared', candidate: { image: candidate.image, runId: candidate.runId, sequence: candidate.sequence }, action: rollback ? 'rollback' : 'deploy' };
    await durableWrite(path, ledger);
    const phase = async p => { ledger.phase = p; await durableWrite(path, ledger); };
    if (await adapter.stopAllAndConfirm(candidate) !== true) throw Error('writers not stopped');
    await phase('drained');
    if (await adapter.backupAndVerify(candidate) !== true) throw Error('backup not verified');
    await phase('backup_verified');
    if (await adapter.checkSchemaWithoutWrite(candidate) !== true) throw Error('schema incompatible');
    await phase('starting');
    if (await adapter.startAndSmoke(candidate) !== true) throw Error('smoke failed');
    if (!rollback && environment === 'staging' && await adapter.recordStagingEvidence(candidate) !== true) throw Error('staging evidence failed');
    if (!rollback) ledger.sequence = candidate.sequence;
    ledger.previousRelease = previousCurrent || null;
    ledger.currentRelease = { image: candidate.image, runId: candidate.runId, sequence: candidate.sequence };
    ledger.phase = 'committed'; ledger.current = candidate.image; delete ledger.candidate;
    await durableWrite(join(directory, `audit-${ledger.operation}.json`), { version: 1, operation: ledger.operation, action: ledger.action, from: previousCurrent?.image || null, to: candidate.image, runId: candidate.runId, sequence: candidate.sequence, highWater: ledger.sequence });
    await durableWrite(path, ledger);
    return { image: candidate.image, sequence: ledger.sequence, operation: ledger.operation };
  } finally { await rmdir(lock); }
}
