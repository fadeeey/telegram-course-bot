import { mkdir, readFile, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { durableWrite } from './deploy-transaction.mjs';

// The lock and ledger are shared with deploy; no restore ever targets live state.
export async function backupTransaction({ directory, port, adapter, now = () => new Date() }) {
  const lock = join(directory, 'deploy.lock');
  await mkdir(lock, { mode: 0o700 });
  try {
    const path = join(directory, 'ledger.json');
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    const c = ledger.currentRelease;
    if (ledger.version !== 1 || ledger.phase !== 'committed' || !Number.isSafeInteger(ledger.sequence) || !Number.isSafeInteger(ledger.operation) || !c || ledger.current !== c.image || !/^ghcr\.io\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/.test(c.image || '') || !Number.isSafeInteger(c.runId) || c.runId < 1 || !Number.isSafeInteger(c.sequence) || c.sequence > ledger.sequence) throw Error('committed current release required');
    const candidate = { ...c, digest: c.image.split('@')[1] };
    if (await port.backupPreflight(candidate) !== true) throw Error('backup preflight failed');
    await durableWrite(path, { ...ledger, phase: 'backup_prepared' });
    let stopped = false, snapshotId, failure;
    try {
      if (await port.stopAllAndConfirm(candidate) !== true) throw Error('writers not stopped');
      stopped = true;
      await durableWrite(path, { ...ledger, phase: 'backup_drained' });
      snapshotId = await adapter.backupWithReceipt(candidate);
    } catch (error) { failure = error; }
    if (stopped) {
      try {
        if (await port.startAndSmoke(candidate) !== true) throw Error('restart smoke failed');
        await durableWrite(path, ledger);
      } catch (error) { throw new AggregateError(failure ? [failure, error] : [error], 'backup restart or ledger recovery failed; reconciliation required'); }
    }
    if (failure) throw failure;
    if (!stopped) throw Error('reconciliation required');
    const completedAt = now().toISOString();
    await durableWrite(join(directory, 'backup-receipt.json'), { version: 1, completedAt, snapshotId, image: candidate.image });
    return { snapshotId, completedAt, image: candidate.image };
  } finally { await rmdir(lock); }
}
