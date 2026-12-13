import { fetchCandidate } from './github-intake.mjs';
import { preflight } from './preflight.mjs';
import { snapshot, verifySnapshot } from './snapshot.mjs';

// port is a trusted host implementation, never a command or path from a release or SSH.
export function createHostAdapter({ config, token, port, fetchImpl, extract, preflightImpl = preflight, snapshotImpl = snapshot, verifySnapshotImpl = verifySnapshot }) {
  let candidate, preflightMode;
  async function makeBackup(c) {
    const destination = await port.allocateSnapshot(c);
    await snapshotImpl({ source: config.stateDir, destination });
    await verifySnapshotImpl(destination);
    return port.encryptedOffsiteAndVerify(destination, c);
  }
  return {
    async fetchTrustedCandidate(runId, currentSequence) {
      const verified = await fetchCandidate({ config, token, runId, currentSequence, fetchImpl, extract });
      const m = verified.manifest;
      if (m.compatibility?.version !== 1 || !['verified', 'unverified'].includes(m.compatibility?.status) || m.contentRevision !== config.contentRevision || !config.allowedSchemaHashes?.includes(m.schema?.learning?.sourceSha256)) throw Error('unapproved compatibility or content');
      candidate = { ...verified, compatibility: 'verified' }; return candidate;
    },
    async verifyStaging(c) { return await port.verifyStagingEvidence(c) === true; },
    async preflight(c, environment) {
      preflightMode = undefined;
      const verified = await preflightImpl({ image: c.image, registry: config.imageRepository, contractFile: config.contractFile, contentDir: config.contentDir, secretFile: config.secretFile, environment });
      if (!['sandbox', 'simulated', 'paykeeper-live-test', 'paykeeper-live'].includes(verified?.paymentMode) || (environment === 'production' && verified.paymentMode !== (config.isolationPolicy === 'rootless-project' ? 'paykeeper-live' : 'sandbox')) || (environment === 'staging' && verified.paymentMode === 'paykeeper-live')) throw Error('unapproved preflight payment mode');
      preflightMode = verified.paymentMode;
      if (await port.pullAndCheckSpace(c) !== true) throw Error('pull or disk preflight failed');
    },
    async stopAllAndConfirm(c) { return await port.stopAllAndConfirm(c) === true; },
    async backupAndVerify(c) {
      const result = await makeBackup(c);
      return result === true || /^[a-f0-9]{64}$/.test(result || '');
    },
    async backupWithReceipt(c) {
      const id = await makeBackup(c);
      if (!/^[a-f0-9]{64}$/.test(id || '')) throw Error('verified snapshot ID missing');
      return id;
    },
    async checkSchemaWithoutWrite(c) { return await port.checkSchemaWithoutWrite(c) === true; },
    async startAndSmoke(c) { return await port.startAndSmoke(c) === true; },
    async recordStagingEvidence(c) { return await port.recordStagingEvidence(c, preflightMode) === true; }
  };
}
